/* global document, matchMedia */
// Sets the colour scheme on the root before the page first paints. index.html loads it as a plain blocking script,
// because the app's own module runs too late and the daemon's content security policy refuses inline scripts.
// src/theme/appearance.ts writes the stored value and resolves it the same way; appearance.test.ts checks they agree.
(() => {
  let saved = null;
  try {
    saved = localStorage.getItem("diffpanel:appearance");
  } catch { /* Storage is blocked: follow the system. */ }
  const system = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  document.documentElement.dataset.theme = saved === "light" || saved === "dark" ? saved : system;
})();
