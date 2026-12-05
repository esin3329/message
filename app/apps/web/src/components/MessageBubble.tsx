import type { ReactElement } from "react";
import type { ChatMessage } from "../types";
import {
  formatDayLabel,
  formatFullTime,
  type MessageLayout,
} from "../messageLayout";

// Delivery state of the sender's own optimistic entry (B1); absent for stored messages.
export type MessageDelivery = {
  status: "sending" | "failed";
  note?: string;
  onRetry: () => void;
  onDelete: () => void;
};

export function MessageBubble({
  message,
  own,
  delivery,
  layout,
}: {
  message: ChatMessage;
  own: boolean;
  delivery?: MessageDelivery;
  // F4: set by the room screen from the neighbouring rows; a bubble shown alone has none.
  layout?: MessageLayout | null;
}): ReactElement {
  const headerLabel = layout?.dayHeader
    ? formatDayLabel(message.createdAt)
    : null;
  const footerLabel = layout?.dayBreakAfter
    ? formatDayLabel(layout.dayBreakAfter)
    : null;
  const continued = layout?.continued === true;
  return (
    <>
      {headerLabel && (
        <p className="date-divider">
          <time dateTime={message.createdAt}>{headerLabel}</time>
        </p>
      )}
      <article
        className={`message ${own ? "message-own" : ""} ${
          continued ? "message-continued" : ""
        } ${delivery ? `message-${delivery.status}` : ""}`}
      >
        {!own &&
          (continued ? (
            // Keeps the bubbles of one sender aligned with the one that shows the avatar.
            <span className="message-avatar-spacer" aria-hidden="true" />
          ) : (
            <span className="message-avatar" aria-hidden="true">
              {message.sender.username.slice(0, 1).toUpperCase()}
            </span>
          ))}
        <div className="message-body">
          {!own && !continued && (
            <span className="message-author">{message.sender.username}</span>
          )}
          {/* A continued bubble draws no name, but each article must still say who wrote it: the
              row above can be virtualised away, and screen-reader users move article by article. */}
          {!own && continued && (
            <span className="sr-only">{message.sender.username}</span>
          )}
          <p>{message.text}</p>
          <time
            dateTime={message.createdAt}
            title={formatFullTime(message.createdAt)}
          >
            {new Date(message.createdAt).toLocaleTimeString("ko-KR", {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </time>
          {delivery?.status === "sending" && (
            <span className="message-delivery">
              {delivery.note ?? "전송 중…"}
            </span>
          )}
          {delivery?.status === "failed" && (
            <div className="message-delivery message-delivery-failed">
              <span role="alert">
                {delivery.note ?? "전송하지 못했습니다."}
              </span>
              <span className="message-delivery-actions">
                <button type="button" onClick={delivery.onRetry}>
                  다시 보내기
                </button>
                <button type="button" onClick={delivery.onDelete}>
                  삭제
                </button>
              </span>
            </div>
          )}
        </div>
      </article>
      {footerLabel && layout?.dayBreakAfter && (
        <p className="date-divider">
          <time dateTime={layout.dayBreakAfter}>{footerLabel}</time>
        </p>
      )}
    </>
  );
}
