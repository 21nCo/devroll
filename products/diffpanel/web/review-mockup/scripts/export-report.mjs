// Export a review (a bundle or a standalone report) to one self-contained HTML file plus its source JSON, using the
// mockup's own renderer through Vite's SSR loader. Design artifact: run it from a separate checkout, not the one
// serving the live review.
//   node scripts/export-report.mjs <fixture.json> <out-dir> [scenario]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { svelte, vitePreprocess } from "@sveltejs/vite-plugin-svelte";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [fixture, outDir, scenario = "partial"] = process.argv.slice(2);
if (!fixture || !outDir) throw new Error("usage: export-report.mjs <fixture.json> <out-dir> [scenario]");
const request = JSON.parse(readFileSync(resolve(fixture), "utf8"));
const stem = request.reviewId;
const files = { html: `${stem}.html`, json: `${stem}.json` };

const server = await createServer({
  root,
  configFile: false,
  logLevel: "warn",
  appType: "custom",
  server: { middlewareMode: true, hmr: false },
  plugins: [svelte({ compilerOptions: { css: "injected" }, preprocess: vitePreprocess() })],
});
try {
  const { renderExport } = await server.ssrLoadModule("/src/export/render.ts");
  const exportedAt = new Date().toISOString();
  const { head, body, decisions } = renderExport(request, { scenario, exportedAt, files });

  // Fonts: the two weights the renderer uses, inlined so the file needs nothing else.
  const require = createRequire(join(root, "package.json"));
  const fontDir = dirname(require.resolve("@21n/fonts/styles.css"));
  const face = (file, weight) =>
    `@font-face{font-family:"Twenty One Native";font-style:normal;font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${readFileSync(join(fontDir, "fonts", file)).toString("base64")}) format("woff2")}`;
  const fonts = face("TwentyOneNative.woff2", 400) + face("TwentyOneNativeMedium.woff2", 500);
  const appCss = readFileSync(join(root, "src/app.css"), "utf8");

  // Sortable tables, table filters and anchor targets inside folded sections, without Diffpanel.
  const script = `(()=>{for(const t of document.querySelectorAll("[data-table]")){const body=t.tBodies[0];const rows=[...body.rows];for(const b of t.querySelectorAll("[data-sort-col]")){let dir=0;b.addEventListener("click",()=>{const i=+b.dataset.sortCol,num=b.dataset.sortKind==="number";dir=dir===1?-1:1;const s=[...body.rows].sort((x,y)=>{const a=x.cells[i]?.dataset.v??"",c=y.cells[i]?.dataset.v??"";return(num?(parseFloat(a)||0)-(parseFloat(c)||0):a.localeCompare(c))*dir});s.forEach(r=>body.appendChild(r));for(const o of t.querySelectorAll(".arr"))o.textContent="↕";b.querySelector(".arr").textContent=dir>0?"↑":"↓"})}const f=t.closest("section")?.querySelector("[data-filter]");if(f)f.addEventListener("input",()=>{const q=f.value.trim().toLowerCase();for(const r of rows)r.hidden=!!q&&!r.textContent.toLowerCase().includes(q)})}const reveal=()=>{const id=decodeURIComponent(location.hash.slice(1));const el=id&&document.getElementById(id);if(!el)return;for(let p=el;p;p=p.parentElement)if(p.tagName==="DETAILS")p.open=true;el.scrollIntoView({block:"start"});el.classList.remove("dp-hit");void el.offsetWidth;el.classList.add("dp-hit")};addEventListener("hashchange",reveal);reveal()})();`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<meta name="generator" content="Diffpanel report export (mockup renderer)" />
<title>${request.title.replace(/</g, "&lt;")}</title>
<style>${fonts}\n${appCss}\nhtml,body{height:auto;overflow:visible}</style>
${head}
</head>
<body>
${body}
<script>${script}</script>
</body>
</html>
`;
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, files.html), html);
  writeFileSync(join(outDir, files.json), JSON.stringify({ request, decisions, exportedAt }, null, 2) + "\n");
  console.log(`${basename(fixture)} -> ${join(outDir, files.html)} (${(html.length / 1024).toFixed(0)} KB), ${files.json}`);
} finally {
  await server.close();
}
