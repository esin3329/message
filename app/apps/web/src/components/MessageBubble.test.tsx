import { cleanup, render, screen } from "@testing-library/react";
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

  it("puts the date divider above the first message of a day", () => {
    render(
      <MessageBubble
        message={message}
        own={false}
        layout={{ dayStart: true, continued: false }}
      />,
    );
    const divider = document.querySelector(".date-divider time")!;
    expect(divider.textContent).toBe("2026년 11월 25일 (수)");
    expect(divider.getAttribute("datetime")).toBe(createdAt);
  });

  it("leaves out avatar and name for a continued message but keeps the alignment", () => {
    render(
      <MessageBubble
        message={message}
        own={false}
        layout={{ dayStart: false, continued: true }}
      />,
    );
    expect(screen.queryByText("bob")).toBeNull();
    expect(document.querySelector(".message-avatar")).toBeNull();
    expect(document.querySelector(".message-avatar-spacer")).not.toBeNull();
    expect(screen.getByRole("article").className).toContain(
      "message-continued",
    );
    expect(screen.getByText("안녕하세요")).toBeTruthy();
  });

  it("gives the clock time a tooltip with the full date and time", () => {
    render(<MessageBubble message={message} own />);
    const time = screen.getByRole("article").querySelector("time")!;
    expect(time.getAttribute("datetime")).toBe(createdAt);
    expect(time.getAttribute("title")).toContain("2026년 11월 25일");
    expect(time.getAttribute("title")).toContain("3:04:05");
  });
});
