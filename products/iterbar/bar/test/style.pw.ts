import type { Page } from "@playwright/test";
import { comment, fakeDaemon } from "./support/fake-daemon.js";
import { expect, inBar, mountBar, openPanel, PRICING, registerSlots, test } from "./support/fixtures.js";

/** Rules that try to restyle the bar from outside: inherited properties, the host element, tag names and variables. */
const HOSTILE_CSS = `
  :root { --ib-bg: rgb(255, 0, 0); --ib-fg: rgb(0, 255, 0); --ib-accent: rgb(255, 0, 255); --ib-margin: 300px; }
  html, body {
    font: italic 700 31px/3 "Comic Sans MS", cursive !important;
    color: rgb(255, 0, 0) !important;
    letter-spacing: 7px !important;
    text-transform: uppercase !important;
    text-align: right !important;
    cursor: wait !important;
    visibility: visible;
    word-spacing: 20px !important;
    direction: rtl !important;
    unicode-bidi: bidi-override !important;
  }
  * { box-sizing: content-box !important; }
  iterbar-bar {
    display: block !important; position: absolute !important; top: -9999px !important; opacity: 0 !important;
    visibility: hidden !important; transform: scale(0.1) !important; filter: blur(4px) !important;
    pointer-events: none !important; font-size: 50px !important; color: rgb(0, 0, 255) !important; zoom: 3 !important;
  }
  iterbar-bar[style], iterbar-bar:not(#x) { display: none !important; }
  button, select, summary, li, p, h2, div, span, details, ol, section {
    all: unset !important; background: rgb(255, 0, 0) !important; border: 9px solid red !important;
    font-size: 40px !important; padding: 30px !important; outline: none !important;
  }
  .bar, .dock, .toolbar, .panel, .version, .variant, .logo, .thread, .badge, #iterbar-panel { background: rgb(255, 0, 0) !important; display: none !important; }
  :focus-visible { outline: none !important; }
`;

const PROPERTIES = [
  "display", "position", "font-family", "font-size", "font-style", "font-weight", "line-height", "color",
  "background-color", "letter-spacing", "word-spacing", "text-transform", "text-align", "cursor", "visibility",
  "opacity", "border-top-width", "border-top-style", "padding-top", "box-sizing", "outline-style", "transform",
  "filter", "pointer-events", "direction", "unicode-bidi", "zoom",
];

const SELECTORS = [
  ".dock", ".toolbar", "[data-role=status]", "[data-role=comment]", "[data-role=inbox-toggle]", "[data-role=open-count]",
  "[data-role=logo]", "#iterbar-panel", ".panel-title", ".section-title", "[data-role=slot-name]",
  "[data-variant=v1]", "[data-variant=v2]", ".thread", ".thread summary", ".badge", ".thread-text",
];

async function barStyles(page: Page) {
  return page.evaluate(({ selectors, properties }) => {
    const root = document.querySelector("iterbar-bar")!.shadowRoot!;
    const result: Record<string, Record<string, string>> = {};
    for (const selector of selectors) {
      const element = root.querySelector(selector);
      if (!element) throw new Error(`missing ${selector}`);
      const style = getComputedStyle(element);
      result[selector] = Object.fromEntries(properties.map((property) => [property, style.getPropertyValue(property)]));
    }
    const box = root.querySelector(".toolbar")!.getBoundingClientRect();
    result.box = { x: String(box.x), y: String(box.y), width: String(box.width), height: String(box.height) };
    return result;
  }, { selectors: SELECTORS, properties: PROPERTIES });
}

async function pageStyles(page: Page) {
  return page.evaluate((properties) => {
    const result: Record<string, Record<string, string>> = {};
    for (const selector of ["html", "body", "#app", "#page-heading", "#page-text", "#page-button"]) {
      const style = getComputedStyle(document.querySelector(selector)!);
      result[selector] = Object.fromEntries(properties.map((property) => [property, style.getPropertyValue(property)]));
    }
    return { styles: result, sheets: document.styleSheets.length, adopted: document.adoptedStyleSheets.length };
  }, PROPERTIES);
}

