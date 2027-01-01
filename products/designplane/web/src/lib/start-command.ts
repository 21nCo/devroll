import { START_COMMAND_META } from "@designplane/core";

/** The command that started this Designplane, when whoever started it named one. */
export function startCommand(): string | null {
  return document.querySelector<HTMLMetaElement>(`meta[name="${START_COMMAND_META}"]`)?.content || null;
}
