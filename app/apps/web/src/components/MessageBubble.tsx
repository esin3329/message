import type { ReactElement } from "react";
import type { ChatMessage } from "../types";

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
}: {
  message: ChatMessage;
  own: boolean;
  delivery?: MessageDelivery;
}): ReactElement {
  return (
    <article
      className={`message ${own ? "message-own" : ""} ${
        delivery ? `message-${delivery.status}` : ""
      }`}
    >
      {!own && (
        <span className="message-avatar" aria-hidden="true">
          {message.sender.username.slice(0, 1).toUpperCase()}
        </span>
      )}
      <div className="message-body">
        {!own && (
          <span className="message-author">{message.sender.username}</span>
        )}
        <p>{message.text}</p>
        <time dateTime={message.createdAt}>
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
            <span role="alert">{delivery.note ?? "전송하지 못했습니다."}</span>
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
  );
}
