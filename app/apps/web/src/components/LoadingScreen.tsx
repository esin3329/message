import type { ReactElement } from "react";
import { useDocumentTitle } from "../hooks/useDocumentTitle";

export function LoadingScreen({ message }: { message: string }): ReactElement {
  useDocumentTitle("불러오는 중");
  return <main className="loading-screen">{message}</main>;
}
