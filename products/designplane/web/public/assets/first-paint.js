/* global document, matchMedia */
// Runs before the first paint, as a plain blocking script: the app's module would be too late, and the daemon's
// content security policy refuses inline scripts. src/theme/appearance.ts resolves the stored choice the same way;
// appearance.test.ts runs this file to check that the two agree.
(function paintFirst(root) {
  var choice;
  try {
    choice = localStorage.getItem("designplane:appearance");
  } catch {
    choice = null;
  }
  var dark = choice === "dark" || (choice !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
})(document.documentElement);