/** Mounts the bar with a thread and a slot, pinned expanded with the variants panel open, the pointer off it. */
async function mountWithContent(page: Page, daemonUrl: string, token: string) {
  await page.evaluate(() => localStorage.setItem(window.fixture.BAR_STATE_STORAGE_KEY, JSON.stringify({ expanded: true, panel: "variants" })));
  await registerSlots(page, [PRICING]);
  await mountBar(page, { daemonUrl, token });
  await page.mouse.move(0, 0);
  await expect(inBar(page, ".thread")).toHaveCount(1);
  await expect(inBar(page, "[data-variant=v2]")).toBeVisible();
}

test("hostile page CSS does not change how the bar looks", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin, [comment("Styled thread", { status: "working" })]);
  await openFixture();
  await mountWithContent(page, daemon.url, daemon.token);
  const clean = await barStyles(page);

  await openFixture();
  await page.addStyleTag({ content: HOSTILE_CSS });
  // An inline style on the host is page CSS too.
  await page.evaluate(() => {
    window.fixture.defineIterbarBar();
    const bar = document.createElement("iterbar-bar");
    bar.setAttribute("style", "display: none !important; opacity: 0 !important");
    document.body.append(bar);
  });
  await mountWithContent(page, daemon.url, daemon.token);
  expect(await barStyles(page)).toEqual(clean);

  // Focus rings survive a page rule that removes outlines.
  await inBar(page, "[data-variant=v2]").focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const outline = await inBar(page, "[data-variant=v2]").evaluate((element) => getComputedStyle(element).outlineStyle);
  expect(outline).toBe("solid");
});

/** Ancestor rules that would make the page's root the bar's containing block, or paint over or hide it. */
const HOSTILE_ANCESTORS = [
  "body { transform: translate(-500px, -500px); }",
  "html { transform: scale(0.5); } body { will-change: transform; }",
  "body { filter: opacity(0); } html { filter: blur(6px); }",
  "html, body { opacity: 0; }",
  "html { zoom: 2; } body { zoom: 0.75; }",
  "html, body { contain: strict; } body { overflow: hidden; height: 50px; }",
  "body { position: relative; z-index: 2147483647; isolation: isolate; } #app { position: fixed; inset: 0; z-index: 2147483647; background: rgb(255, 0, 0); }",
];

async function barSnapshot(page: Page) {
  const bar = page.locator("iterbar-bar .toolbar");
  const box = await bar.boundingBox();
  if (!box) throw new Error("the bar has no box");
  const clip = { x: box.x + 16, y: box.y + 4, width: box.width - 32, height: box.height - 8 };
  const pixels = await page.screenshot({ clip, animations: "disabled", caret: "hide" });
  const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.localName ?? null, { x: box.x + box.width / 2, y: box.y + 8 });
  return { box, pixels, hit };
}

test("hostile ancestor CSS cannot move, scale, hide or cover the bar", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin, [comment("Ancestor check")]);
  await openFixture();
  await mountWithContent(page, daemon.url, daemon.token);
  const clean = await barSnapshot(page);
  expect(clean.hit).toBe("iterbar-bar");

  for (const css of HOSTILE_ANCESTORS) {
    await openFixture();
    await page.addStyleTag({ content: css });
    await mountWithContent(page, daemon.url, daemon.token);
    const hostile = await barSnapshot(page);
    expect(hostile.box, css).toEqual(clean.box);
    expect(hostile.hit, css).toBe("iterbar-bar");
    expect(hostile.pixels.equals(clean.pixels), css).toBe(true);
    // Still operable where it is drawn.
    await inBar(page, "[data-variant=v2]").click();
    await expect(inBar(page, "[data-variant=v2]"), css).toHaveAttribute("aria-pressed", "true");
    // The choice outlives the page load; switch back so the next case starts from the same pixels.
    await inBar(page, "[data-variant=v1]").click();
    await expect(inBar(page, "[data-variant=v1]"), css).toHaveAttribute("aria-pressed", "true");
    await page.mouse.move(0, 0);
  }

  // Moving the bar in the page takes it out of the top layer; connecting it again puts it back.
  await page.evaluate(() => {
    const bar = document.querySelector("iterbar-bar")!;
    document.documentElement.append(bar);
  });
  expect((await barSnapshot(page)).box).toEqual(clean.box);
  expect(await inBar(page, ".dock").evaluate((element) => element.matches(":popover-open"))).toBe(true);
});

