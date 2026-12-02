import type { InferResponseType } from "hono/client";
import type { api } from "./api";
import type { ChatMessage } from "@repo/api/socket-types";

export type User = InferResponseType<typeof api.api.auth.me.$get, 200>["user"];
// GET /api/rooms answers keyset pages: { rooms, nextCursor } (C2).
export type RoomsResponse = InferResponseType<typeof api.api.rooms.$get, 200>;
export type RoomPage = RoomsResponse;
export type RoomListItem = RoomsResponse["rooms"][number];
// C1: one room for the room screen.
export type RoomDetail = InferResponseType<
  (typeof api.api.rooms)[":id"]["$get"],
  200
>;
// GET /rooms/:id/messages answers either shape: newest-first cursor pages (no seq query) or an
// ascending seq window (afterSeq/beforeSeq/limit).
type MessagesResponse = InferResponseType<
  (typeof api.api.rooms)[":id"]["messages"]["$get"],
  200
>;
export type MessagePage = Extract<MessagesResponse, { nextCursor: unknown }>;
export type MessageSlice = Extract<MessagesResponse, { hasMore: boolean }>;
export type { ChatMessage };
