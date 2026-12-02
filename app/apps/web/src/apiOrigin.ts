// Empty means same origin (dev/preview proxy or a reverse proxy in production); otherwise the
// absolute API origin, e.g. https://api.example.com.
const configured = import.meta.env.VITE_API_ORIGIN;
export const apiOrigin: string =
  typeof configured === "string" && configured.length > 0
    ? configured.replace(/\/+$/, "")
    : window.location.origin;
