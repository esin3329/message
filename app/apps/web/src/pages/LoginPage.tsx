import { useActionState, useState, type ReactElement } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useAuth } from "../hooks/AuthContext";
import { PasswordInput, ThemeToggle } from "../components/Inputs";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useFocusOnMount } from "../hooks/useFocusOnMount";
import { errorCode, errorMessage, messageForCode } from "../errorMessages";
import {
  passwordProblem,
  passwordRules,
  usernameProblem,
  usernameRules,
} from "../authValidation";

type FormState = { error: string | null };
const initialState: FormState = { error: null };

// F8: sign-in and sign-up have their own URLs, so password managers can tell the two intents
// apart; the tabs below switch between them.
export default function LoginPage(): ReactElement {
  const { login, register } = useAuth();
  const navigate = useNavigate();
  const mode = useLocation().pathname === "/signup" ? "register" : "login";
  const signingUp = mode === "register";
  useDocumentTitle(signingUp ? "회원가입" : "로그인");
  const headingRef = useFocusOnMount<HTMLHeadingElement>();
  const expired = useSearchParams()[0].get("reason") === "expired";
  // F6: what has been typed, for checking while typing. The inputs themselves stay uncontrolled
  // (the form action reads FormData); a form reset clears this copy too.
  const [typed, setTyped] = useState({ username: "", password: "" });
  const [left, setLeft] = useState({ username: false, password: false });
  const [state, action, pending] = useActionState(
    async (_previous: FormState, formData: FormData): Promise<FormState> => {
      const username = String(formData.get("username") ?? "");
      const password = String(formData.get("password") ?? "");
      try {
        if (mode === "register") await register({ username, password });
        else await login({ username, password });
        navigate("/rooms");
        return initialState;
      } catch (error) {
        const passwordInput = document.getElementById(
          "password",
        ) as HTMLInputElement | null;
        if (passwordInput) passwordInput.value = "";
        // A malformed login body gets the same answer as a wrong password.
        return {
          error:
            mode === "login" && errorCode(error) === "INVALID_INPUT"
              ? messageForCode("INVALID_CREDENTIALS")
              : errorMessage(error),
        };
      }
    },
    initialState,
  );

  const usernameIssue = signingUp
    ? usernameProblem(typed.username, left.username)
    : null;
  const passwordIssue = signingUp
    ? passwordProblem(typed.password, left.password)
    : null;
  // The rule hint is always part of the field's description; a live problem and a failed
  // submission join it.
  const describedBy = (
    hint: string | null,
    problem: string | null,
    problemId: string,
  ): string | undefined =>
    [hint, problem ? problemId : null, state.error ? "auth-error" : null]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <main className="auth-layout">
      <section className="auth-card">
        <header className="auth-header">
          <a className="brand" href="/login">
            <span className="brand-icon" aria-hidden="true">
              m
            </span>{" "}
            모아
          </a>
          <ThemeToggle />
        </header>
        <div className="auth-intro">
          <span className="eyebrow">MESSAGE, BETTER</span>
          <h1 ref={headingRef} tabIndex={-1}>
            {signingUp ? "함께 대화해요" : "다시 만나 반가워요"}
          </h1>
          <p>
            {signingUp
              ? "계정을 만들고 대화방에 참여해 보세요."
              : "로그인하고 이어서 대화를 나눠보세요."}
          </p>
        </div>
        {expired && (
          <p className="form-error" role="status">
            로그인 세션이 만료되었습니다. 다시 로그인해 주세요.
          </p>
        )}
        <div className="auth-tabs" role="tablist" aria-label="인증 방식">
          <button
            type="button"
            role="tab"
            aria-selected={!signingUp}
            onClick={() => navigate("/login", { replace: true })}
          >
            로그인
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={signingUp}
            onClick={() => navigate("/signup", { replace: true })}
          >
            회원가입
          </button>
        </div>
        <form
          action={action}
          className="auth-form"
          onSubmit={(event) => {
            // Rules the browser's own checks miss (a name of blanks or with other characters)
            // stop the submission here, so the form is not reset and nothing is lost.
            if (!signingUp) return;
            const data = new FormData(event.currentTarget);
            const username = String(data.get("username") ?? "");
            const password = String(data.get("password") ?? "");
            if (
              !usernameProblem(username, true) &&
              !passwordProblem(password, true)
            )
              return;
            event.preventDefault();
            setTyped({ username, password });
            setLeft({ username: true, password: true });
          }}
          onReset={() => {
            setTyped({ username: "", password: "" });
            setLeft({ username: false, password: false });
          }}
        >
          {state.error && (
            <p className="form-error" role="alert">
              {state.error}
            </p>
          )}
          <label htmlFor="username">사용자명</label>
          <input
            id="username"
            name="username"
            type="text"
            minLength={usernameRules.min}
            maxLength={signingUp ? usernameRules.max : undefined}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            required
            onChange={(event) =>
              setTyped((value) => ({ ...value, username: event.target.value }))
            }
            onBlur={() => setLeft((value) => ({ ...value, username: true }))}
            aria-invalid={state.error || usernameIssue ? true : undefined}
            aria-describedby={describedBy(
              signingUp ? "username-hint" : null,
              usernameIssue,
              "username-problem",
            )}
          />
          {signingUp && (
            <p className="field-hint" id="username-hint">
              {usernameRules.min}~{usernameRules.max}자 · 영문, 숫자, _, - 사용
              가능
            </p>
          )}
          {usernameIssue && (
            <p className="field-error" id="username-problem">
              {usernameIssue}
            </p>
          )}
          {state.error && (
            <span className="sr-only" id="auth-error">
              {state.error}
            </span>
          )}
          <label htmlFor="password">비밀번호</label>
          <PasswordInput
            id="password"
            name="password"
            minLength={passwordRules.min}
            maxLength={signingUp ? passwordRules.max : undefined}
            autoComplete={signingUp ? "new-password" : "current-password"}
            required
            onChange={(event) =>
              setTyped((value) => ({ ...value, password: event.target.value }))
            }
            onBlur={() => setLeft((value) => ({ ...value, password: true }))}
            aria-invalid={state.error || passwordIssue ? true : undefined}
            aria-describedby={describedBy(
              "password-hint",
              passwordIssue,
              "password-problem",
            )}
          />
          <p className="field-hint" id="password-hint">
            최소 {passwordRules.min}자 · 영문, 숫자, 기호 사용 가능
          </p>
          {passwordIssue && (
            <p className="field-error" id="password-problem">
              {passwordIssue}
            </p>
          )}
          <button className="primary-button" type="submit" disabled={pending}>
            {pending ? "처리 중…" : signingUp ? "계정 만들기" : "로그인"}
            <span aria-hidden="true">→</span>
          </button>
        </form>
        <footer className="auth-footnote">
          안전한 대화를 위해 비밀번호는 암호화되어 저장됩니다.
        </footer>
      </section>
    </main>
  );
}
