import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatInput } from "./ChatInput";
import {
  bindSendTransport,
  clearSendQueue,
  type SendOutcome,
} from "../sendQueue";

// 전송은 보낼 큐(sendQueue)를 거치므로, 소켓 대신 큐의 전송 계층을 모의한다.
const send = vi.fn();

function bindConnectedTransport(): void {
  send.mockReset();
  send.mockImplementation(
    (_payload: unknown, done: (outcome: SendOutcome) => void) =>
      done({
        kind: "ok",
        message: {
          id: "message-1",
          roomId: "room-1",
          senderId: "user-1",
          seq: 1,
          text: "",
          createdAt: new Date().toISOString(),
          sender: { id: "user-1", username: "tester" },
        },
      }),
  );
  bindSendTransport({ userId: "user-1", isConnected: () => true, send });
}

function renderComposer(): HTMLTextAreaElement {
  render(<ChatInput roomId="room-1" userId="user-1" onSent={() => {}} />);
  return screen.getByLabelText("메시지 입력");
}

function mockCoarsePointer(coarse: boolean): void {
  vi.stubGlobal("matchMedia", (query: string): Partial<MediaQueryList> => ({
    matches: coarse && query === "(pointer: coarse)",
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe("메시지 입력창 키 처리", () => {
  beforeEach(() => {
    bindConnectedTransport();
    mockCoarsePointer(false);
  });
  afterEach(() => {
    cleanup();
    clearSendQueue();
    bindSendTransport(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("Enter로 전송하고 성공하면 입력창을 비운다", async () => {
    const user = userEvent.setup();
    const input = renderComposer();
    await user.type(input, "안녕하세요{Enter}");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      { roomId: "room-1", text: "안녕하세요", clientId: expect.any(String) },
      expect.any(Function),
    );
    expect(input.value).toBe("");
  });

  it("Shift+Enter는 전송하지 않고 줄바꿈을 넣는다", async () => {
    const user = userEvent.setup();
    const input = renderComposer();
    await user.type(input, "첫째 줄{Shift>}{Enter}{/Shift}둘째 줄");
    expect(send).not.toHaveBeenCalled();
    expect(input.value).toBe("첫째 줄\n둘째 줄");
  });

  it("조합 중(isComposing)인 Enter는 무시한다", () => {
    const input = renderComposer();
    fireEvent.change(input, { target: { value: "ㅎ" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(send).not.toHaveBeenCalled();
  });

  it("keyCode 229인 Enter는 무시한다", () => {
    const input = renderComposer();
    fireEvent.change(input, { target: { value: "한" } });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(send).not.toHaveBeenCalled();
  });

  it("Safari처럼 compositionend 뒤에 오는 Enter keydown도 무시하고, 그다음 Enter는 전송한다", () => {
    vi.useFakeTimers();
    const input = renderComposer();
    fireEvent.change(input, { target: { value: "한글" } });
    fireEvent.compositionStart(input);
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(0);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("터치 기기에서는 Enter가 줄바꿈이고 키보드 힌트도 그에 맞는다", () => {
    mockCoarsePointer(true);
    const input = renderComposer();
    fireEvent.change(input, { target: { value: "모바일" } });
    const notPrevented = fireEvent.keyDown(input, { key: "Enter" });
    expect(notPrevented).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(input.getAttribute("enterkeyhint")).toBe("enter");
  });

  it("데스크톱에서는 enterkeyhint가 send다", () => {
    expect(renderComposer().getAttribute("enterkeyhint")).toBe("send");
  });
});

describe("글자 수 안내", () => {
  beforeEach(() => {
    bindSendTransport(null);
    mockCoarsePointer(false);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function setLength(input: HTMLTextAreaElement, length: number): void {
    fireEvent.change(input, { target: { value: "가".repeat(length) } });
  }

  it("3500자까지는 안내하지 않고, 넘으면 남은 글자 수를 보인다", () => {
    const input = renderComposer();
    setLength(input, 3500);
    expect(screen.queryByText(/자 남음/)).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();

    setLength(input, 3501);
    const count = screen.getByText("499자 남음");
    expect(input.getAttribute("aria-describedby")).toBe(count.id);
    setLength(input, 3990);
    expect(screen.getByText("10자 남음")).toBeTruthy();
  });

  it("스크린리더 낭독은 구간이 바뀔 때만 갱신한다", () => {
    const input = renderComposer();
    const live = (): string =>
      screen
        .getAllByRole("status")
        .map((element) => element.textContent)
        .join("");

    setLength(input, 3501);
    expect(live()).toBe("남은 글자가 500자 이하입니다");
    setLength(input, 3502);
    expect(live()).toBe("남은 글자가 500자 이하입니다");
    setLength(input, 3901);
    expect(live()).toBe("남은 글자가 100자 이하입니다");
    setLength(input, 4000);
    expect(live()).toBe("글자 수 제한 4000자에 도달했습니다");
  });

  it("4000자 제한을 입력창에 둔다", () => {
    expect(renderComposer().maxLength).toBe(4000);
  });
});

describe("입력 높이", () => {
  const scrollHeight = vi.spyOn(
    HTMLTextAreaElement.prototype,
    "scrollHeight",
    "get",
  );
  afterEach(() => {
    cleanup();
    scrollHeight.mockReset();
  });

  it("field-sizing을 지원하지 않는 환경에서는 내용 높이로 직접 맞춘다", () => {
    scrollHeight.mockReturnValue(120);
    const input = renderComposer();
    expect(input.style.height).toBe("120px");
    scrollHeight.mockReturnValue(48);
    fireEvent.change(input, { target: { value: "한 줄" } });
    expect(input.style.height).toBe("48px");
  });
});
