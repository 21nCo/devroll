import { ErrorCodes, foreignContent, html as htmlNames, Token, Tokenizer, TokenizerMode } from 'parse5';
import {
  appendRedaction, applyRedactions, authorizationNameIndex, decodeBasicPair, isLoginValueName, isPlainText, isSensitiveAttributeName, authorizationValueStarts, quotedText, quotedTextReader, repeatsName, hasKnownAssignmentName, snapshotAttributeRedactions, snapshotTextRedactions,
  spanKey, type LoginValueScope, type RedactionRange, type ShownLine, type SnapshotCredentialSpan, KNOWN_SCHEME,
} from '../storage/index.js';
import { ENCODING, looksLikeValue, readScript, type ScriptText } from '../storage/script-text.js';

const REDACTED = '[REDACTED]';
const FIELD_HINTS = [
  'password', 'passwd', 'token', 'secret', 'otp', 'one-time-code', 'cc-number', 'cc-csc', 'api-key', 'api_key', 'apikey',
];
// toLowerCase() maps the Kelvin sign to k, but a case-insensitive CSS selector does not.
const SELECTOR_HINTS = FIELD_HINTS.flatMap(hint => hint.includes('k') ? [hint, hint.replace('k', '\u212a')] : [hint]);
const FIELD_ATTRIBUTES = ['name', 'id', 'autocomplete'];
const CSRF_NAMES = ['csrf', '_csrf', 'csrf_token', '_token', 'authenticity_token'];

export const sensitiveCheckpointFormSelector = [
  'input[type="password" i]',
  ...CSRF_NAMES.map(name => `input[type="hidden" i][name="${name}" i]`),
  ...FIELD_ATTRIBUTES.flatMap(attribute => SELECTOR_HINTS.map(hint =>
    `:is(input, textarea)[${attribute}*="${hint}" i]`)),
].join(', ');

export interface RedactedText {
  value: string;
  redactionCount: number;
}

