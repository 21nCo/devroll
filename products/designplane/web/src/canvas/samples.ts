/** The six-line frame shown in the "No frames yet" state, in the project's own framework. */
export interface FrameSample { path: string; source: string }

const SVELTE = [
  "<script lang=\"ts\">",
  "  import Hero from \"$lib/Hero.svelte\";",
  "</script>",
  "",
  "<!-- Real components, real styles: this is a page of your dev server. -->",
  "<Hero title=\"Design in the real code\" />",
].join("\n");

const REACT = [
  "import { Hero } from \"../../components/Hero\";",
  "",
  "// Real components, real styles: this is a page of your dev server.",
  "export default function HeroFrame() {",
  "  return <Hero title=\"Design in the real code\" />;",
  "}",
].join("\n");

export function frameSample(framesDirectory: string, frameworks: readonly ("svelte" | "react")[]): FrameSample {
  const react = frameworks.length > 0 && !frameworks.includes("svelte");
  const directory = framesDirectory.replace(/\/+$/, "");
  return react
    ? { path: `${directory}/landing/hero.frame.tsx`, source: REACT }
    : { path: `${directory}/landing/hero.frame.svelte`, source: SVELTE };
}
