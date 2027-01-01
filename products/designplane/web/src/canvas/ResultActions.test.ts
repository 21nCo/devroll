import { fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { expect, it, vi } from "vitest";
import type { Workspace } from "../state/workspace.svelte";
import { thread } from "./fixtures";
import ResultActions from "./ResultActions.svelte";

it("closes the result that was kept, also when the next one is shown before the answer", async () => {
  let kept: () => void = () => undefined;
  const ws = { client: { setStatus: vi.fn(() => new Promise<void>((resolve) => { kept = resolve; })) } } as unknown as Workspace;
  const close = vi.fn();
  const shown = render(ResultActions, { ws, thread: thread("thread-a", { lastTurnId: "turn-a" }), close });
  await fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
  await shown.rerender({ ws, thread: thread("thread-b", { lastTurnId: "turn-b" }), close });
  kept();
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(close).toHaveBeenCalledExactlyOnceWith("turn-a");
});
