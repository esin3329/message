import { expect, type Page, type WebSocketRoute } from "@playwright/test";

// Socket.IO frames over the WebSocket transport: "42..." is an event, "43<id>..." an ack.
const isSend = (frame: string): boolean => frame.includes('"message:send"');
const isReply = (frame: string): boolean =>
  /^43\d*\[/.test(frame) || frame.startsWith('42["message:new"');

export type SocketControl = {
  /** WebSocket connections that are open right now. */
  live: () => number;
  /** Connections the page has opened since tracking started (a reconnect adds one). */
  opened: () => number;
  /** Successful auth:refresh acknowledgements on the WebSocket transport. */
  refreshAcks: () => number;
  /** Closes the page's current WebSocket the way a dropped network would. */
  drop: () => Promise<void>;
  /** While on, `message:send` events never reach the server. */
  holdSends: (on: boolean) => void;
  /**
   * While on, the server's acks and `message:new` events never reach the page, so a message is
   * stored by the server but the sender cannot learn it.
   */
  holdReplies: (on: boolean) => void;
};

const controls = new WeakMap<Page, SocketControl>();

/**
 * Observes (and can disturb) the page's Socket.IO WebSocket. Must run before the first
 * navigation. Everything is forwarded untouched unless a test asks otherwise. Scenarios also use
 * it to know that a socket is really open, independent of the room screen's connection banner (F2).
 */
export async function trackRealtime(page: Page): Promise<SocketControl> {
  const open = new Set<WebSocketRoute>();
  let opened = 0;
  let refreshAcks = 0;
  let current: WebSocketRoute | undefined;
  let sendsHeld = false;
  let repliesHeld = false;
  await page.routeWebSocket(/\/socket\.io\//, (route) => {
    opened += 1;
    open.add(route);
    current = route;
    route.onClose(() => open.delete(route));
    const server = route.connectToServer();
    const refreshIds = new Set<string>();
    route.onMessage((message) => {
      if (sendsHeld && typeof message === "string" && isSend(message)) return;
      if (typeof message === "string") {
        const id = /^42(\d+)\["auth:refresh"/.exec(message)?.[1];
        if (id) refreshIds.add(id);
      }
      server.send(message);
    });
    server.onMessage((message) => {
      if (repliesHeld && typeof message === "string" && isReply(message))
        return;
      if (typeof message === "string") {
        const ack = /^43(\d+)\[\{"expiresAt":/.exec(message);
        if (ack?.[1] && refreshIds.delete(ack[1])) refreshAcks += 1;
      }
      route.send(message);
    });
  });
  const control: SocketControl = {
    live: () => open.size,
    opened: () => opened,
    refreshAcks: () => refreshAcks,
    drop: async () => {
      if (!current) throw new Error("no WebSocket to drop");
      const route = current;
      await route.close();
      open.delete(route);
    },
    holdSends: (on) => {
      sendsHeld = on;
    },
    holdReplies: (on) => {
      repliesHeld = on;
    },
  };
  controls.set(page, control);
  return control;
}

export function socketOf(page: Page): SocketControl {
  const control = controls.get(page);
  if (!control)
    throw new Error("trackRealtime(page) must run before the first navigation");
  return control;
}

/**
 * Waits until the page holds an open WebSocket. A message sent (or expected) before the
 * handshake would be lost or rejected. After a reload the old connection is gone, so this
 * waits for the new one.
 */
export async function waitForRealtime(page: Page): Promise<void> {
  await expect
    .poll(() => socketOf(page).live(), {
      message: "Socket.IO WebSocket never opened",
    })
    .toBeGreaterThan(0);
}

export async function waitForRealtimeLoss(page: Page): Promise<void> {
  await expect
    .poll(() => socketOf(page).live(), { message: "WebSocket stayed open" })
    .toBe(0);
}
