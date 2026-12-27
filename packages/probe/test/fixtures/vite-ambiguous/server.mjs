import { serveHtml } from '../serve-html.mjs';

const args = process.argv.slice(2);
const getFlag = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

const port = Number(getFlag('--port') ?? '4184');

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Ambiguous Fixture</title>
    <style>
      body {
        font-family: sans-serif;
        margin: 24px;
      }

      main {
        display: grid;
        gap: 24px;
        max-width: 720px;
      }

      section {
        display: grid;
        gap: 12px;
        padding: 16px;
        border: 1px solid #bbb;
      }

      button {
        font: inherit;
        width: fit-content;
      }
    </style>
  </head>
  <body>
    <main>
      <h1>Ambiguous Fixture</h1>
      <section>
        <h2>Hero</h2>
        <button id="hero-primary-save" type="button" aria-label="Primary CTA">Save</button>
      </section>
      <section>
        <h2>Footer</h2>
        <button id="footer-primary-save" type="button" aria-label="Primary CTA">Save</button>
      </section>
    </main>
  </body>
</html>`;

serveHtml(port, html);
