import { useEffect, useRef, useState, type ReactElement } from "react";
import { errorMessage } from "../errorMessages";
import { PasswordInput } from "./Inputs";
import "../styles/relogin.css";

// Shown over the current screen when the session ended after a long outage (A1, reason=network).
// The page underneath stays mounted, so a message being typed and the unsent queue survive.
export function ReloginDialog({
  username,
  onLogin,
  onLogout,
}: {
  username: string;
  onLogin: (password: string) => Promise<void>;
  onLogout: () => void;
}): ReactElement {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  function show(): void {
    const element = dialog.current;
    if (!element || element.open) return;
    if (typeof element.showModal === "function") element.showModal();
    else element.setAttribute("open", "");
  }
  useEffect(show, []);

  async function submit(formData: FormData): Promise<void> {
    setPending(true);
    setError(null);
    try {
      await onLogin(String(formData.get("password") ?? ""));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="relogin-dialog"
      aria-labelledby="relogin-title"
      aria-describedby="relogin-description"
      // Escape must not dismiss it: the session is gone until the user signs in or out. Some
      // browsers close a modal dialog without a `cancel` event, so a close is undone as well;
      // signing in or out unmounts the component instead of closing the dialog.
      onCancel={(event) => event.preventDefault()}
      onClose={show}
    >
      <h2 id="relogin-title">다시 로그인해 주세요</h2>
      <p id="relogin-description">
        연결이 오래 끊겨 다시 로그인이 필요합니다. 입력 중이던 내용과 보내지
        못한 메시지는 그대로 남아 있어요.
      </p>
      <form className="auth-form" action={submit}>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <label htmlFor="relogin-username">사용자명</label>
        <input
          id="relogin-username"
          name="username"
          type="text"
          value={username}
          readOnly
          autoComplete="username"
        />
        <label htmlFor="relogin-password">비밀번호</label>
        <PasswordInput
          id="relogin-password"
          name="password"
          minLength={12}
          autoComplete="current-password"
          required
          autoFocus
        />
        <button className="primary-button" type="submit" disabled={pending}>
          {pending ? "처리 중…" : "다시 로그인"}
        </button>
        <button
          className="relogin-logout"
          type="button"
          disabled={pending}
          onClick={onLogout}
        >
          로그아웃
        </button>
      </form>
    </dialog>
  );
}
