import { describe, expect, it } from "vitest";
import { buildIdOf, updateStep } from "./update";

const page = (script: string, style: string) => `<!doctype html><html><head>
  <script src="/assets/first-paint.js"></script>
  <script type="module" crossorigin src="${script}"></script>
  <link rel="modulepreload" href="/assets/vendor-Zz9y8x7w.js">
  <link rel="stylesheet" crossorigin href="${style}">
</head><body><div id="app"></div></body></html>`;

describe("buildIdOf", () => {
  it("names a build by its hashed entry script and stylesheet", () => {
    expect(buildIdOf(page("/assets/index-Ab12Cd34.js", "/assets/index-Ef56Gh78.css"))).toBe("/assets/index-Ab12Cd34.js /assets/index-Ef56Gh78.css");
  });

  it("changes when either file changes, and ignores other tags", () => {
    const first = buildIdOf(page("/assets/index-Ab12Cd34.js", "/assets/index-Ef56Gh78.css"));
    expect(buildIdOf(page("/assets/index-Xy98Wv76.js", "/assets/index-Ef56Gh78.css"))).not.toBe(first);
    expect(buildIdOf(page("/assets/index-Ab12Cd34.js", "/assets/index-Qr54St32.css"))).not.toBe(first);
    expect(buildIdOf(page("/assets/index-Ab12Cd34.js", "/assets/index-Ef56Gh78.css").replace("vendor-Zz9y8x7w", "vendor-Mn11Op22"))).toBe(first);
  });

  it("has no id for the dev server's page or for no page", () => {
    expect(buildIdOf('<script type="module" src="/src/main.ts"></script>')).toBeNull();
    expect(buildIdOf("")).toBeNull();
  });
});

describe("updateStep", () => {
  const base = { loaded: "a", served: "b", typing: false, reloadedFor: null };

  it("does nothing for the same build or an unknown one", () => {
    expect(updateStep({ ...base, served: "a" })).toBe("none");
    expect(updateStep({ ...base, served: null })).toBe("none");
    expect(updateStep({ ...base, loaded: null })).toBe("none");
  });

  it("reloads for a newer build", () => {
    expect(updateStep(base)).toBe("reload");
    expect(updateStep({ ...base, reloadedFor: "older" })).toBe("reload");
  });

  it("offers the reload while the owner is typing, or when a reload for that build already happened", () => {
    expect(updateStep({ ...base, typing: true })).toBe("offer");
    expect(updateStep({ ...base, reloadedFor: "b" })).toBe("offer");
  });
});