const nonRenderedInputTypes = ['checkbox', 'file', 'hidden', 'radio'];
const namingAttributes = new Set(['aria-label', 'title', 'alt', 'placeholder', 'id', 'data-testid', 'data-test-id']);
// Attributes whose whole value a reader sees, so a short copied value is masked there.
const readableAttributes = new Set(['aria-label', 'title', 'alt', 'placeholder', 'value']);
const labelableTags = new Set(['button', 'input', 'meter', 'output', 'progress', 'select', 'textarea']);
const blockTag = /^(?:address|article|aside|blockquote|dd|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|li|main|nav|ol|p|pre|section|table|td|th|ul)$/;
const closesParagraph = /^(?:address|article|aside|blockquote|center|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|hgroup|hr|li|listing|main|menu|nav|ol|p|plaintext|pre|search|section|summary|table|ul|xmp)$/;
// An assigned value ends at these elements, also when they are empty.
const endsValue = (tag: string) => tag === 'br' || tag === 'button' || blockTag.test(tag) || closesParagraph.test(tag);
// A line break in the text of these elements ends a line.
const keepsLineBreaks = /^(?:listing|plaintext|pre|script|style|textarea|xmp)$/;
// Controls that cannot hold the value of the name before them.
const WITHOUT_TEXT = /^(?:button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/;
const normalizeLabel = (value: string) => value.trim().replace(/\s+/g, ' ');
/** The length of `normalizeLabel(value)`, which most values have without it. */
const labelLength = (value: string) => {
  const label = value.trim();
  return /\s\s/.test(label) ? normalizeLabel(label).length : label.length;
};
type FormValueRanges = (value: string, allowShort: boolean) => RedactionRange[];
const MAX_SHORT_COPY_LENGTH = 64;
// Sensitive attribute names also hold flags and counts, so only longer values are treated as secrets.
const DISTINCTIVE_ATTRIBUTE_LENGTH = 8;
// Shorter assigned values in markup are mostly counts and flags.
const ASSIGNED_COPY_LENGTH = 4;
// An assignment match runs to the next whitespace. Any of these can end its value in a URL, script or tag.
const ASSIGNED_VALUE_ENDS = [/["'`\\]/, /[&#]/, /;/, /,/, /[<>()[\]{}|]/, /[“”‘’…]/];
const PLAIN_VALUE_OPENING = /&(?:quot|apos|lt|#\w+);|\\u[\da-f]{4}|\\x[\da-f]{2}|[\\"'`<([{]/iy;
const ASSIGNED_VALUE_OPENING = /&(?:quot|apos|lt|#\w+);|\\u[\da-f]{4}|\\x[\da-f]{2}|[=\\"'`<([{“‘]/iy;
const AFTER_OPENING_QUOTE = /(?:["'`“‘]|&(?:quot|apos|#\w+);)$/i;
// What can stand between a name and a string that it is given or compared with: operators, conditions and calls.
const VALUE_OPERATOR = /\b(\w+)(?:\s*[!|?]{0,2}={1,3}|\s+\?(?![.?]))\s*/g;
const VALUE_OPERAND = /[([!]\s*|(?:(?:new|await)\s+)?[\w$.]*[)\]]*\s*(?:\(|\|\||\?\?|&&|\?|:|[!=]==?|[<>]=?)\s*/y;
const NEXT_OPERAND = /[)\]\s]*(?:\|\||\?\?|&&|\?|:)\s*/y;
const STRING_TAG = /(?:[bru]{1,2}(?=["'])|String\.raw(?=`))?/iy;
const MAX_VALUE_OPERANDS = 16;
// Unquoted text after a spaced operator is a value when it ends its line and does not read like a name in code.
const SPACED_VALUE = /(?=[\w.~+/-]*[\d-])[\w.~+/-]{8,}=*(?=[:?!*…,”’)]*[ \t]*(?:[\r\n]|$))/y;
// Bounds the ends that are tried for a Basic payload split over elements.
const MAX_PAYLOAD_EDGES = 64;
// A longer value is compared as it was written, or up to its closing quote or URL separator, and in the decoded
// forms of these two. Its end is not guessed.
const MAX_DERIVED_FORM_LENGTH = 16 * 1024;
// A longer form is recorded as `long`.
const MAX_PLAIN_FORM_LENGTH = 1024;
// The start of a URL parameter whose name can hold more than the word before its equals sign.
const URL_PARAMETER_START = /[?&#](?:amp;)?[\w.~%[\]-]*$/;
const MAX_PARAMETER_NAME_LENGTH = 128;
const NEXT_ASSIGNMENTS = [/[&#;]/g, /[&#;,<>()[\]{}|]/g];

/** Find a short value that makes up the whole text, leaving the whitespace around it. */
function shortCopyRanges(text: string, ranges: FormValueRanges): RedactionRange[] | undefined {
  const copy = text.trim();
  if (!copy || copy.length > MAX_SHORT_COPY_LENGTH) return undefined;
  const [range] = ranges(copy, true);
  if (range?.start !== 0 || range.end !== copy.length) return undefined;
  const start = text.indexOf(copy);
  return [{ start, end: start + copy.length }];
}

function isSensitiveFormField({ tagName, attrs }: Token.TagToken, type: string): boolean {
  if (tagName !== 'input' && tagName !== 'textarea') return false;
  if (tagName === 'input' && type === 'password') return true;
  return attrs.some(({ name, value }) => {
    if (!FIELD_ATTRIBUTES.includes(name)) return false;
    const lower = value.toLowerCase();
    return FIELD_HINTS.some(hint => lower.includes(hint))
      || (tagName === 'input' && type === 'hidden' && name === 'name' && CSRF_NAMES.includes(lower));
  });
}

/** The login name that another attribute gives to a value, as in `<meta name="csrf-token" content="...">`. */
function valueNameOf({ attrs }: Token.TagToken): string | undefined {
  if (!attrs.some(({ name }) => name === 'content' || name === 'value')) return undefined;
  const naming = attrs.find(({ name, value }) => /^(?:name|property|itemprop|http-equiv)$/.test(name)
    && (isLoginValueName(value) || /^(?:set-cookie|authorization)$/i.test(value)));
  // The attribute rules know this name, whichever of the login names the page uses.
  return naming && (/^authorization$/i.test(naming.value) ? 'authorization' : 'token');
}

interface CharacterReference extends RedactionRange {
  decoded: string;
}

// Overrides internal methods of the tokenizer, so package.json pins the exact parse5 version.
class CheckpointTokenizer extends Tokenizer {
  readonly attributeOffsets = new WeakMap<Token.Attribute, number>();
  readonly references: CharacterReference[] = [];
  readonly cdataDelimiters: RedactionRange[] = [];
  private referenceStart = 0;
  private decodingReference = false;

  /** The unfinished token, with the attribute value read so far. */
  get pendingToken(): Token.Token | null {
    this._flushRun('');
    return this.currentToken;
  }

  // As before parse5 8.1, a name that opens with an astral character starts at its second code unit.
  protected override _createAttr(firstCharacter: string) {
    super._createAttr(firstCharacter);
    this.attributeOffsets.set(this.currentAttr, this.preprocessor.droppedBufferSize + this.preprocessor.pos);
  }

  // Keep duplicate attributes. The stock tokenizer discards their values.
  protected override _leaveAttrName() {
    (this.currentToken as Token.TagToken).attrs.push(this.currentAttr);
  }

  protected override _stateMarkupDeclarationOpen(codePoint: number) {
    super._stateMarkupDeclarationOpen(codePoint);
    if (this.state === TokenizerMode.CDATA_SECTION) {
      const end = this.preprocessor.offset + 1;
      this.cdataDelimiters.push({ start: end - '<![CDATA['.length, end });
    }
  }

  protected override _stateCdataSectionEnd(codePoint: number) {
    super._stateCdataSectionEnd(codePoint);
    if (this.state === TokenizerMode.DATA) {
      const end = this.preprocessor.offset + 1;
      this.cdataDelimiters.push({ start: end - ']]>'.length, end });
    }
  }

  // As before parse5 8.1, the '<' of a malformed comment that opens with an astral character is text.
  protected override _createCommentToken(offset: number) {
    const { pos, codePointStart } = this.preprocessor;
    super._createCommentToken(offset - (pos - codePointStart));
  }

  // Text before an unfinished tag runs to the end of the page.
  protected override _emitEOFToken() {
    if (this.currentToken) this._emitCurrentCharacterToken(this.getCurrentLocation(0));
    super._emitEOFToken();
  }

  // Source offsets stay valid when the tokenizer drops input it has read; buffer positions do not.
  protected override _startCharacterReference() {
    this.referenceStart = this.preprocessor.offset;
    super._startCharacterReference();
  }

  protected override _stateCharacterReference() {
    this.decodingReference = true;
    super._stateCharacterReference();
    this.decodingReference = false;
  }

  // While a reference is decoded, this receives each of its one or two code points.
  protected override _extendRunWith(text: string, codePointOffset: number) {
    if (this.decodingReference) this.recordReference(text);
    super._extendRunWith(text, codePointOffset);
  }

  // An ampersand that starts no reference is recorded too, with the letters and digits after it in text.
  protected override _flushCodePointConsumedAsCharacterReference(codePoint: number) {
    this.recordReference(String.fromCodePoint(codePoint));
    super._flushCodePointConsumedAsCharacterReference(codePoint);
  }

  private recordReference(text: string) {
    const start = this.referenceStart;
    const end = this.preprocessor.offset + 1;
    const previous = this.references.at(-1);
    if (previous?.start === start) {
      previous.decoded += text;
      previous.end = end;
    } else this.references.push({ start, end, decoded: text });
  }
}

const HTML_TEXT_MODES = new Map<string, typeof TokenizerMode[keyof typeof TokenizerMode]>([
  ['textarea', TokenizerMode.RCDATA], ['title', TokenizerMode.RCDATA], ['script', TokenizerMode.SCRIPT_DATA],
  // This is serialized DOM. Even plaintext has a closing tag.
  ...['style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']
    .map(tag => [tag, TokenizerMode.RAWTEXT] as const),
]);

// In a serialized text element body, text nodes and inserted child elements
// look the same. Every control or iframe opener there is a candidate, scanned
// from its own '<' up to the next candidate, whatever markup surrounds it.
const CONTROL_CANDIDATE = /<(?:input|textarea|iframe)[\t\n\f\r />]/gi;
// The tokenizer's appropriate end tag for a textarea's RCDATA body.
const TEXTAREA_END = /<\/textarea[\t\n\f\r />]/gi;

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

interface DecodedSpan {
  value: string;
  sourceStart: number;
  project: ((point: number, endBias: boolean) => number) | undefined;
}

type Field = { values: Set<string>; body: string[] };
type Label = { target: string | undefined; template: number; start: number; end?: number; implicit?: Field | null; nested: boolean };

interface TextScope {
  parent: TextScope | undefined;
  tag: string;
  end: number;
  previous: number | undefined;
  template: number;
  block: number;
  lineBreaks: boolean;
  button: boolean;
  label: Label | undefined;
}

type JoinedTextSpan = DecodedSpan & {
  boundary: boolean;
  lineEnd: boolean;
  controls: number;
  sensitive: boolean;
  // Whether a place lies in a tag that the source text spells out.
  spelled: ((position: number) => boolean) | undefined;
  scope: TextScope | undefined;
  joinedStart: number;
};

interface JoinedText {
  spans: JoinedTextSpan[];
  // Whether an element that ends a value precedes the next text, also across a noscript fallback.
  boundary: boolean;
  // The same without buttons.
  lineEnd: boolean;
  // How many form controls with text precede the next text.
  controls: number;
  length: number;
}

interface FallbackText {
  joinedText: JoinedText;
  sourceOffset: number;
  scope: TextScope | undefined;
}

interface ControlFragment {
  kind: 'control';
  // Set when the candidate opens a sensitive textarea: the scan stops at the
  // end of its start tag, where the textarea's body begins.
  textareaBodyStart?: number;
  // The candidate already spans its sensitive textarea through the closing tag.
  textareaScope?: boolean;
}

type HtmlFragment = ControlFragment | { kind: 'fallback'; text: FallbackText };

/**
 * A short value found `anywhere` in a text, a `long` form of a value, or a form of an authorization header, which is
 * found `apart` from the matcher.
 */
type CredentialMatching = 'anywhere' | 'long' | 'apart' | undefined;

export interface CheckpointTextCredential {
  prefix: string;
  payload: string;
  matching?: CredentialMatching;
  fragments: Array<{ value: string; position: 'start' | 'end' | 'whole' }>;
}

export interface CheckpointLiveFormValue {
  start: number;
  value: string;
}

interface HtmlRedactionContext {
  formValues: Set<string>;
  // Hidden inputs and sensitive attributes are not rendered, so their values join
  // the form values only after the scan and do not require a bound capture.
  unrenderedValues: Set<string>;
  liveValues: Map<number, CheckpointLiveFormValue> | undefined;
  inputRange?: RedactionRange;
  sensitiveFields: { present: boolean };
  textCredentials: CheckpointTextCredential[] | undefined;
  // Payloads already recorded without fragments, by prefix.
  knownCredentials: Map<string, Set<string>>;
  depth: number;
  formValueRanges?: FormValueRanges;
  // A srcdoc attribute contains author source rather than serialized DOM children.
  srcdocSource?: boolean;
  // Noscript fallback markup is scanned as it would parse without scripting.
  noscriptFragment?: boolean;
  // A srcdoc found inside a text element body or fallback is scanned as a full
  // document, but its parse errors mask fail-safe instead of failing capture.
  tolerant?: boolean;
}

type CredentialSink = Pick<HtmlRedactionContext, 'textCredentials' | 'knownCredentials'>;

export function redactCheckpointHtml(
  html: string, formValues: Set<string>, sensitiveFields = { present: false },
  textCredentials?: CheckpointTextCredential[],
  createFormValueRanges?: (values: Set<string>, credentials: CheckpointTextCredential[]) => FormValueRanges,
  liveValues?: ReadonlyMap<number, CheckpointLiveFormValue>,
): RedactedText {
  const unrenderedValues = new Set<string>();
  const pending = liveValues && new Map(liveValues);
  const context: HtmlRedactionContext = {
    formValues, unrenderedValues, liveValues: pending, sensitiveFields, textCredentials, knownCredentials: new Map(), depth: 0,
  };
  const ranges = scanHtml(html, context);
  if (pending?.size) throw new Error('Checkpoint HTML could not attribute a live control value');
  for (const value of unrenderedValues) formValues.add(value);
  // A bare copy of a credential has no prefix for the first scan to recognize.
  const copiedValues = new Set(formValues);
  const matched: CheckpointTextCredential[] = [];
  for (const credential of textCredentials ?? []) {
    if (credential.matching) matched.push(credential);
    else copiedValues.add(credential.payload);
  }
  if (!createFormValueRanges || !(copiedValues.size || matched.length)) return applyRedactions(html, ranges);
  // Only a sole, unmerged input value edit can precede propagation without hiding part of a copy.
  const { inputRange } = context;
  const masked = ranges.length === 1 && inputRange?.start === ranges[0]!.start && inputRange.end === ranges[0]!.end
    ? applyRedactions(html, ranges) : undefined;
  const source = masked?.value ?? html;
  const propagated = applyRedactions(source, mergeRedactions(masked ? [] : ranges, scanHtml(source, {
    ...context, textCredentials: undefined, formValueRanges: createFormValueRanges(copiedValues, matched),
  })));
  return { ...propagated, redactionCount: propagated.redactionCount + (masked?.redactionCount ?? 0) };
}

// Merge two ordered range lists, coalescing overlaps.
export function mergeRedactions(first: RedactionRange[], second: RedactionRange[]): RedactionRange[] {
  if (!second.length) return first;
  if (!first.length) return second;
  let index = 0;
  const merged: RedactionRange[] = [];
  for (const range of first) {
    while (index < second.length && second[index]!.start < range.start) appendRedaction(merged, second[index++]!);
    appendRedaction(merged, range);
  }
  while (index < second.length) appendRedaction(merged, second[index++]!);
  return merged;
}

function rememberCredential(
  { textCredentials, knownCredentials }: CredentialSink, prefix: string, payload: string,
  fragments?: CheckpointTextCredential['fragments'], matching?: CredentialMatching,
) {
  if (!textCredentials) return;
  if (!fragments) {
    const key = matching ? `${matching} ${prefix}` : prefix;
    let payloads = knownCredentials.get(key);
    if (payloads?.has(payload)) return;
    if (!payloads) knownCredentials.set(key, payloads = new Set());
    payloads.add(payload);
  }
  textCredentials.push({ prefix, payload, matching, fragments: fragments ?? [] });
}

/** The text inside the quotes that open a value, without the closing quote and what follows it. */
function unquote(value: string): string | undefined {
  const quoted = quotedText(value, 0);
  return quoted?.end === undefined ? undefined : value.slice(quoted.start, quoted.end);
}

/** The value after the characters that open it. A repeated group in the pattern would fail on millions of them. */
function withoutOpening(value: string, opening: RegExp): string {
  let start = 0;
  opening.lastIndex = 0;
  while (opening.test(value)) start = opening.lastIndex;
  return value.slice(start);
}

function decodePercent(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, run => {
    try { return decodeURIComponent(run); } catch { return run; }
  });
}

function decodeQuotedEscapes(value: string): string {
  return value.replace(/\\(?:u\{([\da-fA-F]{1,6})\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|([^\r\n]))/g,
    (escape, point, unit, byte, simple: string | undefined) => {
      if (simple !== undefined) {
        const controls: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
        return controls[simple] ?? simple;
      }
      const code = Number.parseInt(point ?? unit ?? byte, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
    });
}

/**
 * A text and what its escapes, percent signs and plus signs can stand for, each form once. `quoted` is the text of a
 * string, whose escapes are read as those of code too.
 */
function decodedForms(text: string, quoted: boolean): Iterable<string> {
  const escaped = text.includes('\\');
  const spaced = text.includes('+') ? text.replaceAll('+', ' ') : undefined;
  if (!escaped && spaced === undefined && !text.includes('%')) return [text];
  const forms = new Set([text]);
  if (escaped) forms.add(text.replace(/\\(.)/g, '$1'));
  if (escaped && quoted) forms.add(decodeQuotedEscapes(text));
  forms.add(decodePercent(text));
  if (spaced !== undefined) forms.add(decodePercent(spaced));
  return forms;
}

interface ValueDelimiters {
  delimited?: boolean;
  quoted?: boolean;
  query?: boolean;
  // The quotes of an attribute end the value.
  enclosed?: boolean;
}

// Without one of these, no form of a value holds a scheme whose credential counts.
const SCHEME_OR_ESCAPE = /basic|bearer|[\\%]/i;

/** The part of a match that quotes, a URL parameter or an attribute delimit. */
function delimitedValue(match: string, { delimited, quoted, query, enclosed }: ValueDelimiters): string | undefined {
  const whole = unquote(match);
  if (whole !== undefined) return whole;
  // The string or tag that holds a URL ends its last parameter.
  const separator = query ? match.search(/(?!^)[&#"'`<>\\]/) : -1;
  if (separator >= 0) return match.slice(0, separator);
  return delimited || quoted || (query && enclosed) ? match : undefined;
}

/**
 * Every form in which a page can repeat the value of an assignment or, with `delimited`, of an
 * attribute. Where the value ends is not certain in an assignment, so each possible end counts.
 * These forms are always compared.
 */
function plainForms(match: string, delimited = false): Set<string> {
  const inQuotes = (value: string) => /^["'`]/.test(value) ? unquote(value) : undefined;
  const forms = new Set([match]);
  const bases = /^[\w.~/-]*\w$/.test(match) ? [] : [match];
  if (bases.length && !delimited && inQuotes(match) === undefined) {
    const value = withoutOpening(match, PLAIN_VALUE_OPENING);
    for (const end of ASSIGNED_VALUE_ENDS) {
      const index = value.search(end);
      bases.push(index < 0 ? value : value.slice(0, index));
    }
    for (const base of new Set(bases)) {
      let end = base.length;
      while (end > 0 && /[!-/:-@[-`{-~]/.test(base[end - 1]!)) end--;
      bases.push(base.slice(0, end));
    }
  }
  const mayNameScheme = SCHEME_OR_ESCAPE.test(match);
  for (const base of new Set(bases)) {
    for (const text of [base, inQuotes(base)]) {
      if (!text) continue;
      for (const decoded of decodedForms(text, false)) {
        for (const form of [decoded, inQuotes(decoded)]) {
          if (!form) continue;
          forms.add(form);
          const header = mayNameScheme && /(?:^|[\s:])(?:Basic|Bearer)\s+(([^\s,;]+)[^]*)$/i.exec(form);
          if (header) forms.add(header[1]!).add(header[2]!);
        }
      }
    }
  }
  // Part of a mask is not a credential.
  return new Set([...forms].filter(form => !REDACTED.includes(form) && (form === match || form.length <= MAX_DERIVED_FORM_LENGTH)));
}

/** The forms of values that were read already. The header rule and the assignment rule often read the same value. */
interface KnownForms { plain: Map<string, Set<string>>; derived: Map<string, Map<string, CredentialMatching>> }
const knownForms = (): KnownForms => ({ plain: new Map(), derived: new Map() });

/**
 * The plain forms of a value, and then those that only its delimiters, escapes or Basic pair give.
 * With `added`, a long plain form is compared like the others, because the shared scan does not find the value.
 */
function credentialForms(match: string, delimiters: ValueDelimiters, added = false, known = knownForms()): Array<[string, CredentialMatching]> {
  const exact = delimitedValue(match, delimiters);
  // For one value, the length of its delimited part tells which part that is.
  const key = `${Number(delimiters.delimited ?? false)}${Number(delimiters.quoted ?? false)}${exact?.length ?? ''} ${match}`;
  let forms = known.derived.get(key);
  if (!forms) known.derived.set(key, forms = derivedForms(match, delimiters, exact));
  if (added) return [...forms];
  let plain = known.plain.get(key);
  if (!plain) known.plain.set(key, plain = plainForms(match, delimiters.delimited));
  const all: Array<[string, CredentialMatching]> = [];
  for (const form of plain) all.push([form, undefined]);
  for (const entry of forms) if (entry[1] === 'anywhere' || !plain.has(entry[0])) all.push(entry);
  return all;
}

/** The forms that the delimiters of a value, its escapes and its Basic pair give, next to the plain ones. */
function derivedForms(match: string, { delimited, quoted }: ValueDelimiters, exact: string | undefined): Map<string, CredentialMatching> {
  const whole = unquote(match);
  const forms = new Map<string, CredentialMatching>();
  const add = (form: string, pair = false) => {
    if (REDACTED.includes(form)) return; // Part of a mask is not a credential.
    const long = form !== match && form.length > MAX_PLAIN_FORM_LENGTH;
    forms.set(form, long ? 'long' : pair ? 'anywhere' : forms.get(form));
  };
  add(match);
  if (exact) add(exact);
  const bases = /^[\w.~/-]*\w$/.test(match) ? [] : [match];
  // In a string that holds code, the escapes of the value are escaped too.
  const inner = quoted ? match : whole;
  if (inner && /\\\\|^\s|\s$/.test(inner)) bases.push(inner.trim(), decodeQuotedEscapes(inner));
  if (bases.length && !delimited && (whole === undefined || !/^["'`]/.test(match))) {
    // Inside quotes an escape at the start can also belong to the value, as can an equals sign or a typographic quote.
    const opened = [ASSIGNED_VALUE_OPENING, PLAIN_VALUE_OPENING].map(opening => withoutOpening(match, opening));
    for (const value of new Set(quoted ? [match, ...opened] : opened)) {
      for (const end of ASSIGNED_VALUE_ENDS) {
        const index = value.search(end);
        bases.push(index < 0 ? value : value.slice(0, index));
      }
    }
    for (const base of new Set(bases)) {
      for (const trailing of [/[!-/:-@[-`{-~]/, /[!-/:-@[-`{-~“”‘’…]/]) {
        let end = base.length;
        while (end > 0 && trailing.test(base[end - 1]!)) end--;
        bases.push(base.slice(0, end));
      }
    }
  }
  const mayNameScheme = SCHEME_OR_ESCAPE.test(match);
  for (const base of new Set(bases)) {
    const unquoted = base === match ? whole : unquote(base);
    for (const text of [base, unquoted]) {
      if (!text) continue;
      for (const decoded of decodedForms(text, Boolean(inner) || text === unquoted)) {
        for (const form of [decoded, unquote(decoded)]) {
          if (!form || (text !== exact && form.length > MAX_DERIVED_FORM_LENGTH)) continue;
          add(form);
          const header = mayNameScheme && /(?:^|[\s:])(Basic|Bearer)\s+(([^\s,;]+)[^]*)$/i.exec(form);
          if (!header) continue;
          add(header[2]!);
          add(header[3]!);
          if (header[1]!.toLowerCase() === 'basic') {
            const pair = decodeBasicPair(header[3]!);
            if (pair) {
              add(pair, true);
              if (!pair.startsWith(':')) add(header[3]!, true);
            }
          }
        }
      }
    }
  }
  return forms;
}

const PLAIN_PARAMETER = /(?<![\w-])[\w-]+\*?\s*=\s*([^\s,;"']+)/g;
// The first word of a value is its scheme or, when it does not read like a word, the credential.
const SCHEME = /^[A-Z]?[a-z]+$/;
const NAME_ALONE = /^(?=[^]{1,64}$)\W*[a-z_-]*authorization[a-z_-]*\W*$/i;

// Between any two quotes, and between two of one kind, a value can hold a string that the page repeats.
const STRING_ENDS = [/(?<!\\)\\*["'`]|[“”‘’]|&(?:quot|apos|#(?:3[49]|96|x2[27]|x60));/i, /(?<!\\)\\*"/, /(?<!\\)\\*'/, /(?<!\\)\\*`/];

// The text between two strings, such as an operator or the name of the next property.
const BETWEEN_STRINGS = /^\s*(?:\n|[,;:)\]}?+&|.](?![\w/])|\.\w+\()/;
// A short parameter is recorded when it has letters and digits.
const SHORT_CODE = /^(?=.*[a-z])(?=.*\d)[\w-]{6,}$/i;

const ENCODING_ALONE = new RegExp(`^\\s*${ENCODING}\\s*$`, 'i');
// Digits of the code around a value: the name of an encoding, or the size that a call takes.
const CODE_DIGITS = new RegExp(`(["'\`])${ENCODING}\\1|\\(\\d{1,3}\\)`, 'gi');
// The name with which code looks a value up: `getItem('access_token')`, `process.env['API_TOKEN']`.
const LOOKUP = /((?:\b(?:get\w{0,32}|env)\(|[\w$)\]](?:\?\.)?\[)\s{0,8}\\{0,4}["'`])([a-z_.:$-]{1,64})(?=\\{0,4}["'`]\s{0,8}[\])])/gi;
// Names and calls without a string or a digit, such as `opts.token` or `await getHeader(user)`, and a sign that closes the code.
const REFERENCE = /^\s*(?:(?:await|new)\s+)?[a-z_$]+(?:\??\.[a-z_$]+|\([a-z_$.,\s]*\))*\s*(?:([;)}\]])\s*)?$/i;

/** Whether a text is a mask or a part of one. */
const isMask = (text: string) => !/[\p{L}\p{N}]/u.test(text.includes('REDACTED') ? text.replace(/\[?REDACTED\]?/g, '') : text);

const NEXT_PROPERTY = /^,\s*["'`]?[\w$-]+["'`]?\s*:/;
const NEXT_STATEMENT = /^;?\s*(?:[\w$.]+\(|(?:const|let|var|if|for|return|function)\b)|^;[^\S\n]*\n\s*(?![\w-]+\*?=\S)/;
// A header that a script holds as text, such as `Authorization: Digest a="x", b="y"`.
const HEADER_TEXT = /^\s*[\w-]+\s+[\w-]+\*?\s*=/;
const JOINED_BRACKET = /^\)\s*(?:[+&~]|\.(?!\w)|\|\||<<)/;
const MAX_VALUE_NAME_LENGTH = 256;
// Without one of these signs, a text is one expression.
const EXPRESSION_SIGN = /["'`,;()[\]{}\n]/;
const QUOTE_ENTITY = /&(?:(quot|#34|#x22)|(apos|#39|#x27)|#96|#x60);/gi;

/** Where the first word outside the strings stands. A quote that does not close is read as any other sign. */
function wordOutsideStrings(source: string): number {
  // Behind a quote that does not close, no other one of its kind closes.
  const open = new Set<string>();
  for (let position = 0; position < source.length; position++) {
    const sign = source[position]!;
    if (/\w/.test(sign)) return position;
    if (!/["'`]/.test(sign) || open.has(sign)) continue;
    let end = position + 1;
    while (end < source.length && source[end] !== sign) end += source[end] === '\\' ? 2 : 1;
    if (end < source.length) position = end;
    else open.add(sign);
  }
  return -1;
}

/**
 * Where the expression of an authorization value ends. The mask can go on over later statements, whose strings do not
 * belong to the value. `quote` opens the string that holds the name. Without quotes, a header has parameters of its own.
 * In the code of a script the value ends with its first expression, or with the next one when only that spells out a value.
 */
function headerExpressionEnd(match: string, quote: string, inCode: boolean): number {
  // Quotes that are written as entities are read as quotes, at the same place.
  const source = quote + (match.includes('&') ? match.replace(QUOTE_ENTITY, (entity, double, single) => (double ? '"' : single ? "'" : '`').padStart(entity.length)) : match);
  if (!EXPRESSION_SIGN.test(source)) return match.length;
  const script = readScript(source);
  const string = /^\s*["'`]/.test(source);
  // A string that goes on in the next line, or a quote before a word inside the header: the text is no code.
  const first = string ? script.partAt(source.search(/\S/)) : undefined;
  if (first) {
    const closed = first.end - first.start > 1 && source[first.end - 1] === source[first.start];
    const after = source.charAt(first.end);
    if ((!closed && after !== '$') || (quote && closed && /\w/.test(after))) return match.length;
  }
  const code = inCode && !HEADER_TEXT.test(source);
  // Where the first word stands outside the strings.
  const word = string && !code ? wordOutsideStrings(source) : -1;
  const firstEnd = script.expressionEnd(0);
  const inNext = code && source[firstEnd] === ',' && !looksLikeValue(source.slice(0, firstEnd)) && looksLikeValue(source.slice(firstEnd, script.expressionEnd(firstEnd + 1)));
  for (let end = firstEnd; end < source.length; end = script.expressionEnd(end + 1)) {
    const rest = source.slice(end, end + 256);
    const goesOn = code ? JOINED_BRACKET.test(rest) || (inNext && end === firstEnd) : rest[0] === ',' ? !NEXT_PROPERTY.test(rest) && !(word >= 0 && word < end)
      : /[;\n]/.test(rest[0]!) ? string ? /^\s*["'`]/.test(rest) : !NEXT_STATEMENT.test(rest) : JOINED_BRACKET.test(rest);
    if (!goesOn) return Math.max(0, end - quote.length);
  }
  return match.length;
}

/** The quote that opens the string with the name at this position, when the string goes on behind the name. */
function quoteBefore(text: string, name: number, prefix: string): string {
  if (/["'`]/.test(prefix)) return '';
  const first = Math.max(0, name - MAX_VALUE_NAME_LENGTH);
  let start = name;
  while (start > first && /[\w-]/.test(text[start - 1]!)) start--;
  const before = start > first ? text[start - 1]! : '';
  return /["'`]/.test(before) ? before : '';
}

/**
 * Record the forms in which a page can repeat an authorization value, also without its scheme, and its long parameters.
 * `quote` opens the string that holds the name of the header. With `inCode`, the name stands in the code of a script.
 */
function rememberHeader(
  context: CredentialSink, prefix: string, match: string, delimiters: ValueDelimiters,
  fragments?: CheckpointTextCredential['fragments'], joined?: boolean, quote = '', inCode = false, known = knownForms(),
) {
  // Masks alone are not a value.
  if (!context.textCredentials || !match.replaceAll(REDACTED, '').trim()) return;
  const isCredential = (text: string) => !KNOWN_SCHEME.test(text.trim()) && !NAME_ALONE.test(text) && !isMask(text);
  const rememberWhole = () => {
    if (joined && isCredential(match)) rememberCredential(context, prefix, match, fragments?.filter(({ value }) => isCredential(value)), 'apart');
  };
  // No form is longer than the value.
  if (match.length < ASSIGNED_COPY_LENGTH) return rememberWhole();
  const forms = new Set<string>();
  // The value can run on into other headers.
  const headers = [match];
  const whole = delimiters.quoted || delimiters.delimited;
  // The strings of a value, as far as its own expression goes.
  const values: string[] = [];
  const references = new Set<string>();
  let headerStart = 0;
  let opening = quote;
  const addHeader = (header: string) => {
    const value = whole && !headerStart ? header : header.slice(0, headerExpressionEnd(header, opening, inCode));
    // The name of a value in code is no value. Outside a script, the sign behind it tells that it is code.
    const code = whole || opening ? undefined : REFERENCE.exec(value);
    const reference = code && (inCode || code[1] || /^[;,)}\]]/.test(header.charAt(value.length)));
    if (reference) references.add(header);
    values.push(reference ? '' : value.replace(LOOKUP, (_text, before: string, name: string) => before + ' '.repeat(name.length)));
    return value.length;
  };
  for (const { index, start } of authorizationValueStarts(match)) {
    headers.push(match.slice(headerStart, index));
    addHeader(match.slice(headerStart, index));
    headerStart = start;
    opening = quoteBefore(match, index, match.slice(index, start));
  }
  const lastLength = addHeader(match.slice(headerStart));
  if (headerStart) headers.push(match.slice(headerStart));
  // The first value ends in the text of the page at the same place as in the whole match.
  let rest = headers.length > 1 ? match.length : lastLength;
  let at = 0;
  const parts = (fragments ?? []).map(({ value }) => {
    const length = Math.min(value.length, rest);
    // With one header, its value has the same places as the match.
    const part = headers.length === 1 && match.startsWith(value, at) ? values[0]!.slice(at, at + length) : value.slice(0, length);
    at += value.length;
    rest -= length;
    return part;
  });
  for (const header of headers) {
    if (references.has(header)) continue;
    for (const [form] of credentialForms(header, delimiters, false, known)) {
      forms.add(form);
      const [, scheme = '', credentials] = /^\s*([^\s,;=:"']+)\s+(\S[^]*)$/.exec(form) ?? [];
      // The forms of these two schemes are complete.
      if (!credentials || /^\W*(?:Basic|Bearer)\s/i.test(header)) continue;
      forms.add(credentials).add(/^[^\s,;]+/.exec(credentials)?.[0] ?? '');
      if (!SCHEME.test(scheme)) forms.add(scheme);
    }
  }
  rememberWhole();
  for (const form of forms) if (labelLength(form) >= ASSIGNED_COPY_LENGTH && isCredential(form)) rememberCredential(context, prefix, form, undefined, 'apart');
  const texts = [...values, ...parts].flatMap(header => header.includes('\\') ? [header, header.replace(/\\(.)/g, '$1')] : [header]);
  const parameters = new Set(texts.flatMap(text => [
    ...(/["'`“”‘’&]/.test(text) ? STRING_ENDS.flatMap(ends => text.split(ends)) : [text]).filter(part => !BETWEEN_STRINGS.test(part)),
    ...text.includes('=') ? Array.from(text.matchAll(PLAIN_PARAMETER), found => found[1]!) : [],
  ]));
  for (const parameter of parameters) {
    // A string can also hold a scheme and one word, or start with a separator.
    for (const value of [parameter, parameter.split(/[&#<>()[\]{}|`\\\n]/, 1)[0]!, /^\s*(?:[\w-]+\s+|[,;:.])(\S+)\s*$/.exec(parameter)?.[1] ?? '']) {
      if ((labelLength(value) >= DISTINCTIVE_ATTRIBUTE_LENGTH || SHORT_CODE.test(value.trim())) && isCredential(value) && !ENCODING_ALONE.test(value)) rememberCredential(context, prefix, value, undefined, 'apart');
    }
  }
}

/**
 * Record one recognized credential, so that copies without its prefix are masked too. Every scan
 * records through this function. Joined text also keeps a short match, and the fragments of a split one.
 * With `enclosed`, the quotes of an attribute end the text.
 */
function recordCredential(
  text: string, { prefixStart, start, end, added, header }: CredentialSpan, context: CredentialSink,
  { joined, enclosed, fragments, inTag, login }: {
    joined?: boolean; enclosed?: boolean; fragments?: CheckpointTextCredential['fragments'] | undefined; inTag?: ((position: number) => boolean) | undefined;
    login?: LoginValueScope | undefined;
  } = {},
) {
  const prefix = text.slice(prefixStart, start).trimEnd();
  const match = text.slice(start, end);
  const name = authorizationNameIndex(prefix);
  const script = name >= 0 ? login?.script?.(prefixStart + name) : undefined;
  const known = knownForms();
  const inCode = script !== undefined && !script.text.partAt(prefixStart + name - script.start)?.comment;
  if (name >= 0 && (header || !inTag?.(prefixStart + name))) rememberHeader(context, prefix, match, { quoted: AFTER_OPENING_QUOTE.test(prefix) }, fragments, joined, quoteBefore(text, prefixStart, prefix), inCode, known);
  if (header) return;
  // After a colon, a value of ordinary words or the name itself is hidden in its place only. Its copies are words of the page.
  const colon = !prefix.includes('=') && /:\W*$/.test(prefix);
  if (colon && (isPlainText(match) || repeatsName(prefix, match))) return;
  const assigned = prefix.includes('=') || AFTER_OPENING_QUOTE.test(prefix) || (colon && /\d/.test(match.replace(CODE_DIGITS, '')));
  const delimitersAt = (source: string, name: string, nameStart: number, last: boolean): ValueDelimiters => ({
    enclosed: enclosed === true && last,
    quoted: AFTER_OPENING_QUOTE.test(name),
    query: URL_PARAMETER_START.test(source.slice(Math.max(0, nameStart - MAX_PARAMETER_NAME_LENGTH), nameStart)),
  });
  const delimiters = assigned ? delimitersAt(text, prefix, prefixStart, end === text.length) : undefined;
  if (joined || !prefix.includes('=')) rememberCredential(context, prefix, match, fragments);
  if (!delimiters) {
    if (/^basic$/i.test(prefix)) {
      const pair = decodeBasicPair(match);
      if (pair) rememberCredential(context, prefix, pair, undefined, 'anywhere');
      if (pair && !pair.startsWith(':')) rememberCredential(context, prefix, match, undefined, 'anywhere');
    }
    return;
  }
  const rememberForms = (name: string, value: string, before: string, valueDelimiters: ValueDelimiters) => {
    if (value.length < ASSIGNED_COPY_LENGTH) return;
    // A short URL parameter is usually a page, tab or count that the page also shows as a label.
    const shortest = /[?&#;]/.test(before) ? DISTINCTIVE_ATTRIBUTE_LENGTH : ASSIGNED_COPY_LENGTH;
    for (const [form, matching] of credentialForms(value, valueDelimiters, added, known)) {
      if (matching || labelLength(form) >= shortest) rememberCredential(context, name, form, undefined, matching);
    }
  };
  rememberForms(prefix, match, text.charAt(prefixStart - 1), delimiters);
  if (!match.includes('=')) return;
  // The match can run on into other assignments, such as the following URL parameters.
  const headers = new Set<string>();
  for (const separators of NEXT_ASSIGNMENTS) {
    const next: SnapshotCredentialSpan[] = [];
    snapshotTextRedactions(match.replace(separators, ' '), [], undefined, { ranges: next });
    for (const span of next) {
      const name = match.slice(span.prefixStart, span.start).trimEnd();
      if (!name.includes('=')) continue;
      const nextDelimiters = delimitersAt(match, name, span.prefixStart, end === text.length && span.end === match.length);
      if (span.header) {
        const header = match.slice(span.start, span.end);
        if (!headers.has(header) && !inTag?.(start + span.prefixStart)) rememberHeader(context, name, header, nextDelimiters, undefined, undefined, quoteBefore(match, span.prefixStart, name), inCode, known);
        headers.add(header);
      } else rememberForms(name, match.slice(span.start, span.end), match.charAt(span.prefixStart - 1), nextDelimiters);
    }
  }
}

/** A credential, which is `added` when only the checkpoint scan finds it and not the shared one. */
type CredentialSpan = SnapshotCredentialSpan & { added?: boolean };

interface CredentialCollector {
  ranges: CredentialSpan[] | undefined;
  limit?(prefixStart: number, payloadStart: number): number;
  /** The end of the element that holds the value. A value in quotes goes on up to it. */
  scopeEnd?(prefixStart: number, payloadStart: number): number;
  line?(prefixStart: number, payloadStart: number): ShownLine | undefined;
  login?: LoginValueScope | undefined;
}

/** Find values that do not directly follow the equals sign, or whose quotes the shared scan does not read. */
function assignedValueSpans(value: string, collector: CredentialCollector | undefined): SnapshotCredentialSpan[] {
  const spans: SnapshotCredentialSpan[] = [];
  const operators = new RegExp(VALUE_OPERATOR);
  const consume = (pattern: RegExp, position: number) => {
    pattern.lastIndex = position;
    return pattern.test(value) ? pattern.lastIndex : position;
  };
  const quotedAt = quotedTextReader(value);
  /** The first name in a value whose own value can go on behind it, or the end of the value. */
  const nameInside = (start: number, end: number) => {
    const inner = new RegExp(VALUE_OPERATOR);
    inner.lastIndex = start;
    for (let found = inner.exec(value); found && found.index < end; found = inner.exec(value)) if (hasKnownAssignmentName(found[1]!)) return found.index;
    return end;
  };
  for (let operator = operators.exec(value); operator; operator = operators.exec(value)) {
    if (!isSensitiveAttributeName(operator[1]!)) continue;
    const prefixStart = operator.index;
    const first = operators.lastIndex;
    let position = first;
    for (let count = 0; count < MAX_VALUE_OPERANDS; count++) {
      const operand = consume(VALUE_OPERAND, position);
      if (operand > position) {
        position = operand;
        continue;
      }
      const opening = consume(STRING_TAG, position);
      const scopeEnd = collector?.scopeEnd?.(prefixStart, Math.min(opening, value.length - 1)) ?? value.length;
      const quoted = quotedAt(opening, scopeEnd);
      if (!quoted) break;
      // Without a closing quote, everything up to the next element belongs to the value.
      const end = quoted.end ?? collector?.limit?.(prefixStart, opening) ?? value.length;
      if (quoted.end === undefined && end - quoted.start > MAX_DERIVED_FORM_LENGTH) break;
      // The shared scan reads complete values in plain quotes that follow the equals sign.
      const shared = quoted.end !== undefined && opening === prefixStart + operator[1]!.length + 1 && /["']/.test(value[opening]!);
      // The name of a module is no value.
      const module = quoted.end !== undefined && /\b(?:require|import)\($/.test(value.slice(Math.max(0, opening - 16), opening)) && !hasKnownAssignmentName(operator[1]!)
        && !looksLikeValue(value.slice(quoted.start, end));
      if (!shared && !module && value.slice(quoted.start, end).trim()) spans.push({ prefixStart, start: quoted.start, end });
      const close = quoted.close ?? end;
      operators.lastIndex = close;
      const inside = hasKnownAssignmentName(operator[1]!) ? end : nameInside(quoted.start, end);
      if (inside < end) {
        operators.lastIndex = inside;
        break;
      }
      position = consume(NEXT_OPERAND, close);
      if (position === close) break;
    }
    if (position !== first || first === prefixStart + operator[1]!.length + 1) continue;
    const end = Math.min(consume(SPACED_VALUE, first), collector?.limit?.(prefixStart, Math.min(first, value.length - 1)) ?? value.length);
    if (end > first) spans.push({ prefixStart, start: first, end });
  }
  return spans;
}

/** Find Basic payloads that decode to a pair. The next element can go on with a payload or start other text. */
function basicPayloadSpans(
  value: string, edges: ReadonlySet<number> | undefined, collector: CredentialCollector | undefined,
): SnapshotCredentialSpan[] {
  const spans: SnapshotCredentialSpan[] = [];
  const payload = /[\da-z+/]+={0,2}/iy;
  for (const { 0: prefix, index } of value.matchAll(/Basic\s+/gi)) {
    if (index > 0 && /\w/.test(value[index - 1]!) && !edges?.has(index)) continue;
    const start = payload.lastIndex = index + prefix.length;
    if (!payload.test(value)) continue;
    const bound = collector?.limit?.(index, start) ?? value.length;
    const end = Math.min(payload.lastIndex, bound);
    const candidates = new Set<number>();
    for (let edge = start + 1; edges?.size && edge < end && candidates.size < MAX_PAYLOAD_EDGES; edge++) {
      if (edges.has(edge)) candidates.add(edge);
    }
    for (const candidate of candidates.add(end)) {
      const ended = candidate === bound || edges?.has(candidate) || !/[\w+/=]/.test(value.charAt(candidate));
      if (ended && decodeBasicPair(value.slice(start, candidate))) spans.push({ prefixStart: index, start, end: candidate });
    }
  }
  return spans;
}

// Every rule for a credential needs one of these. Most texts and tags of a page have none.
const CREDENTIAL_SIGN = /[:=?]|basic\s|bearer|sk_|ghp_|xox|authorization/i;

function scanCheckpointCredentials(
  value: string, existing: readonly RedactionRange[] = [], edges?: ReadonlySet<number>, collector?: CredentialCollector,
): RedactionRange[] {
  if (!existing.length && !CREDENTIAL_SIGN.test(value)) return [];
  const credentials = collector?.ranges;
  // The shared scan with its own limits always counts. Everything below only adds to what it finds.
  const shared = snapshotTextRedactions(value, existing, edges, collector && {
    ranges: credentials, ...(collector.line && { line: collector.line }), login: collector.login, ...(collector.scopeEnd && { limit: collector.scopeEnd }),
  });
  if (!/[=?]|Basic\s|Bearer/i.test(value)) return shared;
  let joinedPrefixes: Set<number> | undefined;
  for (const match of value.matchAll(/Bearer(?=sk_(?:live|test)_|ghp_|xox[baprs]-)/gi)) {
    (joinedPrefixes ??= new Set(edges)).add(match.index + match[0].length);
  }
  const spans: SnapshotCredentialSpan[] = [...assignedValueSpans(value, collector), ...basicPayloadSpans(value, edges, collector)];
  const ranges = joinedPrefixes || collector?.limit
    ? mergeRedactions(shared, snapshotTextRedactions(value, existing, joinedPrefixes ?? edges, { ...collector, ranges: spans })) : shared;
  if (!spans.length) return ranges;
  spans.sort((left, right) => left.start - right.start);
  if (credentials) {
    const found = new Set(credentials.map(spanKey));
    for (const span of spans) if (!found.has(spanKey(span))) credentials.push({ ...span, added: true });
    credentials.sort((left, right) => left.start - right.start);
  }
  const merged: RedactionRange[] = [];
  for (const { start, end } of spans) appendRedaction(merged, { start, end });
  return mergeRedactions(ranges, merged);
}

const SPELLED_TAG = /<[a-z][\w:-]*(?=[\s/])/gi;
const SPELLED_PART = /[^<>=]+|=\s*(?:(\\{0,7}["'])[^]*?(?:\1|\[REDACTED\](?=\s)))?/y;

/** Tells which places lie in a tag that a text spells out, up to a `>` outside quotes. A mask can hide the closing quote. */
function spelledTags(text: string, noscript = false): (position: number) => boolean {
  // Another pass reads a form control in noscript text as markup, which a mask after its tag could leave open.
  if (noscript && text.search(CONTROL_CANDIDATE) >= 0) return () => true;
  const inside = new Uint8Array(text.length);
  const opening = new RegExp(SPELLED_TAG);
  for (let tag = opening.exec(text); tag; tag = opening.exec(text)) {
    let end = opening.lastIndex;
    for (SPELLED_PART.lastIndex = end; SPELLED_PART.test(text);) end = SPELLED_PART.lastIndex;
    inside.fill(1, tag.index, opening.lastIndex = end);
  }
  return position => inside[position] === 1;
}

// In the names of a tag and its attributes a colon does not separate a name from a value.
const MARKUP: LoginValueScope = { between: () => 'control', limit: (_prefixStart, payloadStart) => payloadStart };
const STYLE_TEXT: LoginValueScope = { between: () => undefined, limit: () => Infinity, style: () => true };
// Attributes that hold code: handlers of events, and those of libraries that read expressions from the page.
const SCRIPT_ATTRIBUTE = /^(?:on[a-z]|x-|v-|ng-|[@:])/i;
const scriptScope = (text: string): LoginValueScope => {
  let script: { text: ScriptText; start: number } | undefined;
  return { between: () => undefined, limit: () => Infinity, script: () => script ??= { text: readScript(text), start: 0 } };
};
const textScope = (tag: string | undefined, text: string) => tag === 'style' ? STYLE_TEXT : tag === 'script' ? scriptScope(text) : undefined;
const attributeScope = (name: string, value: string) => name === 'style' ? STYLE_TEXT : SCRIPT_ATTRIBUTE.test(name) ? scriptScope(value) : undefined;

/** Find and record the credentials in one decoded attribute, comment or other markup span. A tag shows no line of text. */
function scanMarkupCredentials(
  value: string, context: CredentialSink, enclosed = false, inTag?: (position: number) => boolean, login?: LoginValueScope,
): RedactionRange[] {
  if (!CREDENTIAL_SIGN.test(value)) return [];
  const line = (position: number) => inTag?.(position) ? undefined : { end: value.length, node: { start: 0, end: value.length }, wraps: false };
  const credentials: CredentialSpan[] | undefined = context.textCredentials && [];
  const ranges = scanCheckpointCredentials(value, [], undefined, { ranges: credentials, line, login });
  if (!credentials) return ranges;
  for (const credential of credentials) recordCredential(value, credential, context, { enclosed, inTag, login });
  return ranges;
}

/** Collect the credentials of an accessibility snapshot, whose other rows can repeat only the value. */
export function collectAccessibilityCredentials(textCredentials: CheckpointTextCredential[], marker?: string) {
  const sink: CredentialSink = { textCredentials, knownCredentials: new Map() };
  return (text: string): RedactedText => {
    for (const part of marker ? text.split(marker) : [text]) scanMarkupCredentials(part, sink);
    return { value: text, redactionCount: 0 };
  };
}

function assertUnambiguousTextareaBody(body: string) {
  // A serialized child node can contain its own closing tag. Script templates
  // and comparisons can also contain '<', so require a possible node opener.
  if (/<[A-Za-z!?_:\u0080-\u{10FFFF}]/u.test(body)) {
    throw new Error('Checkpoint HTML has an ambiguous sensitive textarea body');
  }
}

// One linear pass over a text element body. Candidates never recurse into
// nested text elements; only an iframe srcdoc is scanned as its own document.
function scanControlCandidates(body: string, context: HtmlRedactionContext): RedactionRange[] {
  // Nested scans reach this function too, so each call owns its regex state.
  const candidates = new RegExp(CONTROL_CANDIDATE);
  const ranges: RedactionRange[] = [];
  let candidate = candidates.exec(body);
  while (candidate) {
    const start = candidate.index;
    candidates.lastIndex = start + 1;
    candidate = candidates.exec(body);
    let end = candidate?.index ?? body.length;
    const fragment: ControlFragment = { kind: 'control' };
    let candidateRanges = scanHtml(body.slice(start, end), context, fragment);
    if (fragment.textareaBodyStart !== undefined) {
      const bodyStart = start + fragment.textareaBodyStart;
      const textareaEnd = new RegExp(TEXTAREA_END);
      textareaEnd.lastIndex = bodyStart;
      const close = textareaEnd.exec(body);
      if (!context.srcdocSource) assertUnambiguousTextareaBody(body.slice(bodyStart, close?.index));
      end = close ? close.index + close[0].length : body.length;
      candidateRanges = scanHtml(body.slice(start, end), context, { kind: 'control', textareaScope: true });
      candidates.lastIndex = end;
      candidate = candidates.exec(body);
    }
    for (const range of candidateRanges) {
      appendRedaction(ranges, { start: start + range.start, end: start + range.end });
    }
  }
  return ranges;
}

function scanHtml(html: string, context: HtmlRedactionContext, fragment?: HtmlFragment): RedactionRange[] {
  if (context.depth > 16) {
    if (context.tolerant) {
      scanMarkupCredentials(html, context);
      return html ? [{ start: 0, end: html.length }] : [];
    }
    throw new Error('Checkpoint HTML exceeds the embedded document depth limit');
  }
  // Fragments and tolerant documents never reject capture on a parse error.
  const lenient = Boolean(fragment || context.tolerant);

  const edits: RedactionRange[] = [];
  const textEdits: RedactionRange[] = [];
  const fallback = fragment?.kind === 'fallback' ? fragment.text : undefined;
  const controlsOnly = fragment?.kind === 'control';
  const joinedTextRun = fallback?.joinedText ?? { spans: [], boundary: false, lineEnd: false, controls: 0, length: 0 };
  const textRun = joinedTextRun.spans;
  const sourceOffset = fallback?.sourceOffset ?? 0;
  const textScopes: TextScope[] = [];
  const lastScopeByTag = new Map<string, number>();
  const labels: Label[] = [];
  const ids = new Map<string, Field | undefined>();
  const names: Array<RedactionRange & { field: Field | Label; value: string }> = [];
  const assignment = /[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"]*)"|'([^']*)'|([^ \t\n\f\r>]*))/dy;
  let offset = 0;
  let referenceIndex = 0;
  let cdataIndex = 0;
  const textareas: Array<Field | undefined> = [];
  let sensitiveTextareas = 0;
  let textStart = -1;
  let textEnd = -1;
  let textElement: { tag: string; start: number; forwardText: boolean } | undefined;
  let truncatedFieldStart: number | undefined;

  function addSpanEdits(target: RedactionRange[], span: DecodedSpan, ranges: readonly RedactionRange[]) {
    const { project, sourceStart } = span;
    for (const { start, end } of ranges) {
      appendRedaction(target, {
        start: project ? project(start, false) : sourceStart + start,
        end: project ? project(end, true) : sourceStart + end,
      });
    }
  }

  // Decode character references while retaining source offsets for edits.
  // Each projection consumes positions in increasing order.
  function decodeSpan(start: number, end: number, wholeValue?: string): DecodedSpan {
    const references = tokenizer.references;
    if (controlsOnly) {
      // This pass skips ordinary text and only decodes the spans it inspects.
      while (referenceIndex < references.length && references[referenceIndex]!.start < start) referenceIndex++;
    }
    if (referenceIndex === references.length || references[referenceIndex]!.start >= end) {
      return { value: html.slice(start, end), sourceStart: start, project: undefined };
    }
    const chunks: string[] = [];
    const mapping: Array<{ start: number; end: number; source: CharacterReference }> = [];
    let sourceOffset = start;
    let decodedOffset = 0;
    while (referenceIndex < references.length && references[referenceIndex]!.start < end) {
      const reference = references[referenceIndex++]!;
      if (reference.start < start || reference.end > end) throw new Error('Invalid HTML character reference span');
      if (wholeValue !== undefined) continue;
      chunks.push(html.slice(sourceOffset, reference.start), reference.decoded);
      decodedOffset += reference.start - sourceOffset;
      mapping.push({ start: decodedOffset, end: decodedOffset + reference.decoded.length, source: reference });
      decodedOffset += reference.decoded.length;
      sourceOffset = reference.end;
    }
    if (wholeValue !== undefined) return { value: wholeValue, sourceStart: start, project: undefined };
    chunks.push(html.slice(sourceOffset, end));
    let index = 0;
    let delta = start;
    const project = (point: number, endBias: boolean) => {
      let entry = mapping[index];
      while (entry && point >= entry.end) {
        delta = entry.source.end - entry.end;
        entry = mapping[++index];
      }
      return entry && point > entry.start ? (endBias ? entry.source.end : entry.source.start) : point + delta;
    };
    return { value: chunks.join(''), sourceStart: start, project };
  }

  function scanSpan(start: number, end: number, scan?: (value: string) => RedactionRange[]) {
    if (end <= start || (controlsOnly && !scan)) return;
    const span = decodeSpan(start, end);
    addSpanEdits(edits, span, scan ? scan(span.value) : context.formValueRanges?.(span.value, false) ?? scanMarkupCredentials(span.value, context, false, spelledTags(span.value, context.noscriptFragment)));
  }

  const scanTag = (start: number, end: number) => scanSpan(start, end, value => scanMarkupCredentials(value, context, false, () => true, MARKUP));
  // Whether the tags are the ones that a text element, comment or noscript element spells out.
  const inTag = controlsOnly || context.noscriptFragment ? () => true : undefined;

  function resolveLabel(label: Label): Field | undefined {
    const field = label.target === undefined ? label.implicit : ids.get(label.target);
    if (field?.values.size && label.nested) throw new Error('Checkpoint HTML has nested labels around a sensitive control');
    return field ?? undefined;
  }

  function matchesValue(field: Field | undefined, text: string): boolean {
    const value = normalizeLabel(text);
    return Boolean(value && value !== REDACTED && field?.values.has(value));
  }

  function closeTextScopes(first: number) {
    while (textScopes.length > first) {
      const { tag, previous, label } = textScopes.at(-1)!;
      textScopes.pop()!.end = joinedTextRun.length;
      if (tag === 'label' && label) label.end = textRun.length;
      if (previous === undefined) lastScopeByTag.delete(tag);
      else lastScopeByTag.set(tag, previous);
    }
  }

  function closeImpliedTextScopes(tag: string) {
    const latest = (...tags: string[]) => Math.max(...tags.map(name => lastScopeByTag.get(name) ?? -1));
    const closeWithin = (boundary: number, ...tags: string[]) => {
      const first = latest(...tags);
      if (first <= boundary) return;
      flushText();
      closeTextScopes(first);
    };
    // Author-supplied srcdoc can omit end tags that serialized DOM would include.
    if (closesParagraph.test(tag)) {
      closeWithin(latest('template', 'button', 'table', 'td', 'th', 'caption', 'applet', 'marquee', 'object'), 'p');
    }
    if (tag === 'li') closeWithin(latest('template', 'ol', 'ul', 'table'), 'li');
    if (tag === 'dt' || tag === 'dd') closeWithin(latest('template', 'dl', 'table'), 'dt', 'dd');
    if (/^(?:caption|col|colgroup|tbody|td|tfoot|th|thead|tr)$/.test(tag)) {
      closeWithin(latest('template', 'table'), 'td', 'th');
    }
  }

  // The whole attribute is masked, so text that repeats it has no prefix to recognize.
  function rememberAttribute(name: string, value: string) {
    if (!isSensitiveAttributeName(name)) return;
    if (/authorization/i.test(name) && !inTag) rememberHeader(context, '', value, { delimited: true });
    for (const [form, matching] of credentialForms(value, { delimited: true })) {
      if (matching) rememberCredential(context, '', form, undefined, matching);
      else if (labelLength(form) >= DISTINCTIVE_ATTRIBUTE_LENGTH) context.unrenderedValues.add(form);
    }
  }

  // Scan joined text with markup edges as possible word boundaries. Both the
  // source edits and propagation use the same scope-limited credential spans.
  function scanTextRun() {
    if (!textRun.length) return;
    const { textCredentials } = context;
    const joinedLength = joinedTextRun.length;
    const edges = new Set<number>();
    const blockStarts = [0];
    const spanAt = textRun.length > 1 ? new Uint32Array(joinedLength) : undefined;
    const joinedText = textRun.map(({ value, joinedStart, scope }, index) => {
      if (index > 0) edges.add(joinedStart);
      if (index > 0 && (scope?.block ?? 0) !== (textRun[index - 1]!.scope?.block ?? 0)) blockStarts.push(joinedStart);
      if (spanAt) {
        if (value.length === 1) spanAt[joinedStart] = index;
        else spanAt.fill(index, joinedStart, joinedStart + value.length);
      }
      return value;
    }).join('');
    const credentials: CredentialSpan[] | undefined = textCredentials && [];
    // Where the next element that ends a value starts, for each text node. Copies are still searched across it.
    const ends = new Uint32Array(spanAt ? textRun.length : 0);
    const lineEnds = new Uint32Array(ends.length);
    for (let index = ends.length - 1, end = joinedLength, lineEnd = joinedLength; index >= 0; index--) {
      ends[index] = end;
      lineEnds[index] = lineEnd;
      if (textRun[index]!.boundary) end = textRun[index]!.joinedStart;
      if (textRun[index]!.lineEnd) lineEnd = textRun[index]!.joinedStart;
    }
    const valueScope = (prefixStart: number, payloadStart: number) => {
      const scope = textRun[spanAt![prefixStart]!]!.scope;
      return scope && scope.end <= payloadStart ? textRun[spanAt![payloadStart]!]!.scope : scope;
    };
    const scopeEnd = spanAt && ((prefixStart: number, payloadStart: number) =>
      Math.min(valueScope(prefixStart, payloadStart)?.end ?? joinedLength, joinedLength));
    const quotedAt = quotedTextReader(joinedText);
    const limit = spanAt && scopeEnd && ((prefixStart: number, payloadStart: number) => {
      const prefix = joinedText.slice(prefixStart, payloadStart);
      const end = scopeEnd(prefixStart, payloadStart);
      if (/^Basic\s/i.test(prefix)) return ends[spanAt[payloadStart]!]!;
      if (/^Bearer(?:\s|$)/i.test(prefix)) {
        // Within its element a header can be wrapped over lines. It goes on after an inline element that holds
        // it, and in the text after one that holds only the value. A sibling of that one is separate.
        const scope = valueScope(prefixStart, payloadStart);
        const follows = scope === textRun[spanAt[prefixStart]!]!.scope || textRun[spanAt[end]!]?.scope === scope?.parent;
        return follows ? Math.max(end, ends[spanAt[end - 1]!]!) : end;
      }
      if (!/[=?]/.test(prefix)) return end;
      // A quoted value goes on up to its closing quote. Any other value ends at the next element that ends one.
      const close = quotedAt(/["']$/.test(prefix) ? payloadStart - 1 : payloadStart, end)?.end;
      return Math.min(ends[spanAt[close ?? payloadStart]!]!, end);
    });
    const inTag = (position: number) => {
      const { spelled, joinedStart } = textRun[spanAt?.[position] ?? 0]!;
      return spelled?.(position - joinedStart) === true;
    };
    const line = (prefixStart: number, payloadStart: number) => {
      const first = spanAt?.[payloadStart] ?? 0;
      if (inTag(first === (spanAt?.[prefixStart] ?? 0) ? prefixStart : payloadStart)) return undefined;
      // The text after an empty form control is not the value of the name before the control.
      if (spanAt && textRun[first]!.controls > textRun[spanAt[prefixStart]!]!.controls) return undefined;
      const close = scopeEnd && quotedAt(payloadStart, scopeEnd(prefixStart, payloadStart))?.end;
      const { scope, joinedStart, value: text } = textRun[first]!;
      // A button can stand between a name and its value. After the value it ends the line.
      const shown = scope?.button && !textRun[spanAt?.[prefixStart] ?? 0]!.scope?.button ? lineEnds : ends;
      const nodeEnd = joinedStart + text.length;
      return {
        // The text after a script or a style sheet does not go on with it.
        end: scope?.tag === 'script' || scope?.tag === 'style' ? nodeEnd : spanAt ? shown[spanAt[close ?? payloadStart]!]! : joinedLength,
        node: { start: joinedStart, end: nodeEnd }, wraps: !scope?.lineBreaks,
      };
    };
    // Where the block or element starts that the text of each node belongs to.
    const starts = new Uint32Array(ends.length);
    for (let index = 1; index < starts.length; index++) {
      const { boundary, controls, joinedStart, scope } = textRun[index]!;
      const previous = textRun[index - 1]!;
      const separate = boundary || controls !== previous.controls || (scope?.block ?? 0) !== (previous.scope?.block ?? 0);
      starts[index] = separate ? joinedStart : starts[index - 1]!;
    }
    const scripts = new Map<JoinedTextSpan, { text: ScriptText; start: number }>();
    const login: LoginValueScope | undefined = !spanAt ? textScope(textRun[0]!.scope?.tag, joinedText) : {
      style: position => textRun[spanAt[position]!]!.scope?.tag === 'style',
      script(position) {
        const span = textRun[spanAt[position]!]!;
        if (span.scope?.tag !== 'script') return undefined;
        const script = scripts.get(span) ?? { text: readScript(span.value), start: span.joinedStart };
        scripts.set(span, script);
        return script;
      },
      start: position => starts[spanAt[position]!]!,
      between(nameLast, payloadStart) {
        const name = spanAt[nameLast]!;
        const first = spanAt[payloadStart]!;
        if (textRun[name]!.controls !== textRun[first]!.controls) return 'control';
        const sameBlock = (textRun[name]!.scope?.block ?? 0) === (textRun[first]!.scope?.block ?? 0);
        return name === first || (sameBlock && ends[name]! > payloadStart) ? undefined : 'block';
      },
      limit: (prefixStart, payloadStart) => Math.min(ends[spanAt[payloadStart]!]!, scopeEnd!(prefixStart, payloadStart)),
    };
    const propagate = context.formValueRanges;
    const ranges = propagate ? blockStarts.flatMap((start, index) => {
      const block = joinedText.slice(start, blockStarts[index + 1]);
      return (shortCopyRanges(block, propagate) ?? propagate(block, false))
        .map(range => ({ start: start + range.start, end: start + range.end }));
    })
      : scanCheckpointCredentials(joinedText, [], edges, { ranges: credentials, line, login, ...(limit && { limit, scopeEnd }) });
    for (const credential of credentials ?? []) {
      let fragments: CheckpointTextCredential['fragments'] | undefined;
      if (spanAt) {
        const first = spanAt[credential.start]!;
        const last = spanAt[credential.end - 1]!;
        if (first !== last) {
          fragments = [];
          for (let index = first; index <= last; index++) {
            const { value, joinedStart } = textRun[index]!;
            const start = Math.max(0, credential.start - joinedStart);
            const end = Math.min(value.length, credential.end - joinedStart);
            const position = start > 0 ? 'end' : end < value.length ? 'start' : 'whole';
            fragments.push({ value: value.slice(start, end), position });
          }
        }
      }
      recordCredential(joinedText, credential, context, { joined: true, fragments, inTag, login });
      // The text after an inline element can also be separate from the header inside it.
      const inner = scopeEnd?.(credential.prefixStart, credential.start) ?? credential.end;
      if (inner > credential.start && inner < credential.end) recordCredential(joinedText, { ...credential, end: inner, added: true }, context, { joined: true, inTag, login });
    }
    const addTextEdits = (span: JoinedTextSpan, spanRanges: readonly RedactionRange[]) => {
      const { value, sensitive } = span;
      addSpanEdits(textEdits, span, sensitive && value !== REDACTED ? [{ start: 0, end: value.length }] : spanRanges);
    };
    if (!spanAt) {
      addTextEdits(textRun[0]!, ranges);
      return;
    }
    let index = 0;
    const local: CredentialSpan[] = [];
    const joined: RedactionRange[] = [];
    for (const span of textRun) {
      const { value, joinedStart } = span;
      const end = joinedStart + value.length;
      joined.length = 0;
      let range = ranges[index];
      while (range && range.start < end) {
        joined.push({ start: Math.max(0, range.start - joinedStart), end: Math.min(end, range.end) - joinedStart });
        if (range.end > end) break;
        range = ranges[++index];
      }
      local.length = 0;
      // A node-local match can end where the joined text has no word boundary.
      const copied = propagate ? shortCopyRanges(value, propagate) ?? [] : [];
      const known = mergeRedactions(joined, copied);
      if (!known.length && !CREDENTIAL_SIGN.test(value)) {
        addTextEdits(span, known);
        continue;
      }
      const own = textScope(span.scope?.tag, value);
      const spanMatches = scanCheckpointCredentials(value, known, undefined, { ranges: textCredentials && local, line: position => inTag(joinedStart + position) ? undefined : ({ end: value.length, node: { start: 0, end: value.length }, wraps: !span.scope?.lineBreaks }), login: own });
      for (const credential of local) recordCredential(value, credential, context, { joined: true, inTag: position => inTag(joinedStart + position), login: own });
      addTextEdits(span, spanMatches);
    }
  }

  function scanText(start: number, end: number, scan = scanSpan) {
    const delimiters = tokenizer.cdataDelimiters;
    let delimiter = delimiters[cdataIndex];
    while (delimiter && delimiter.start < end) {
      scan(start, delimiter.start);
      start = delimiter.end;
      if (start > end) return;
      delimiter = delimiters[++cdataIndex];
    }
    scan(start, end);
  }

  function flushText() {
    if (textStart === -1) return;
    scanText(offset, textStart);
    scanText(textStart, textEnd, (start, end) => {
      if (end <= start) return;
      const sensitive = sensitiveTextareas > 0;
      if (controlsOnly && !sensitive) return;
      const span = decodeSpan(start, end);
      const { value, project } = span;
      if (sensitive) context.formValues.add(value);
      textareas.at(-1)?.body.push(value);
      if (controlsOnly) {
        if (value !== REDACTED) addSpanEdits(textEdits, span, [{ start: 0, end: value.length }]);
        return;
      }
      textRun.push({
        value, sensitive, spelled: /<[a-z]/i.test(html.slice(start, end)) ? spelledTags(value, context.noscriptFragment) : undefined, sourceStart: start + sourceOffset, boundary: joinedTextRun.boundary, lineEnd: joinedTextRun.lineEnd, controls: joinedTextRun.controls,
        project: project && fallback ? (point, endBias) => sourceOffset + project(point, endBias) : project,
        scope: textScopes.at(-1) ?? fallback?.scope, joinedStart: joinedTextRun.length,
      });
      joinedTextRun.boundary = joinedTextRun.lineEnd = false;
      joinedTextRun.length += value.length;
    });
    offset = textEnd;
    textStart = -1;
  }

  function appendText({ location }: Token.CharacterToken) {
    if (!location || textElement?.forwardText) return;
    if (textStart !== -1 && textEnd !== location.startOffset) flushText();
    if (textStart === -1) textStart = location.startOffset;
    textEnd = location.endOffset;
  }

  function tag(token: Token.TagToken, sensitive: boolean, type: string, field?: Field, label?: Label) {
    flushText();
    if (endsValue(token.tagName)) {
      joinedTextRun.boundary = true;
      if (token.tagName !== 'button') joinedTextRun.lineEnd = true;
    }
    if (token.type === Token.TokenType.END_TAG ? /^(?:select|textarea)$/.test(token.tagName) : token.tagName === 'input' && !WITHOUT_TEXT.test(type)) joinedTextRun.controls++;
    const { startOffset, endOffset } = token.location!;
    scanText(offset, startOffset);
    offset = startOffset;
    const valueName = valueNameOf(token);
    for (const attr of token.attrs) {
      const nameEnd = tokenizer.attributeOffsets.get(attr)! + attr.name.length;
      assignment.lastIndex = nameEnd;
      const match = assignment.exec(html);
      const range = match?.indices?.[1] ?? match?.indices?.[2] ?? match?.indices?.[3];
      if (!range) {
        if (attr.value) throw new Error('Invalid checkpoint HTML attribute span');
        continue;
      }
      const [start, end] = range;
      // The equals sign and opening quote delimit markup. The decoded value
      // is scanned separately, with the attribute name as its assignment key.
      if (!context.formValueRanges && !controlsOnly) scanTag(offset, nameEnd);
      if (sensitive && attr.name === 'value' && context.formValueRanges) {
        decodeSpan(start, end, attr.value);
      } else if (sensitive && attr.name === 'value') {
        // The full source span is masked. Reuse the tokenizer's decoded value
        // unless it normalized literal CR or NUL from the serialized input.
        // eslint-disable-next-line no-control-regex -- NUL is one of the two characters the tokenizer rewrites
        const wholeValue = /[\r\u0000]/.test(html.slice(start, end)) ? undefined : attr.value;
        const { value } = decodeSpan(start, end, wholeValue);
        if (value && value !== REDACTED) field?.values.add(normalizeLabel(value));
        scanMarkupCredentials(value, context, true, inTag);
        if (type === 'hidden') context.unrenderedValues.add(value);
        if (value && (fragment || !nonRenderedInputTypes.includes(type))) context.formValues.add(value);
        if (value && value !== REDACTED) appendRedaction(edits, { start, end });
        if (!fragment && context.depth === 0 && token.tagName === 'input') context.inputRange = { start, end };
      } else {
        scanSpan(start, end, value => {
          if (field && namingAttributes.has(attr.name)) names.push({ start, end, field, value });
          if (label?.target !== undefined && attr.name === 'for') names.push({ start, end, field: label, value });
          if (token.tagName === 'iframe' && attr.name === 'srcdoc') {
            return scanHtml(value, { ...context, depth: context.depth + 1, srcdocSource: true, tolerant: lenient });
          }
          const propagate = context.formValueRanges;
          if (propagate) return (readableAttributes.has(attr.name) && shortCopyRanges(value, propagate)) || propagate(value, false);
          const name = valueName && (attr.name === 'content' || attr.name === 'value') ? valueName : attr.name;
          rememberAttribute(name, value);
          // A sensitive name masks the whole value, which can still contain a recognized credential.
          return snapshotAttributeRedactions(name, value, scanMarkupCredentials(value, context, true, inTag, attributeScope(name, value)));
        });
      }
      offset = end;
    }
    if (!context.formValueRanges && !controlsOnly) scanTag(offset, endOffset);
    offset = endOffset;
  }

  // A serialized text element can contain literal markup from DOM children.
  // Inspect its control candidates within the outer tokenizer's boundary.
  // Noscript fallback text also joins the surrounding run. Other text keeps
  // its outer character scan.
  function scanTextElement(end: number) {
    const { tag, start, forwardText } = textElement!;
    textElement = undefined;
    const body = html.slice(start, end);
    const maskedBody = tag === 'textarea' && textareas.at(-1);
    if (maskedBody && !context.srcdocSource) assertUnambiguousTextareaBody(body);
    flushText();
    let ranges = !maskedBody && body.includes('<') ? scanControlCandidates(body, context) : [];
    if (body && forwardText) {
      const text: FallbackText = { joinedText: joinedTextRun, sourceOffset: start, scope: textScopes.at(-1) };
      ranges = mergeRedactions(scanHtml(body, {
        ...context, depth: context.depth + 1, noscriptFragment: true,
      }, { kind: 'fallback', text }), ranges);
    }
    for (const range of ranges) {
      appendRedaction(edits, { start: start + range.start, end: start + range.end });
    }
    if (forwardText) offset = end;
  }

  function declaration(token: Token.CommentToken | Token.DoctypeToken) {
    flushText();
    const { startOffset, endOffset } = token.location!;
    scanText(offset, startOffset);
    const raw = html.slice(startOffset, endOffset);
    if ('data' in token) {
      const opening = raw.startsWith('<!--') ? 4 : 0;
      const closing = raw.endsWith('-->') ? 3 : raw.endsWith('--!>') ? 4 : raw.endsWith('>') ? 1 : 0;
      scanSpan(startOffset + opening, endOffset - closing);
    } else {
      let cursor = startOffset;
      for (const quote of raw.matchAll(/"[^"]*"|'[^']*'/g)) {
        const start = startOffset + quote.index;
        const end = start + quote[0].length;
        scanSpan(cursor, start);
        scanSpan(start + 1, end - 1);
        cursor = end;
      }
      scanSpan(cursor, raw.endsWith('>') ? endOffset - 1 : endOffset);
    }
    offset = endOffset;
  }

  // Only foreign-content boundaries affect tokenization. Skip HTML tree
  // construction, which can revisit tokens and take quadratic time.
  const foreign: Array<{
    tag: string;
    ns: htmlNames.NS;
    integration: htmlNames.NS.HTML | htmlNames.NS.MATHML | undefined;
    scopeStart: number;
    previous: number | undefined;
  }> = [];
  const foreignTags = new Map<string, number>();
  const popForeign = () => {
    const entry = foreign.pop()!;
    if (entry.previous === undefined) foreignTags.delete(entry.tag);
    else foreignTags.set(entry.tag, entry.previous);
  };
  const updateForeignNode = () => {
    const parent = foreign.at(-1);
    // CDATA depends on the node's namespace, even at an integration point.
    tokenizer.inForeignNode = Boolean(parent && parent.ns !== htmlNames.NS.HTML);
  };
  const exitForeign = () => {
    let current = foreign.at(-1);
    while (current && current.ns !== htmlNames.NS.HTML && !current.integration) {
      popForeign();
      current = foreign.at(-1);
    }
  };
  const tokenizer = new CheckpointTokenizer({ sourceCodeLocationInfo: true }, {
    onStartTag(token) {
      // A candidate inspects its own tag; later markup belongs to no control.
      if (controlsOnly && token.location!.startOffset !== 0) return;
      if (context.srcdocSource && textScopes.length && !tokenizer.inForeignNode) closeImpliedTextScopes(token.tagName);
      const type = token.attrs.find(attr => attr.name === 'type')?.value.toLowerCase() ?? '';
      const sensitive = isSensitiveFormField(token, type);
      const field: Field | undefined = sensitive && !context.formValueRanges ? { values: new Set(), body: [] } : undefined;
      if (field && !fragment && context.depth === 0 && context.liveValues?.size) {
        const { startOffset, endOffset } = token.location!;
        const live = context.liveValues.get(endOffset);
        if (live?.start === startOffset) {
          context.liveValues.delete(endOffset);
          field.values.add(normalizeLabel(live.value));
          context.formValues.add(live.value);
        }
      }
      const outerScope = textScopes.at(-1);
      const template = outerScope?.template ?? 0;
      const enclosing = outerScope?.label;
      let label: Label | undefined;
      if (token.tagName === 'label' && !controlsOnly && !context.formValueRanges) {
        flushText();
        const target = token.attrs.find(attr => attr.name === 'for')?.value;
        label = { target: target === undefined ? undefined : `${template}:${target}`, template, start: textRun.length, nested: Boolean(enclosing) };
        if (enclosing) enclosing.nested = true;
        labels.push(label);
      }
      const id = token.attrs.find(attr => attr.name === 'id')?.value;
      const labelable = labelableTags.has(token.tagName) && (token.tagName !== 'input' || type !== 'hidden');
      const key = `${template}:${id}`;
      // An explicit label resolves to the first element with that ID in its tree.
      if (id && !controlsOnly && !context.formValueRanges && !ids.has(key)) ids.set(key, labelable ? field : undefined);
      if (enclosing && enclosing.implicit === undefined && labelable) enclosing.implicit = field ?? null;
      tag(token, sensitive, type, field, label);
      if (sensitive && (fragment || token.tagName === 'textarea' || !nonRenderedInputTypes.includes(type))) {
        context.sensitiveFields.present = true;
      }
      if (fragment?.kind === 'control' && sensitive && token.tagName === 'textarea' && !fragment.textareaScope) {
        // The caller rescans this candidate through the textarea's closing tag.
        fragment.textareaBodyStart = token.location!.endOffset;
        tokenizer.pause();
        return;
      }
      let parent = foreign.at(-1);
      const entersSvg = parent?.ns === htmlNames.NS.MATHML && parent.tag === 'annotation-xml'
        && token.tagName === 'svg';
      const usesMathMlIntegration = parent?.integration === htmlNames.NS.MATHML
        && token.tagName !== 'mglyph' && token.tagName !== 'malignmark';
      let inHtml = !parent || parent.ns === htmlNames.NS.HTML
        || parent.integration === htmlNames.NS.HTML || usesMathMlIntegration || entersSvg;
      if (!inHtml && foreignContent.causesExit(token)) {
        exitForeign();
        parent = foreign.at(-1);
        inHtml = true;
      }
      let namespace = parent?.ns;
      if (inHtml) {
        if (token.tagName === 'svg') namespace = htmlNames.NS.SVG;
        else if (token.tagName === 'math') namespace = htmlNames.NS.MATHML;
        else namespace = parent ? htmlNames.NS.HTML : undefined;
      }
      // Document tags dispatched through an integration point do not open a scope.
      if (parent && inHtml && ['html', 'head', 'body'].includes(token.tagName)) return;
      const inHtmlNamespace = !namespace || namespace === htmlNames.NS.HTML;
      const opensScope = inHtmlNamespace ? !VOID_HTML_TAGS.has(token.tagName) : !token.selfClosing;
      if (opensScope && !controlsOnly) {
        const { tagName } = token;
        const previous = lastScopeByTag.get(tagName);
        lastScopeByTag.set(tagName, textScopes.length);
        textScopes.push({
          parent: outerScope, tag: tagName, end: Infinity, previous, template: tagName === 'template' ? token.location!.startOffset + 1 : template,
          block: blockTag.test(tagName) ? token.location!.startOffset + 1 : outerScope?.block ?? 0,
          button: outerScope?.button || tagName === 'button',
          lineBreaks: outerScope?.lineBreaks || keepsLineBreaks.test(tagName),
          label: tagName === 'template' ? undefined : label ?? enclosing,
        });
      }
      // Track source text through the closing tag, even if a foreign-content
      // breakout removes the textarea from the parser's open elements.
      if (token.tagName === 'textarea' && opensScope) {
        textareas.push(field);
        if (field) sensitiveTextareas += 1;
      }
      if (namespace && opensScope) {
        const previous = foreignTags.get(token.tagName);
        foreignTags.set(token.tagName, foreign.length);
        const adjusted = namespace === htmlNames.NS.SVG
          ? foreignContent.SVG_TAG_NAMES_ADJUSTMENT_MAP.get(token.tagName) : undefined;
        const id = adjusted ? htmlNames.getTagID(adjusted) : token.tagID;
        const integration = foreignContent.isIntegrationPoint(id, namespace, token.attrs, htmlNames.NS.HTML)
          ? htmlNames.NS.HTML : foreignContent.isIntegrationPoint(id, namespace, token.attrs, htmlNames.NS.MATHML)
            ? htmlNames.NS.MATHML : undefined;
        const scopeStart = parent && (parent.ns === htmlNames.NS.HTML) === (namespace === htmlNames.NS.HTML)
          ? parent.scopeStart : foreign.length;
        foreign.push({ tag: token.tagName, ns: namespace, integration, previous, scopeStart });
      }
      updateForeignNode();
      if (!inHtmlNamespace) return;
      const mode = token.tagName === 'noscript' && context.noscriptFragment ? undefined : HTML_TEXT_MODES.get(token.tagName);
      tokenizer.state = mode ?? TokenizerMode.DATA;
      // Fragments never recurse into nested text element bodies. The outer
      // candidate pass already covers every control opener inside them.
      if (mode && !fragment) {
        textElement = { tag: token.tagName, start: token.location!.endOffset, forwardText: token.tagName === 'noscript' };
      }
    },
    onEndTag(token) {
      if (controlsOnly && token.tagName !== 'textarea') return;
      if (textElement?.tag === token.tagName) scanTextElement(token.location!.startOffset);
      const type = token.attrs.find(attr => attr.name === 'type')?.value.toLowerCase() ?? '';
      tag(token, isSensitiveFormField(token, type), type);
      const textScope = lastScopeByTag.get(token.tagName);
      if (textScope !== undefined) closeTextScopes(textScope);
      if (token.tagName === 'textarea') {
        const field = textareas.pop();
        if (field) {
          sensitiveTextareas -= 1;
          field.values.add(normalizeLabel(field.body.join('')));
        }
      }
      if (token.tagName === 'br' || token.tagName === 'p') exitForeign();
      const index = foreignTags.get(token.tagName);
      if (index !== undefined) {
        // An end tag that crosses an open HTML/foreign boundary can be ignored
        // or reprocessed by the tree builder. Do not guess the next namespace.
        if (!lenient && index < foreign.at(-1)!.scopeStart) {
          throw new Error('Checkpoint HTML has a misnested foreign-content end tag');
        }
        while (foreign.length > index) popForeign();
      }
      updateForeignNode();
    },
    onCharacter: appendText,
    onWhitespaceCharacter: appendText,
    onNullCharacter: appendText,
    onComment: declaration,
    onDoctype: declaration,
    onEof() {},
    onParseError(error) {
      if (error.code !== ErrorCodes.eofInTag) return;
      // A serialized text element can end inside a tag in its fragment.
      // Mask the rest of an unfinished form control instead of guessing.
      if (!lenient) throw new Error('Checkpoint HTML has an unterminated tag');
      const pending = tokenizer.pendingToken;
      if (pending?.type !== Token.TokenType.START_TAG) return;
      const field = ['input', 'textarea'].includes(pending.tagName);
      // A candidate masks only its own unfinished tag. A tolerant document
      // masks after any unfinished tag's name.
      if (controlsOnly ? pending.location!.startOffset !== 0 : fragment && !field) return;
      truncatedFieldStart = pending.location!.startOffset + 1 + pending.tagName.length;
      if (field) context.sensitiveFields.present = true;
      const sensitive = isSensitiveFormField(pending, pending.attrs.find(attr => attr.name === 'type')?.value.toLowerCase() ?? '');
      for (const { name, value } of pending.attrs) {
        if (sensitive && name === 'value' && value) context.formValues.add(value);
        rememberAttribute(name, value);
        scanMarkupCredentials(value, context, false, inTag);
      }
    },
  });
  tokenizer.write(html, true);
  if (textElement) scanTextElement(html.length);
  flushText();
  if (truncatedFieldStart !== undefined) {
    scanText(offset, truncatedFieldStart);
    if (truncatedFieldStart < html.length) appendRedaction(edits, { start: truncatedFieldStart, end: html.length });
    offset = html.length;
  }
  scanText(offset, html.length);
  for (const field of textareas) if (field) field.values.add(normalizeLabel(field.body.join('')));
  const namingEdits = names.filter(({ field, value }) =>
    matchesValue('values' in field ? field : resolveLabel(field), value));
  for (const label of labels) {
    const field = resolveLabel(label);
    if (!field) continue;
    const parts = textRun.slice(label.start, label.end).filter(part => !part.sensitive && (part.scope?.template ?? 0) === label.template);
    if (matchesValue(field, parts.map(part => part.value).join(''))) {
      for (const part of parts) if (part.value.trim()) part.sensitive = true;
    }
  }
  if (fallback) {
    for (const scope of textScopes) scope.end = joinedTextRun.length;
    return mergeRedactions(edits, namingEdits);
  }
  if (!controlsOnly) scanTextRun();
  // Both lists are ordered. An edit from a bounded fragment can overlap an
  // edit in the outer text scan, including a sensitive textarea body.
  return mergeRedactions(mergeRedactions(edits, namingEdits), textEdits);
}