test("the bar's styles do not leak into the page", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin, [comment("Leak check")]);
  await openFixture();
  await page.addStyleTag({ content: "button { padding: 1px 2px; } #page-text { color: rgb(1, 2, 3); }" });
  const before = await pageStyles(page);
  await mountWithContent(page, daemon.url, daemon.token);
  await inBar(page, "[data-variant=v2]").click();
  expect(await pageStyles(page)).toEqual(before);
});

test("follows prefers-color-scheme", async ({ page, openFixture }) => {
  await openFixture();
  await mountBar(page);
  const colors = () => inBar(page, ".toolbar").evaluate((element) => {
    const style = getComputedStyle(element);
    return { background: style.backgroundColor, color: style.color, scheme: style.colorScheme };
  });
  await page.emulateMedia({ colorScheme: "light" });
  // The 21n tidigit iris scheme: bgs1 and fgs1, light and dark.
  expect(await colors()).toEqual({ background: "rgb(252, 252, 252)", color: "rgb(51, 51, 51)", scheme: "light" });
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await colors()).toEqual({ background: "rgb(21, 24, 35)", color: "rgb(242, 242, 242)", scheme: "dark" });
});

test("loads nothing but the page and the daemon", async ({ page, openFixture, fixtureServer }) => {
  const daemon = await fakeDaemon(page, fixtureServer.origin, [comment("Network check")]);
  const requested: string[] = [];
  page.on("request", (request) => requested.push(request.url()));
  page.on("websocket", (socket) => requested.push(socket.url()));
  await openFixture();
  await mountWithContent(page, daemon.url, daemon.token);
  await page.emulateMedia({ colorScheme: "dark" });
  await inBar(page, "[data-variant=v2]").click();
  await inBar(page, "[data-role=inbox-toggle]").click();
  await inBar(page, ".thread summary").click();
  const allowed = [fixtureServer.origin, daemon.url, daemon.url.replace("http:", "ws:")];
  expect(requested.filter((url) => !allowed.some((origin) => url.startsWith(`${origin}/`)))).toEqual([]);
});

test("small muted text and links keep 4.5:1 contrast in both themes", async ({ page, openFixture }) => {
  await openFixture();
  await mountBar(page);
  await openPanel(page, "drafts");
  const ratio = (selector: string) => page.evaluate((target) => {
    const root = document.querySelector("iterbar-bar")!.shadowRoot!;
    const channel = (value: number) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (color: string) => {
      const [r, g, b] = color.match(/[\d.]+/gu)!.map(Number);
      return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
    };
    const fg = luminance(getComputedStyle(root.querySelector(target)!).color);
    const bg = luminance(getComputedStyle(root.querySelector(".panel")!).backgroundColor);
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  }, selector);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    expect(await ratio("[data-role=drafts-empty]"), `muted text, ${scheme}`).toBeGreaterThanOrEqual(4.5);
    expect(await ratio("[data-role=agent-help]"), `link, ${scheme}`).toBeGreaterThanOrEqual(4.5);
  }
  // The "Copied" label of a copy button, on the button's own background.
  await page.locator("iterbar-bar [data-role=agent-help]").click();
  await page.evaluate(() => {
    const button = document.querySelector("iterbar-bar")!.shadowRoot!.querySelector<HTMLElement>("[data-role=copy-prompt]")!;
    button.dataset.copied = "";
    button.textContent = "Copied";
  });
  const copied = (scheme: "light" | "dark") => page.evaluate(() => {
    const root = document.querySelector("iterbar-bar")!.shadowRoot!;
    const channel = (value: number) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (color: string) => {
      const [r, g, b] = color.match(/[\d.]+/gu)!.map(Number);
      return 0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
    };
    const style = getComputedStyle(root.querySelector("[data-role=copy-prompt]")!);
    const fg = luminance(style.color);
    const bg = luminance(style.backgroundColor);
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  }).then((value) => ({ scheme, value }));
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    const { value } = await copied(scheme);
    expect(value, `Copied, ${scheme}`).toBeGreaterThanOrEqual(4.5);
  }
});

