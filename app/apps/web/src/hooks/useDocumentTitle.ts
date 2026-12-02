import { useEffect } from "react";

export const APP_NAME = "모아";

export function pageTitle(screen: string): string {
  return `${screen} — ${APP_NAME}`;
}

// 각 화면이 자기 제목을 직접 설정한다. 이전 제목으로 되돌리지 않으므로 다음 화면이 곧바로 덮어쓴다.
export function useDocumentTitle(screen: string): void {
  useEffect(() => {
    document.title = pageTitle(screen);
  }, [screen]);
}
