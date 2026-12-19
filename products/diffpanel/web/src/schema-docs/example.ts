// The worked example on the schema docs page: the standalone Vite week report. The build copies the file into
// /assets, where `diffpanel serve` serves it, so the page links to the same JSON it shows.
import example from "../../../examples/reports/vite-week.json";
import exampleUrl from "../../../examples/reports/vite-week.json?url";

export const EXAMPLE: { request: unknown; url: string; name: string } = {
  request: example,
  url: exampleUrl,
  name: "vite-week.json",
};
