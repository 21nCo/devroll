// The one Node.js API the theme tests use; the web package does not load Node.js types.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
}
