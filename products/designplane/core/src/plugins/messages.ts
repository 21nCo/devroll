import type { z } from "zod";

/**
 * Characters that move the cursor, break a line, turn the writing direction or are no character at all. A plugin's
 * texts are shown in a terminal, where one of these could overwrite what stands around it.
 */
const CONTROL = /[\p{Cc}\p{Cs}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u;
const EVERY_CONTROL = new RegExp(CONTROL.source, "gu");

const codeOf = (character: string) => `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;

/** The code of the first control character in a text, such as `U+000A`, or null. */
export function controlCharacter(text: string): string | null {
  const found = CONTROL.exec(text);
  return found ? codeOf(found[0]) : null;
}

/** A text as it can be shown anywhere: each control character stands as its code. */
export function printable(text: string): string {
  return text.replace(EVERY_CONTROL, (character) => `<${codeOf(character)}>`);
}

/** `places[0].whole.height`. */
export function fieldPath(path: readonly PropertyKey[]): string {
  return path.reduce<string>((before, part) => (typeof part === "number" ? `${before}[${part}]` : before === "" ? String(part) : `${before}.${String(part)}`), "");
}

function reason(issue: z.core.$ZodIssue): string {
  if (issue.code === "invalid_key") return issue.issues[0]?.message ?? issue.message;
  return issue.message;
}

/** One line for a file that does not have its form: the file, the first wrong field and what is expected there. */
export function invalidFileMessage(fileName: string, error: z.ZodError): string {
  const [issue, ...others] = error.issues;
  const more = others.length === 0 ? "" : ` (${others.length} more)`;
  if (!issue) return `${fileName} does not have the right form.`;
  if (issue.code === "unrecognized_keys") {
    return printable(`${fileName}: ${fieldPath([...issue.path, issue.keys[0] ?? ""])}: unknown field. Expected only the fields of this file's form.${more}`);
  }
  return printable(`${fileName}: ${fieldPath(issue.path) || "the file"}: ${reason(issue)}${more}`);
}
