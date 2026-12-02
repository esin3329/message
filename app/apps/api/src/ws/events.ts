export type ChatMessage = {
  id: string;
  roomId: string;
  senderId: string;
  // B1: per-room, gap-free order. Receivers use it to detect missed messages.
  seq: number;
  text: string;
  createdAt: string;
  sender: { id: string; username: string };
  // B1: echo of the sender's idempotency key on ack and message:new, so the sender's optimistic
  // entry can be merged with the stored row. Absent for sends without a clientId and for rows
  // read through the history API.
  clientId?: string;
};

export type RoomHead = { roomId: string; lastSeq: number };
export type SyncHeads = { rooms: RoomHead[] };
// B2/E1: sent once per connection in the same synchronous step that leaves the `pending` room,
// i.e. after every conversation room was joined and the final session check passed. `lastSeq` is
// the room head the client syncs against.
export type SessionReady = { rooms: RoomHead[] };
// B3: answered after the new token was verified against the stored session; `expiresAt` is the
// ISO expiry of the new access token. Any failure is an error ack followed by a disconnect.
export type AuthRefreshResult = { expiresAt: string };
// C3: room lifecycle notifications sent to `conversation:<roomId>`.
export type RoomUpdated = { roomId: string; name: string };
export type RoomDeleted = { roomId: string };
export type MemberChanged = {
  roomId: string;
  userId: string;
  memberCount: number;
};

export type Ack<T> =
  T | { error: { code: string; message: string; retryAfterMs?: number } };
export type ClientToServerEvents = {
  "message:send": (
    payload: { roomId: string; text: string; clientId?: string },
    ack: (result: Ack<ChatMessage>) => void,
  ) => void;
  "sync:heads": (ack: (result: Ack<SyncHeads>) => void) => void;
};
export type ServerToClientEvents = {
  "message:new": (message: ChatMessage) => void;
};
export type InterServerEvents = Record<string, never>;
export type SocketData = {
  userId: string;
  sessionId: string;
  familyId: string;
  expiresAt: number;
  // True only after the async post-connection session re-validation passed and rooms were joined.
  // Until then the socket receives no broadcasts and send attempts are queued or rejected.
  validated: boolean;
};
