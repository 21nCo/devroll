/** Whose pick a tile reports: every tile that is told to pick could say that something was clicked in it. */

/**
 * Whether the owner is in this tile: the pointer is over it, or it has the keyboard while the pointer is over no
 * tile. Any page can take the keyboard by itself, so the pointer counts first.
 */
export function ownerIsIn(iframe: HTMLIFrameElement, page: { readonly activeElement: Element | null; querySelector(selector: string): Element | null } = document): boolean {
  return (page.querySelector("iframe:hover") ?? page.activeElement) === iframe;
}
