import {
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent,
  type RefObject,
} from "react";

// 서버 검증(`apps/api/src/ws/socket.ts`의 text.max(4000))과 같은 값이다.
export const MESSAGE_MAX_LENGTH = 4000;
export const MESSAGE_COUNT_THRESHOLD = 3500;
export const MESSAGE_COUNT_ID = "message-count";

const COARSE_POINTER = "(pointer: coarse)";
const supportsFieldSizing =
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("field-sizing", "content");

function subscribeCoarsePointer(onChange: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(COARSE_POINTER);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function coarsePointerSnapshot(): boolean {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia(COARSE_POINTER).matches
  );
}

type ComposerTextareaProps = {
  ref: RefObject<HTMLTextAreaElement | null>;
  maxLength: number;
  enterKeyHint: "send" | "enter";
  "aria-describedby": string | undefined;
  onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
};

// 데스크톱: Enter 전송, Shift+Enter 줄바꿈. 터치 기기((pointer: coarse))는 Enter를 줄바꿈으로 두고
// 보내기 버튼으로 전송한다(소프트 키보드의 Enter는 줄바꿈 키로 보이는 편이 예측 가능하다).
// 전송은 폼의 submit을 그대로 쓰므로 전송 로직은 이 훅이 알지 못한다.
export function useComposerTextarea(text: string): ComposerTextareaProps {
  const ref = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const coarse = useSyncExternalStore(
    subscribeCoarsePointer,
    coarsePointerSnapshot,
    () => false,
  );

  // `field-sizing: content`를 지원하지 않는 브라우저의 높이 폴백. 최대 6줄은 CSS max-height가 제한한다.
  useLayoutEffect(() => {
    const textarea = ref.current;
    if (!textarea || supportsFieldSizing) return;
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [text]);

  return {
    ref,
    maxLength: MESSAGE_MAX_LENGTH,
    enterKeyHint: coarse ? "enter" : "send",
    "aria-describedby":
      text.length > MESSAGE_COUNT_THRESHOLD ? MESSAGE_COUNT_ID : undefined,
    onCompositionStart: () => {
      composing.current = true;
    },
    // Safari는 compositionend 뒤에 조합을 확정한 Enter의 keydown이 온다(isComposing은 이미 거짓,
    // keyCode는 229). 같은 작업 안에서 오는 그 keydown까지 무시하도록 플래그를 한 틱 늦게 내린다.
    onCompositionEnd: () => {
      window.setTimeout(() => {
        composing.current = false;
      }, 0);
    },
    onKeyDown: (event) => {
      if (
        event.key !== "Enter" ||
        event.shiftKey ||
        coarse ||
        composing.current ||
        event.nativeEvent.isComposing ||
        event.nativeEvent.keyCode === 229
      )
        return;
      event.preventDefault();
      event.currentTarget.form?.requestSubmit();
    },
  };
}
