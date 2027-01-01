// Designplane reads this file. Every field is optional.
export default {
  // Where frames live: <framesDirectory>/<screen>/<name>.frame.svelte
  framesDirectory: "src/design",
  // Imported before every frame, so frames get the app's styles and tokens.
  setup: ["src/app.css"],
};
