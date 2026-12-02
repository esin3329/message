import { useState, type FormEvent, type ReactElement } from "react";
import { useComposerTextarea } from "../hooks/useComposerTextarea";
import { enqueueMessage, useSendQueue } from "../sendQueue";
import { MessageLengthHint } from "./MessageLengthHint";

export function ChatInput({
  roomId,
  userId,
  onSent,
}: {
  roomId: string;
  userId: string;
  onSent: () => void;
}): ReactElement {
  const [text, setText] = useState("");
  const queue = useSendQueue();
  const composer = useComposerTextarea(text);
  const waiting = queue.items.filter(
    (item) =>
      item.roomId === roomId &&
      item.userId === userId &&
      item.status !== "sent",
  );
  // Status wording for assistive technology, derived from the queue so it stays true when a
  // retry or a reconnect changes the outcome later.
  const failed = waiting.some((item) => item.status === "failed");
  const notice = waiting.find((item) => item.notice)?.notice;
  const status = failed
    ? "메시지 전송에 실패했습니다. 다시 보내거나 삭제해 주세요."
    : (notice ??
      (waiting.length === 0
        ? ""
        : queue.connected
          ? "메시지 전송 중"
          : "연결되면 자동으로 전송합니다"));
  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const cleanText = text.trim();
    if (!cleanText) return;
    // The message appears at once as "sending"; the queue delivers it, resends it after a
    // reconnect, and never loses the text while offline (B1).
    enqueueMessage({ roomId, userId, text: cleanText });
    setText("");
    onSent();
  }
  return (
    <form className="chat-composer" onSubmit={submit}>
      <span className="sr-only" role="status" aria-live="polite">
        {status}
      </span>
      {!queue.connected && waiting.length > 0 && (
        <p className="form-error" role="alert">
          연결이 끊겼습니다. 연결되면 보낼 메시지를 자동으로 전송합니다.
        </p>
      )}
      <label htmlFor="message-input">메시지 입력</label>
      <textarea
        {...composer}
        id="message-input"
        value={text}
        onChange={(event) => setText(event.target.value)}
        placeholder="메시지를 입력하세요…"
        rows={1}
      />
      <MessageLengthHint length={text.length} />
      <button
        type="submit"
        className="send-button"
        disabled={!text.trim()}
        aria-label="메시지 보내기"
      >
        <span aria-hidden="true">↗</span>
      </button>
    </form>
  );
}
