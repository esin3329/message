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
// C3: room lifecycle notifications. F3: `room:created`/`room:updated`/`room:deleted` carry public
// metadata only and reach every validated socket so every room list can follow along.
export type RoomCreated = {
  roomId: string;
  name: string;
  createdAt: string;
  createdById: string;
};
export type RoomUpdated = { roomId: string; name: string };
export type RoomDeleted = { roomId: string };
export type MemberChanged = {
  roomId: string;
  // Present for the room's members only; everyone else gets the count without who changed (F3).
  userId?: string;
  memberCount: number;
};
// F3: a message was stored. Members get `lastMessage` (text capped at 80 characters, with its
// sender); everyone else gets `lastMessage: null` and no sender at all, so neither the text nor
// who wrote it leaves the room's membership.
export type RoomActivity = {
  roomId: string;
  lastMessageAt: string;
  lastMessage: {
    text: string;
    sender: { id: string; username: string };
    createdAt: string;
  } | null;
};

export type Ack<T> =
  T | { error: { code: string; message: string; retryAfterMs?: number } };
export type ClientToServerEvents = {
  "message:send": (
    payload: { roomId: string; text: string; clientId?: string },
    ack: (result: Ack<ChatMessage>) => void,
  ) => void;
  "sync:heads": (ack: (result: Ack<SyncHeads>) => void) => void;
  // B3: re-authenticate a live connection with a fresh access token instead of reconnecting.
  "auth:refresh": (
    payload: { token: string },
    ack: (result: Ack<AuthRefreshResult>) => void,
  ) => void;
};
export type ServerToClientEvents = {
  "message:new": (message: ChatMessage) => void;
  // B2/E1: sent when setup finished, in the same synchronous step that left the `pending`
  // room. The client starts syncing against these heads only after it arrives.
  "session:ready": (ready: SessionReady) => void;
  // C3/F3: room lifecycle and list notifications.
  "room:created": (created: RoomCreated) => void;
  "room:activity": (activity: RoomActivity) => void;
  "room:updated": (update: RoomUpdated) => void;
  "room:deleted": (update: RoomDeleted) => void;
  "member:joined": (change: MemberChanged) => void;
  "member:left": (change: MemberChanged) => void;
};
export type InterServerEvents = Record<string, never>;
export type SocketData = {
  userId: string;
  sessionId: string;
  familyId: string;
  expiresAt: number;
  // Expiry bucket the socket currently sits in (E1): `exp:<ceil(expiresAt / 10s)>`.
  expBucket?: number;
  // True only after the async post-connection session re-validation passed and rooms were joined.
  // Until then the socket receives no broadcasts and send attempts are queued or rejected.
  validated: boolean;
};
