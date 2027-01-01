/** What a script holds at a place, for rules that must tell its code from its strings and comments. */
export interface ScriptText {
  /** The string, template text, regular expression or comment at this position, with its quotes. In code there is none. */
  partAt(position: number): { start: number; end: number; comment: boolean } | undefined;
  /** The last sign of code before this position. */
  signBefore(position: number): string;
  /** Where the expression that starts here ends: before a `,` or `;`, a bracket that it did not open, or the next statement. */
  expressionEnd(start: number): number;
  /** Whether an expression spells out what can be a value. Names, calls and short numbers are code only. */
  holdsValue(start: number, end: number): boolean;
}

const WORD = /[\w$\u0080-\uffff]+/y;
/** The same signs as in `WORD`, for one character. */
const startsWord = (code: number) => (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95 || code === 36 || code >= 0x80;
const CLOSING: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
/** Words after which a statement goes on, and a slash starts a regular expression. */
const OPERATOR_WORD = /^(?:return|typeof|case|in|of|instanceof|delete|void|throw|new|else|do|await|yield|extends)$/;
const OPERATOR = /[-+*/%?:&|^=<>,([{!~.;]/;
const CONTINUES = /[-+*/%?:&|^=<>,.([`)\]};]/;
const WITH_DIGIT = /(?<![\w-])(?=[\w-]*[a-z])(?=[\w-]*\d)[\w-]{6,}/i;
const LONG_NUMBER = /^\d[\w$]{3,}/;
const DECIMAL = /\d+\.\d+(?:e[-+]?\d+)?(?![\w$.])/iy;
/** Words whose brackets hold a condition, with a statement behind them. */
const CONTROL_WORD = /^(?:if|while|for|with)$/;
/** How much of a string is searched for a value. */
const SEARCHED_LENGTH = 1_000;

/** Whether a text has a word of letters and digits, or a longer number. */
export const looksLikeValue = (text: string) => /\d/.test(text) && (WITH_DIGIT.test(text) || /\d{4}/.test(text));

/** The names of encodings and digests. Code around a value uses them to encode or sign it. */
export const ENCODING = '(?:base-?\\d\\d(?:-?url)?|utf-?\\d{1,2}(?:-?[lb]e)?|latin-?\\d|iso-?8859-?\\d{1,2}|windows-?125\\d|(?:(?:rsa|ecdsa|hmac)-?)?(?:sha-?\\d{1,3}(?:-\\d{3})?|md5))';
const QUOTED_ENCODING = new RegExp(`^["'\`]${ENCODING}["'\`]$`, 'i');

/** The first index of an ascending list whose number is not below `value`. */
function firstFrom(list: readonly number[], value: number): number {
  let low = 0;
  for (let high = list.length; low < high;) {
    const middle = (low + high) >> 1;
    if (list[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Read a script once from its start. Its grammar is only followed as far as the questions above need it. */
export function readScript(text: string): ScriptText {
  const partStarts: number[] = [];
  const partEnds: number[] = [];
  const comments = new Set<number>();
  // The signs that open, close or separate, with the innermost bracket and brace in front of each one.
  const signs: number[] = [];
  const closes = new Map<number, { sign: number; matched: boolean }>();
  const brackets: number[] = [];
  const braces: number[] = [];
  const open: Array<{ sign: number; kind: string; brace: number; control: boolean }> = [];
  const opened: Record<string, number> = { '(': 0, '[': 0, '{': 0, '${': 0 };
  // Where a value can stand, by the bracket that holds it, or by the brace for a string inside the brackets of a call.
  const values = new Map<string, number[]>();
  let brace = -1;
  let last = '';
  let lastWord = '';
  // Whether the last word is the name of a property, `a.with(0, 1)`.
  let property = false;
  let newline = -1;
  let lineWithoutPattern = -1;

  const bracket = () => open.at(-1)?.sign ?? -1;
  const addSign = (position: number) => {
    signs.push(position);
    brackets.push(bracket());
    braces.push(brace);
  };
  const addValue = (key: string, position: number) => {
    const places = values.get(key);
    if (places) places.push(position);
    else values.set(key, [position]);
  };
  const addPart = (start: number, end: number) => {
    partStarts.push(start);
    partEnds.push(end);
  };
  const push = (position: number, kind: string, control = false) => {
    addSign(position);
    const sign = signs.length - 1;
    open.push({ sign, kind, brace, control });
    opened[kind]!++;
    if (kind.endsWith('{')) brace = sign;
  };
  /** Close the bracket of this kind, and tell whether it held a condition. Those inside it that did not close end with it. */
  const close = (position: number, kind: string) => {
    const matches = opened[kind]! > 0;
    const sign = signs.length;
    addSign(position);
    while (matches) {
      const bracketed = open.pop()!;
      opened[bracketed.kind]!--;
      brace = bracketed.brace;
      closes.set(bracketed.sign, { sign, matched: bracketed.kind === kind });
      if (bracketed.kind === kind) return bracketed.control;
    }
    return false;
  };
  const afterOperatorWord = () => !property && OPERATOR_WORD.test(lastWord);
  /** Without an operator on either side, a line break ends the statement. */
  const next = (sign: string) => {
    if (newline >= 0 && last && !OPERATOR.test(last) && !afterOperatorWord() && !CONTINUES.test(sign)) addSign(newline);
    newline = -1;
  };
  const addString = (start: number, end: number) => {
    addPart(start, end);
    const string = text.slice(start, Math.min(end, start + SEARCHED_LENGTH));
    if (/[\p{L}\p{N}]{3}/u.test(string)) addValue(`in ${bracket()}`, start);
    if (looksLikeValue(string) && !QUOTED_ENCODING.test(string)) addValue(`under ${brace}`, start);
  };
  /** Read the text of a template up to its end or its next `${`. */
  const template = (start: number, from: number) => {
    let end = from;
    while (end < text.length && text[end] !== '`' && !(text[end] === '$' && text[end + 1] === '{')) end += text[end] === '\\' ? 2 : 1;
    end = Math.min(end, text.length);
    const ends = text[end] !== '$';
    addString(start, ends ? Math.min(end + 1, text.length) : end);
    last = ends ? '`' : '{';
    lastWord = '';
    if (ends) return end + 1;
    push(end, '${');
    return end + 2;
  };
  /** The end of a regular expression, or undefined when the slash divides. */
  const patternEnd = (start: number) => {
    if (start < lineWithoutPattern || (last && !OPERATOR.test(last) && !/[}]/.test(last) && !afterOperatorWord())) return undefined;
    let inClass = false;
    let end = start + 1;
    for (; end < text.length && text[end] !== '\n'; end++) {
      const sign = text[end];
      if (sign === '\\') end++;
      else if (sign === '[') inClass = true;
      else if (sign === ']') inClass = false;
      else if (sign === '/' && !inClass) return end + 1;
    }
    lineWithoutPattern = end;
    return undefined;
  };

  for (let position = 0; position < text.length;) {
    const sign = text[position]!;
    if (sign === '\n') {
      if (newline < 0) newline = position;
      position++;
      continue;
    }
    if (sign === ' ' || /\s/.test(sign)) {
      position++;
      continue;
    }
    if (sign === '/' && (text[position + 1] === '/' || text[position + 1] === '*')) {
      const line = text[position + 1] === '/';
      const found = text.indexOf(line ? '\n' : '*/', position + 2);
      const end = found < 0 ? text.length : line ? found : found + 2;
      comments.add(partStarts.length);
      addPart(position, end);
      position = end;
      continue;
    }
    next(sign);
    const before = last;
    last = sign;
    if (startsWord(text.charCodeAt(position))) {
      WORD.lastIndex = position;
      WORD.test(text);
      DECIMAL.lastIndex = position;
      const decimal = before !== '.' && sign >= '0' && sign <= '9' && DECIMAL.test(text);
      const end = decimal ? DECIMAL.lastIndex : WORD.lastIndex;
      const word = text.slice(position, Math.min(end, position + SEARCHED_LENGTH));
      if (/\d/.test(word) && (WITH_DIGIT.test(word) || LONG_NUMBER.test(word) || (decimal && looksLikeValue(word))) && before !== '.' && !/[.(]/.test(text.charAt(end))) addValue(`in ${bracket()}`, position);
      last = 'a';
      lastWord = end - position <= 16 ? word : '';
      property = before === '.';
      position = end;
      continue;
    }
    if (sign === '"' || sign === "'") {
      let end = position + 1;
      while (end < text.length && text[end] !== sign && text[end] !== '\n') end += text[end] === '\\' ? 2 : 1;
      end = Math.min(text[end] === sign ? end + 1 : end, text.length);
      addString(position, end);
      position = end;
    } else if (sign === '`') {
      position = template(position, position + 1);
      continue;
    } else if (sign === '/') {
      last = before;
      const end = patternEnd(position);
      last = end === undefined ? sign : ')';
      if (end !== undefined) addPart(position, end);
      position = end ?? position + 1;
    } else if (sign === '(' || sign === '[' || sign === '{') {
      push(position, sign, sign === '(' && !property && CONTROL_WORD.test(lastWord));
      position++;
    } else if (sign === '}' && open.at(-1)?.kind === '${') {
      close(position, '${');
      position = template(position + 1, position + 1);
      continue;
    } else if (sign in CLOSING) {
      // Behind a condition a statement starts, so that a slash does not divide.
      if (close(position, CLOSING[sign]!)) last = ';';
      position++;
    } else if ((sign === '+' || sign === '-') && text[position + 1] === sign && before && !OPERATOR.test(before) && !afterOperatorWord()) {
      // Behind a value, `++` belongs to it, so that a slash divides.
      last = before;
      position += 2;
    } else if (sign === ',' || sign === ';') {
      addSign(position);
      position++;
    } else position++;
    lastWord = '';
  }

  // The next end of an expression for each sign. A bracket that opens goes on behind the one that closes it.
  const ends: number[] = [];
  const unclosed = new Set(open.map(({ sign }) => sign));
  for (let sign = signs.length - 1; sign >= 0; sign--) {
    const closed = closes.get(sign);
    if (closed) ends[sign] = closed.matched ? ends[closed.sign + 1] ?? text.length : signs[closed.sign]!;
    else ends[sign] = unclosed.has(sign) ? text.length : signs[sign]!;
  }

  const partIndex = (position: number) => {
    const index = firstFrom(partStarts, position + 1) - 1;
    return index >= 0 && position < partEnds[index]! ? index : -1;
  };
  return {
    partAt(position) {
      const index = partIndex(position);
      return index < 0 ? undefined : { start: partStarts[index]!, end: partEnds[index]!, comment: comments.has(index) };
    },
    signBefore(position) {
      for (let before = position - 1; before >= 0; before--) {
        const index = partIndex(before);
        if (index >= 0 && comments.has(index)) before = partStarts[index]!;
        else if (!/\s/.test(text[before]!)) return text[before]!;
      }
      return '';
    },
    expressionEnd: start => ends[firstFrom(signs, start)] ?? text.length,
    holdsValue(start, end) {
      const sign = firstFrom(signs, start);
      const within = sign < signs.length ? [brackets[sign]!, braces[sign]!] : [bracket(), brace];
      return [`in ${within[0]}`, `under ${within[1]}`].some(key => {
        const places = values.get(key) ?? [];
        return (places[firstFrom(places, start)] ?? Infinity) < end;
      });
    },
  };
}
