import { useState, type InputHTMLAttributes, type ReactElement } from "react";
import { useTheme } from "../hooks/ThemeContext";

// F8: tells browsers and password managers whether this field takes the saved password
// ("current-password": sign in) or a new one to suggest and store ("new-password": sign up).
export type PasswordAutoComplete = "current-password" | "new-password";

export function PasswordInput({
  autoComplete = "current-password",
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "autoComplete"> & {
  autoComplete?: PasswordAutoComplete;
}): ReactElement {
  const [visible, setVisible] = useState(false);
  const inputId = props.id ?? "password";
  return (
    <div className="password-field">
      <input
        {...props}
        id={inputId}
        type={visible ? "text" : "password"}
        autoComplete={autoComplete}
        spellCheck={false}
        autoCapitalize="none"
      />
      <button
        type="button"
        aria-controls={inputId}
        aria-label={visible ? "비밀번호 숨기기" : "비밀번호 보기"}
        onClick={() => setVisible(!visible)}
      >
        {visible ? "숨기기" : "비밀번호 보기"}
      </button>
    </div>
  );
}

export function ThemeToggle(): ReactElement {
  const { theme, setTheme } = useTheme();
  const next =
    theme === "system" ? "light" : theme === "light" ? "dark" : "system";
  const label =
    theme === "system"
      ? "시스템 테마"
      : theme === "dark"
        ? "다크 테마"
        : "라이트 테마";
  return (
    <button
      type="button"
      className="theme-toggle"
      aria-label={`테마: ${label}`}
      onClick={() => setTheme(next)}
    >
      {label}
    </button>
  );
}
