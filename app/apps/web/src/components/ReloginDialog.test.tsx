import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReloginDialog } from "./ReloginDialog";

// jsdom has no modal dialog; model the two behaviours that matter here: showModal() opens it,
// and close() closes it and fires `close` (browsers also do this without a `cancel` event when
// Esc is pressed repeatedly without user activation).
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(
    this: HTMLDialogElement,
  ) {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
});

describe("ReloginDialog", () => {
  it("stays open when the browser closes it without a cancel event", () => {
    render(
      <ReloginDialog username="alice" onLogin={vi.fn()} onLogout={vi.fn()} />,
    );
    const dialog = document.querySelector("dialog")!;
    expect(dialog.open).toBe(true);

    act(() => dialog.close());
    expect(dialog.open).toBe(true);
    expect(screen.getByText(/연결이 오래 끊겨/)).toBeTruthy();
  });

  it("does not let Escape dismiss it", () => {
    render(
      <ReloginDialog username="alice" onLogin={vi.fn()} onLogout={vi.fn()} />,
    );
    const dialog = document.querySelector("dialog")!;
    const cancel = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
  });

  it("offers the saved credentials to the password manager (F8)", () => {
    render(
      <ReloginDialog username="alice" onLogin={vi.fn()} onLogout={vi.fn()} />,
    );
    const username = document.getElementById("relogin-username");
    const password = document.getElementById("relogin-password");
    expect(username).toHaveProperty("autocomplete", "username");
    expect(password).toHaveProperty("autocomplete", "current-password");
  });
});
