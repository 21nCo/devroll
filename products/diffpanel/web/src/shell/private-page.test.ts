import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import type { ReviewClient } from "../lib/api";
import { connection } from "./connection.svelte";
import HowToOpen from "./HowToOpen.svelte";
import Shell from "./Shell.svelte";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  connection.lost = false;
  history.replaceState(null, "", "/");
});

it("asks to open the page of the clicked link, and names the command when that is refused", async () => {
  history.replaceState(null, "", "/r/rollout");
  let status = 204;
  const send = vi.fn(async () => new Response(null, { status }));
  vi.stubGlobal("fetch", send);
  render(HowToOpen);
  await screen.findByRole("heading", { name: "Open this review" });
  expect(screen.getByText("Only you can open Diffpanel, from your own account on this computer. After each start, links show this page until you open Diffpanel in this browser.")).toBeTruthy();
  const button = screen.getByRole("button", { name: "Open this review" });
  await fireEvent.click(button);
  expect(send).toHaveBeenCalledWith("/open-here", { method: "POST", headers: { "content-type": "application/json" }, body: '{"path":"/r/rollout"}' });
  expect(screen.queryByRole("status")).toBeNull();
  status = 429;
  await fireEvent.click(button);
  expect((await screen.findByRole("status")).textContent).toBe("Run npx diffpanel open in a terminal.");
  expect(screen.queryByRole("button")).toBeNull();
});

it("names the list at an address that is not a review's", async () => {
  render(HowToOpen);
  expect(await screen.findByRole("button", { name: "Open Diffpanel" })).toBeTruthy();
});

it("says above the page that the daemon is gone, with the lasting link of what is shown", async () => {
  history.replaceState(null, "", "/schema");
  const client: ReviewClient = { listReviews: async () => { throw new Error("gone"); }, getReview: async () => null, watch: () => () => undefined };
  render(Shell, { client });
  await screen.findByText(/Could not load the review list/);
  connection.links = "http://127.0.0.1:7000";
  connection.lost = true;
  await tick();
  const line = screen.getByRole("alert");
  expect(line.textContent).toContain("Diffpanel has stopped or started again. This page no longer updates, and new decisions are not saved.");
  expect(screen.getByRole("link", { name: "Open again" }).getAttribute("href")).toBe("http://127.0.0.1:7000/schema");
  expect(screen.queryByText(/Could not load the review list/)).toBeNull();
});
