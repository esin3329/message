import { useEffect, useRef, type RefObject } from "react";

// 앱이 처음 그린 화면에서는 포커스를 가로채지 않는다. 그 뒤 화면 전환으로 나타나는 화면만
// 주 제목(h1, tabindex="-1")으로 포커스를 옮겨 키보드·스크린리더 사용자에게 전환을 알린다.
let initialScreenShown = false;

export function resetInitialScreenForTests(): void {
  initialScreenShown = false;
}

// `ready`가 참이 되는 순간 한 번만 동작한다(방 화면처럼 제목이 데이터 뒤에 나타나는 경우).
export function useFocusOnMount<T extends HTMLElement>(
  ready = true,
): RefObject<T | null> {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (!ready) return;
    if (!initialScreenShown) {
      initialScreenShown = true;
      return;
    }
    ref.current?.focus();
  }, [ready]);
  return ref;
}
