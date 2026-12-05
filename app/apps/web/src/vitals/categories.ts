// E3: the only attribution that leaves the browser is a member of these closed sets. A DOM
// selector, element text, a URL or a route parameter is turned into a category here, on the
// device, before anything is queued. The names are the API contract
// (apps/api/src/lib/webVitals.ts).

export const pageCategories = ["auth", "room_list", "room", "other"] as const;
export type PageCategory = (typeof pageCategories)[number];

export const targetCategories = [
  "text_input",
  "button",
  "link",
  "other",
] as const;
export type TargetCategory = (typeof targetCategories)[number];

// Route shapes of this app (main.tsx). Only the shape is looked at, never an id.
export function pageCategory(pathname: string): PageCategory {
  if (pathname === "/login" || pathname === "/signup") return "auth";
  if (pathname === "/rooms" || pathname === "/rooms/") return "room_list";
  if (/^\/rooms\/[^/]+\/?$/.test(pathname)) return "room";
  return "other";
}

const textInput =
  'textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="button"], [type="submit"], [type="reset"], [type="checkbox"], [type="radio"], [type="image"])';
const button =
  'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"]';
const link = 'a[href], [role="link"]';

// What kind of control was interacted with. Handed to web-vitals as `generateTarget`, so the
// library never builds a selector for it either.
export function targetCategory(node: Node | null): TargetCategory {
  const element = node instanceof Element ? node : node?.parentElement;
  if (!element) return "other";
  if (element.closest(textInput)) return "text_input";
  if (element.closest(button)) return "button";
  if (element.closest(link)) return "link";
  return "other";
}

export function asTargetCategory(value: unknown): TargetCategory {
  return targetCategories.find((category) => category === value) ?? "other";
}
