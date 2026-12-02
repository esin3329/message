import type { Ack, AuthRefreshResult } from "@repo/api/socket-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectSocket,
  disconnectSocket,
  onSessionReady,
  refreshSocketAuth,
} from "./socket";

const { io } = vi.hoisted(() => ({ io: vi.fn() }));
vi.mock("socket.io-client", () => ({ io }));
vi.mock("./sendQueue", () => ({
  bindSendTransport: vi.fn(),
  resolveQueuedFromLive: vi.fn(),
  sendTransportStateChanged: vi.fn(),
}));
vi.mock("./authSession", () => ({ authSession: { refresh: vi.fn() } }));

type RefreshAck = (error: Error | null, ack?: Ack<AuthRefreshResult>) => void;

function mockConnection() {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const event = (name: string, ...args: unknown[]): void => {
    listeners.get(name)?.(...args);
  };
  const requests: Array<{ token: string; ack: RefreshAck }> = [];
  const target = {
    connected: true,
    active: true,
    auth: { token: "" },
    on: vi.fn((name: string, handler: (...args: unknown[]) => void) => {
      listeners.set(name, handler);
    }),
    connect: vi.fn(() => target),
    disconnect: vi.fn(() => {
      target.connected = false;
      event("disconnect", "io client disconnect");
      return target;
    }),
    timeout: vi.fn(() => ({
      emit: (name: string, payload: { token: string }, ack: RefreshAck) => {
        if (name === "auth:refresh") requests.push({ ...payload, ack });
      },
    })),
  };
  io.mockImplementationOnce((_origin, options: { auth: { token: string } }) => {
    target.auth = options.auth;
    return target;
  });
  connectSocket("initial");
  return { target, requests, event };
}

const ok = { expiresAt: "2026-12-03T00:00:00.000Z" };
const pending = {
  error: { code: "SESSION_SETUP_PENDING", message: "pending" },
};
const rejected = { error: { code: "INVALID_SESSION", message: "invalid" } };

afterEach(() => {
  disconnectSocket();
  io.mockReset();
});

describe("B3 live socket authentication", () => {
  it("updates the handshake token immediately and serializes successive live updates", () => {
    const { requests, target } = mockConnection();
    refreshSocketAuth("second");
    refreshSocketAuth("latest");
    expect(target.auth.token).toBe("latest");
    expect(target.timeout).toHaveBeenCalledWith(10_000);
    expect(requests.map(({ token }) => token)).toEqual(["second"]);
    requests[0]!.ack(null, ok);
    expect(requests.map(({ token }) => token)).toEqual(["second", "latest"]);
    requests[1]!.ack(null, ok);
    expect(target.disconnect).not.toHaveBeenCalled();
    expect(target.connect).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "retries a pending ack once after readiness (ready arrived before ack: %s)",
    (readyFirst) => {
      const { requests, target, event } = mockConnection();
      refreshSocketAuth("second");
      if (readyFirst) event("session:ready", { rooms: [] });
      requests[0]!.ack(null, pending);
      if (!readyFirst) {
        expect(requests).toHaveLength(1);
        event("session:ready", { rooms: [] });
      }
      expect(requests.map(({ token }) => token)).toEqual(["second", "second"]);
      requests[1]!.ack(null, pending);
      expect(requests).toHaveLength(2);
      expect(target.disconnect).toHaveBeenCalledOnce();
      expect(target.connect).toHaveBeenCalledOnce();
    },
  );

  it.each(["error ack", "timeout"])(
    "uses the latest token after %s",
    (kind) => {
      const { requests, target } = mockConnection();
      refreshSocketAuth("second");
      refreshSocketAuth("latest");
      if (kind === "timeout") requests[0]!.ack(new Error("timed out"));
      else requests[0]!.ack(null, rejected);
      expect(target.auth.token).toBe("latest");
      expect(target.disconnect).toHaveBeenCalledOnce();
      expect(target.connect).toHaveBeenCalledOnce();
    },
  );

  it("keeps server-disconnect recovery and ignores a prior handshake's late ack", () => {
    const { requests, event, target } = mockConnection();
    refreshSocketAuth("second");
    target.connected = false;
    event("disconnect", "io server disconnect");
    expect(target.auth.token).toBe("second");
    expect(target.connect).toHaveBeenCalledOnce();
    target.connected = true;
    requests[0]!.ack(new Error("old ack"));
    expect(target.disconnect).not.toHaveBeenCalled();
  });

  it("uses a handshake for an offline socket with the rotated token", () => {
    const { target, requests } = mockConnection();
    target.connected = false;
    target.active = false;
    refreshSocketAuth("second");
    expect(target.auth.token).toBe("second");
    expect(target.connect).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
  });

  it("keeps the connection through 1,000 seeded ready/ack interleavings", () => {
    vi.useFakeTimers();
    let seed = 0x483a;
    try {
      for (let round = 0; round < 1_000; round += 1) {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        const { requests, target, event } = mockConnection();
        refreshSocketAuth("second");
        setTimeout(() => event("session:ready", { rooms: [] }), 1 + (seed % 2));
        setTimeout(() => requests[0]!.ack(null, pending), 2 - (seed % 2));
        vi.advanceTimersByTime(2);
        expect(requests).toHaveLength(2);
        requests[1]!.ack(null, ok);
        expect(target.connect).not.toHaveBeenCalled();
        expect(target.disconnect).not.toHaveBeenCalled();
        disconnectSocket();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

it("replays readiness to a late listener and clears it when the socket disconnects", () => {
  const { event, target } = mockConnection();
  const rooms = [{ roomId: "room-1", lastSeq: 10 }];
  event("session:ready", { rooms });
  const listener = vi.fn();
  const off = onSessionReady(listener);
  expect(listener).toHaveBeenLastCalledWith(rooms);
  target.connected = false;
  event("disconnect", "transport close");
  expect(listener).toHaveBeenLastCalledWith(null);
  target.connected = true;
  const later = vi.fn();
  const offLater = onSessionReady(later);
  expect(later).not.toHaveBeenCalled();
  off();
  offLater();
});