test("pressed Comment keeps its colours and contrast on hover in each palette", async ({ page, openFixture }) => {
  await openFixture();
  await mountBar(page);
  const button = inBar(page, "[data-role=comment]");
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");

  const colours = () => button.evaluate((element) => {
    const style = getComputedStyle(element);
    const glyph = getComputedStyle(element.querySelector(".glyph path")!);
    const fill = glyph.fill.toLowerCase() === "currentcolor" ? glyph.color : glyph.fill;
    return { text: style.color, icon: fill, background: style.backgroundColor };
  });
  const palettes = [
    { name: "light", colorScheme: "light", theme: "auto" },
    { name: "system dark", colorScheme: "dark", theme: "auto" },
    { name: "explicit dark", colorScheme: "light", theme: "dark" },
  ] as const;
  for (const { name, colorScheme, theme } of palettes) {
    await page.emulateMedia({ colorScheme });
    if (theme === "dark") {
      await openPanel(page, "settings");
      await inBar(page, "[data-role=settings-theme] [data-value=dark]").click();
      await expect(inBar(page, ".dock")).toHaveAttribute("data-theme", "dark");
      await inBar(page, "[data-role=settings-toggle]").click();
    }
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await page.mouse.move(0, 0);
    const pressed = await colours();
    await button.hover();
    expect(await colours(), name).toEqual(pressed);

    const contrast = await button.evaluate((element, colours) => {
      // Include the hover brightness filter in the displayed contrast.
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d")!;
      context.filter = getComputedStyle(element).filter;
      const luminance = (colour: string) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = colour;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(context.getImageData(0, 0, 1, 1).data, (value) => {
          const c = value / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const background = luminance(colours.background);
      const ratio = (foreground: string) => {
        const value = luminance(foreground);
        return (Math.max(value, background) + 0.05) / (Math.min(value, background) + 0.05);
      };
      return { text: ratio(colours.text), icon: ratio(colours.icon) };
    }, pressed);
    expect(contrast.text, `text, ${name}`).toBeGreaterThanOrEqual(4.5);
    expect(contrast.icon, `icon, ${name}`).toBeGreaterThanOrEqual(3);
  }
});

test("text sticks to the 12/14px scale (10px counts) and every control has a 28px hit area", async ({ page, openFixture, fixtureServer }) => {
  await openFixture();
  await registerSlots(page, [PRICING]);
  const daemon = await fakeDaemon(page, fixtureServer.origin, [comment("Make the price bolder")]);
  await mountBar(page, { daemonUrl: daemon.url, token: daemon.token });
  const scan = () => page.evaluate(() => {
    const root = document.querySelector("iterbar-bar")!.shadowRoot!;
    const fonts: string[] = [];
    const small: string[] = [];
    for (const element of root.querySelectorAll<HTMLElement>("*")) {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || element.closest(".sr-only")) continue;
      const name = `${element.tagName.toLowerCase()}.${element.getAttribute("class") ?? ""}`;
      if ([...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim())) {
        const size = getComputedStyle(element).fontSize;
        const badge = element.matches(".count, .pin-count, .tab-count");
        if (badge ? size !== "10px" : size !== "12px" && size !== "14px") fonts.push(`${name} ${size}`);
      }
      if (element.matches("button:not(.link), select, summary, input")) {
        // A checkbox's hit area is the label around it.
        const target = element.matches("input[type=checkbox]") ? element.closest("label")?.getBoundingClientRect() ?? box : box;
        if (target.width < 28 || target.height < 28) small.push(`${name} ${Math.round(target.width)}x${Math.round(target.height)}`);
      }
    }
    return { fonts, small };
  });
  for (const panel of ["inbox", "drafts", "variants"] as const) {
    await openPanel(page, panel);
    if (panel === "inbox") await inBar(page, ".thread summary").click();
    expect(await scan(), panel).toEqual({ fonts: [], small: [] });
  }
  await inBar(page, "[data-role=help-toggle]").click();
  expect(await scan(), "help").toEqual({ fonts: [], small: [] });
  await openPanel(page, "settings");
  expect(await scan(), "settings").toEqual({ fonts: [], small: [] });

  // Clicking the edge of a thread's checkbox label, away from the box itself, selects the thread.
  await openPanel(page, "inbox");
  const gutter = (await inBar(page, ".thread .thread-gutter").boundingBox())!;
  await page.mouse.click(gutter.x + 2, gutter.y + gutter.height - 2);
  await expect(inBar(page, "[data-role=thread-select]")).toBeChecked();
});
