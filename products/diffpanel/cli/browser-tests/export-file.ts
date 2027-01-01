import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { expect, type Page } from "@playwright/test";

/** Opens the export offline and records requests, including from links that open another tab. */
export async function openExportFile(page: Page, file: string, html: string): Promise<string[]> {
  await writeFile(file, html);
  const context = page.context();
  const requests: string[] = [];
  context.on("request", (request) => {
    if (!/^(file|data):/.test(request.url())) requests.push(request.url());
  });
  await context.route(/^(https?|wss?):/, (route) => route.abort());
  expect((await page.goto(pathToFileURL(file).href))?.ok()).toBe(true);
  return requests;
}
