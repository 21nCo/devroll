import { afterEach, describe, expect, it, vi } from "vitest";
import { guardTip } from "./tip";

const settled = () => new Promise<void>((done) => { setTimeout(done, 0); });

function build() {
  const root = document.createElement("span");
  const button = document.createElement("button");
  root.append(button);
  document.body.append(root);
  const heard = vi.fn();
  button.addEventListener("blur", heard);
  return { root, button, heard };
}

afterEach(() => { document.body.replaceChildren(); });

describe("guardTip", () => {
  it("passes a blur on once, just after it", async () => {
    const { root, button, heard } = build();
    guardTip(root);
    button.dispatchEvent(new FocusEvent("blur"));
    expect(heard).not.toHaveBeenCalled();
    await settled();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("drops the blur of a button that the update removed", async () => {
    const { root, button, heard } = build();
    guardTip(root);
    button.dispatchEvent(new FocusEvent("blur"));
    root.remove();
    await settled();
    expect(heard).not.toHaveBeenCalled();
  });

  it("leaves blur alone after it stopped", () => {
    const { root, button, heard } = build();
    guardTip(root)();
    button.dispatchEvent(new FocusEvent("blur"));
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("lets a focus through that the keyboard brought, and no other", () => {
    const { root, button } = build();
    const focused = vi.fn();
    button.addEventListener("focus", focused);
    const matches = vi.spyOn(button, "matches").mockReturnValue(false);
    guardTip(root);
    button.dispatchEvent(new FocusEvent("focus"));
    expect(focused).not.toHaveBeenCalled();
    matches.mockImplementation((selector) => selector === ":focus-visible");
    button.dispatchEvent(new FocusEvent("focus"));
    expect(focused).toHaveBeenCalledTimes(1);
  });
});
