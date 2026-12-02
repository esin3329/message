import { useEffect, useRef, type ReactElement } from "react";
import { Link } from "react-router";
import type { RoomListItem as RoomSummary } from "../types";

// A row of either list section. `mine` rows carry the caller's own rooms: unread badge and
// newest-message preview (C4); browse rows show public metadata only.
export function RoomListItem({
  room,
  mine,
}: {
  room: RoomSummary;
  mine: boolean;
}): ReactElement {
  return (
    <Link className="room-item" to={`/rooms/${room.id}`}>
      <span className="room-mark" aria-hidden="true">
        #
      </span>
      <span className="room-copy">
        <strong>{room.name}</strong>
        <small>
          {room.memberCount}명 참여 ·{" "}
          {new Date(room.createdAt).toLocaleDateString("ko-KR")}
        </small>
        {mine && room.lastMessage && (
          <small className="room-preview">
            {room.lastMessage.sender}: {room.lastMessage.text}
          </small>
        )}
      </span>
      {mine && room.unreadCount !== null && room.unreadCount > 0 && (
        <span className="unread-badge" aria-label={`안 읽은 메시지 ${room.unreadCount}건`}>
          {room.unreadCount > 99 ? "99+" : room.unreadCount}
        </span>
      )}
      <span aria-hidden="true">→</span>
    </Link>
  );
}

// C2: loads the next page when the sentinel scrolls into view. Falls back to nothing where
// IntersectionObserver is unavailable (tests); the "더 보기" button covers that case.
export function useLoadMoreSentinel(onIntersect: () => void): {
  ref: (node: HTMLDivElement | null) => void;
} {
  const observerRef = useRef<IntersectionObserver | null>(null);
  const setNode = (node: HTMLDivElement | null): void => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) onIntersect();
    });
    observer.observe(node);
    observerRef.current = observer;
  };
  useEffect(() => () => observerRef.current?.disconnect(), []);
  return { ref: setNode };
}
