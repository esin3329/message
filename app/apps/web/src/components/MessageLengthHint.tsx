import type { ReactElement } from "react";
import {
  MESSAGE_COUNT_ID,
  MESSAGE_COUNT_THRESHOLD,
  MESSAGE_MAX_LENGTH,
} from "../hooks/useComposerTextarea";

// 화면의 남은 글자 수는 입력마다 바뀌지만 스크린리더에는 구간이 바뀔 때만 읽어 준다.
// 글자마다 live region이 갱신되면 낭독이 입력을 계속 끊기 때문이다.
function announcement(remaining: number): string {
  if (remaining <= 0)
    return `글자 수 제한 ${MESSAGE_MAX_LENGTH}자에 도달했습니다`;
  if (remaining <= 100) return "남은 글자가 100자 이하입니다";
  if (remaining <= MESSAGE_MAX_LENGTH - MESSAGE_COUNT_THRESHOLD)
    return "남은 글자가 500자 이하입니다";
  return "";
}

export function MessageLengthHint({
  length,
}: {
  length: number;
}): ReactElement {
  const remaining = MESSAGE_MAX_LENGTH - length;
  return (
    <>
      {length > MESSAGE_COUNT_THRESHOLD && (
        <span
          id={MESSAGE_COUNT_ID}
          className="composer-count"
          data-low={remaining <= 100 ? "true" : undefined}
          aria-hidden="true"
        >
          {remaining}자 남음
        </span>
      )}
      <span className="sr-only" role="status" aria-live="polite">
        {announcement(remaining)}
      </span>
    </>
  );
}
