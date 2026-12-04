// F6: sign-up rules the form can check while the user types. They mirror the server's
// credentials schema (apps/api/src/routes/auth.ts); the server stays the authority.

export const usernameRules = { min: 3, max: 32 } as const;
export const passwordRules = { min: 12, max: 128 } as const;
const usernameCharacters = /^[a-zA-Z0-9_-]+$/;

// `settled` is true once the user has left the field (or tried to submit). Wrong characters are
// reported while typing; "too short" waits until then, so a half-typed name is not called wrong.
export function usernameProblem(
  value: string,
  settled: boolean,
): string | null {
  // The server trims the name before checking it.
  const name = value.trim();
  if (!name) return settled ? "사용자명을 입력해 주세요" : null;
  if (!usernameCharacters.test(name))
    return "영문, 숫자, _, - 만 사용할 수 있어요";
  if (name.length > usernameRules.max)
    return `${usernameRules.max}자 이하로 입력해 주세요`;
  if (settled && name.length < usernameRules.min)
    return `${usernameRules.min}자 이상 입력해 주세요`;
  return null;
}

export function passwordProblem(
  value: string,
  settled: boolean,
): string | null {
  if (!value) return settled ? "비밀번호를 입력해 주세요" : null;
  if (value.length > passwordRules.max)
    return `${passwordRules.max}자 이하로 입력해 주세요`;
  if (settled && value.length < passwordRules.min)
    return `${passwordRules.min}자 이상 입력해 주세요 (지금 ${value.length}자)`;
  return null;
}
