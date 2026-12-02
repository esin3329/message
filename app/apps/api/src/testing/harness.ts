import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import {
  io as createSocketClient,
  type Socket as ClientSocket,
} from "socket.io-client";
import app from "../app.js";
import { prisma } from "../lib/db.js";
import { messageSendLimiter } from "../lib/rateLimit.js";
import { setRealtimeServer } from "../lib/realtime.js";
import type {
  Ack,
  ChatMessage,
  ClientToServerEvents,
  ServerToClientEvents,
  SessionReady,
  SyncHeads,
} from "../ws/events.js";
import {
  attachSocketServer,
  type RealtimeServer,
  type SocketServerOptions,
} from "../ws/socket.js";

// Shared by the B1 integration and race tests: real Hono app, real Socket.IO server, real
// sockets, and the temporary SQLite database prepared by vitest.global-setup.ts.

export type TestSocket = ClientSocket<
  ServerToClientEvents,
  ClientToServerEvents
>;
export type TestUser = {
  accessToken: string;
  user: { id: string; username: string };
};
export type TestRealtime = {
  url: string;
  io: RealtimeServer;
  close: () => Promise<void>;
};

const password = "Integration-test-2026!";
export const runPrefix = `b1-${randomUUID().slice(0, 8)}`;
let counter = 0;

function post(path: string, body: unknown, accessToken?: string) {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
  return app.request(path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

// The send limiter (D1: burst 10 per user) has its own tests; B1 tests send far more messages
// than a real user could and must not depend on how fast they run.
export function allowAllSends(): void {
  vi.spyOn(messageSendLimiter, "consume").mockReturnValue({ allowed: true });
}

export async function registerUser(label: string): Promise<TestUser> {
  counter += 1;
  const username = `${runPrefix}-${label}-${counter}`;
  const registered = await post("/api/auth/register", { username, password });
  if (registered.status !== 201)
    throw new Error(`register failed: ${registered.status}`);
  const login = await post("/api/auth/login", { username, password });
  if (login.status !== 200) throw new Error(`login failed: ${login.status}`);
  return (await login.json()) as TestUser;
}

export async function createRoom(owner: TestUser): Promise<string> {
  const response = await post(
    "/api/rooms",
    { name: "b1 room" },
    owner.accessToken,
  );
  if (response.status !== 201) throw new Error("room create failed");
  return ((await response.json()) as { id: string }).id;
}

export async function joinRoom(
  member: TestUser,
  roomId: string,
): Promise<void> {
  const response = await app.request(`/api/rooms/${roomId}/members/me`, {
    method: "POST",
    headers: { Authorization: `Bearer ${member.accessToken}` },
  });
  if (response.status !== 201) throw new Error("join failed");
}

export async function getMessages(
  user: TestUser,
  roomId: string,
  query = "",
): Promise<Response> {
  return app.request(`/api/rooms/${roomId}/messages${query}`, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
}

export async function startRealtime(
  options?: SocketServerOptions,
): Promise<TestRealtime> {
  const httpServer: HttpServer = createServer();
  const io = attachSocketServer(httpServer, options);
  setRealtimeServer(io);
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, resolve);
  });
  const address = httpServer.address();
  if (!address || typeof address === "string")
    throw new Error("test server did not bind a TCP port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    io,
    close: async () => {
      setRealtimeServer(undefined);
      await new Promise<void>((resolve) => io.close(() => resolve()));
    },
  };
}

export function emitAck<T>(
  run: (ack: (result: Ack<T>) => void) => void,
): Promise<Ack<T>> {
  return new Promise((resolve) => run(resolve));
}

export function sendMessage(
  socket: TestSocket,
  payload: { roomId: string; text: string; clientId?: string },
): Promise<Ack<ChatMessage>> {
  return emitAck((ack) => socket.emit("message:send", payload, ack));
}

export function requestHeads(socket: TestSocket): Promise<Ack<SyncHeads>> {
  return emitAck((ack) => socket.emit("sync:heads", ack));
}

// Connects and waits until the server finished joining rooms (the first sync:heads that is not
// answered with SESSION_SETUP_PENDING), so no broadcast sent afterwards can be missed.
export async function connectReady(
  url: string,
  user: TestUser,
): Promise<TestSocket> {
  const socket: TestSocket = createSocketClient(url, {
    auth: { token: user.accessToken },
    reconnection: false,
    transports: ["websocket"],
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const heads = await requestHeads(socket);
    if (!("error" in heads)) return socket;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("socket never became ready");
}

// Subscribe before connecting so readiness and immediately following broadcasts cannot race
// the test receiver's listener registration.
export function connectOnSessionReady(
  url: string,
  user: TestUser,
  subscribe?: (socket: TestSocket) => void,
): Promise<{ socket: TestSocket; ready: SessionReady }> {
  const socket: TestSocket = createSocketClient(url, {
    auth: { token: user.accessToken },
    autoConnect: false,
    reconnection: false,
    transports: ["websocket"],
  });
  subscribe?.(socket);
  return new Promise((resolve, reject) => {
    const rejectConnection = (error: Error): void => {
      socket.disconnect();
      reject(error);
    };
    socket.once("connect_error", rejectConnection);
    socket.once("session:ready", (ready) => {
      socket.off("connect_error", rejectConnection);
      resolve({ socket, ready });
    });
    socket.connect();
  });
}

// Collects message:new events so tests can assert what a receiver was (not) sent.
export function collectLive(socket: TestSocket): ChatMessage[] {
  const received: ChatMessage[] = [];
  socket.on("message:new", (message) => received.push(message));
  return received;
}

export async function waitFor(
  condition: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function expectMessage(result: Ack<ChatMessage>): ChatMessage {
  if ("error" in result)
    throw new Error(`unexpected ack error: ${result.error.code}`);
  return result;
}

export async function cleanupTestData(): Promise<void> {
  const users = await prisma.user.findMany({
    where: { username: { startsWith: runPrefix } },
    select: { id: true },
  });
  const ids = users.map((user) => user.id);
  const memberships = await prisma.roomMember.findMany({
    where: { userId: { in: ids } },
    select: { roomId: true },
  });
  await prisma.messageSendKey.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.room.deleteMany({
    where: { id: { in: memberships.map((member) => member.roomId) } },
  });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
}
