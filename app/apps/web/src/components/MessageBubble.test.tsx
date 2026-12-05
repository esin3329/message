import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MessageBubble } from "./MessageBubble";
import type { ChatMessage } from "../types";

afterEach(cleanup);

const createdAt = new Date(2026, 10, 25, 15, 4, 5).toISOString();
const message: ChatMessage = {
  id: "m1",
  roomId: "room-1",
  senderId: "user-2",
  seq: 1,
  text: "안녕하세요",
  createdAt,
  sender: { id: "user-2", username: "bob" },
};

describe("MessageBubble (F4)", () => {
  it("shows avatar and name and no date divider when drawn alone", () => {
    render(<MessageBubble message={message} own={false} />);
    expect(screen.getByText("bob")).toBeTruthy();
    expect(document.querySelector(".message-avatar")).not.toBeNull();
    expect(document.querySelector(".date-divider")).toBeNull();
  });

  it("draws the message's own date above it when it opens the history", () => {
    render(
      <MessageBubble
        message={message}
        own={false}
        layout={{ dayHeader: true, dayBreakAfter: null, continued: false }}
      />,
    );
    const divider = document.querySelector(".date-divider time")!;
    expect(divider.textContent).toBe("2026년 11월 25일 (수)");
    expect(divider.getAttribute("datetime")).toBe(createdAt);
    expect(
      divider.compareDocumentPosition(screen.getByRole("article")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("draws the next day's date below it when the day changes after this message", () => {
    const nextDay = new Date(2026, 10, 26, 0, 1).toISOString();
    render(
      <MessageBubble
        message={message}
        own={false}
        layout={{ dayHeader: false, dayBreakAfter: nextDay, continued: false }}
      />,
    );
    const divider = document.querySelector(".date-divider time")!;
    expect(divider.textContent).toBe("2026년 11월 26일 (목)");
    expect(divider.getAttribute("datetime")).toBe(nextDay);
    expect(
      screen.getByRole("article").compareDocumentPosition(divider) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("draws no avatar or name for a continued message but keeps the alignment", () => {
    render(
      <MessageBubble
        message={message}
        own={false}
        layout={{ dayHeader: false, dayBreakAfter: null, continued: true }}
      />,
    );
    expect(document.querySelector(".message-author")).toBeNull();
    expect(document.querySelector(".message-avatar")).toBeNull();
    expect(document.querySelector(".message-avatar-spacer")).not.toBeNull();
    expect(screen.getByRole("article").className).toContain(
      "message-continued",
    );
    expect(screen.getByText("안녕하세요")).toBeTruthy();
  });

  it("still names the sender inside a continued article, in reading order before the text and time", () => {
    render(
      <MessageBubble
        message={message}
        own={false}
        layout={{ dayHeader: false, dayBreakAfter: null, continued: true }}
      />,
    );
    const article = screen.getByRole("article");
    const author = within(article).getByText("bob");
    // Hidden from sight only: it must stay in the accessibility tree.
    expect(author.className).toBe("sr-only");
    expect(author.closest("[aria-hidden='true']")).toBeNull();
    const text = within(article).getByText("안녕하세요");
    const time = article.querySelector("time")!;
    expect(
      author.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      text.compareDocumentPosition(time) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("does not name the sender on the viewer's own message", () => {
    render(
      <MessageBubble
        message={message}
        own
        layout={{ dayHeader: false, dayBreakAfter: null, continued: true }}
      />,
    );
    expect(within(screen.getByRole("article")).queryByText("bob")).toBeNull();
  });

  it("gives the clock time a tooltip with the full date and time", () => {
    render(<MessageBubble message={message} own />);
    const time = screen.getByRole("article").querySelector("time")!;
    expect(time.getAttribute("datetime")).toBe(createdAt);
    expect(time.getAttribute("title")).toContain("2026년 11월 25일");
    expect(time.getAttribute("title")).toContain("3:04:05");
  });
});
