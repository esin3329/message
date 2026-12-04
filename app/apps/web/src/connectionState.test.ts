import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getConnectionState,
  setSocketPhase,
  subscribeConnectionState,
} from "./connectionState";

function setOnline(value: boolean): void {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);
  window.dispatchEvent(new Event(value ? "online" : "offline"));
}

describe("connection state store (F2)", () => {
  afterEach(() => {
    setOnline(true);
    setSocketPhase("none");
    vi.restoreAllMocks();
  });

  it("follows the socket: connecting, connected, reconnecting", () => {
    setSocketPhase("connecting");
    expect(getConnectionState()).toBe("connecting");
    setSocketPhase("connected");
    expect(getConnectionState()).toBe("connected");
    setSocketPhase("reconnecting");
    expect(getConnectionState()).toBe("reconnecting");
  });

  it("calls subscribers only when the derived state changes", () => {
    const listener = vi.fn();
    const off = subscribeConnectionState(listener);
    setSocketPhase("connecting");
    setSocketPhase("connecting");
    setSocketPhase("connected");
    // "none" and "connecting" both read as connecting, so only the connect notifies.
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    setSocketPhase("reconnecting");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("reports offline for a lost connection while the browser has no network", () => {
    setSocketPhase("connected");
    setSocketPhase("reconnecting");
    setOnline(false);
    expect(getConnectionState()).toBe("offline");
    setOnline(true);
    expect(getConnectionState()).toBe("reconnecting");
  });

  it("lets a connected socket win over navigator.onLine", () => {
    setOnline(false);
    setSocketPhase("connected");
    expect(getConnectionState()).toBe("connected");
  });

  it("never reports connected without a connected socket", () => {
    setOnline(true);
    setSocketPhase("none");
    expect(getConnectionState()).not.toBe("connected");
  });
});
