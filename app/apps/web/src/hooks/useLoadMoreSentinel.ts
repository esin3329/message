import { useEffect, useRef } from "react";

// C2: loads the next page when the sentinel scrolls into view. Falls back to nothing where
// IntersectionObserver is unavailable (tests); the "더 보기" button covers that case.
export function useLoadMoreSentinel(
  onIntersect: () => void,
): (node: HTMLDivElement | null) => void {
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
  return setNode;
}
