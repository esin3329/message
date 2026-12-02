import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const css = readFileSync("src/styles/global.css", "utf8"); // 테스트는 apps/web에서 실행된다

// jsdom은 @media를 평가하지 않아 렌더 결과로는 확인할 수 없다. 실제 브라우저 동작은
// 수동(또는 이후 G4의 Playwright)으로 확인하고, 여기서는 스타일시트의 CSSOM 구조만 점검한다.
describe("prefers-reduced-motion", () => {
  afterEach(() => document.head.replaceChildren());

  it("동작 줄이기 설정에서 transition·animation·부드러운 스크롤을 끈다", () => {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);

    const rule = Array.from(style.sheet?.cssRules ?? []).find(
      (item): item is CSSMediaRule =>
        item instanceof CSSMediaRule &&
        item.conditionText === "(prefers-reduced-motion: reduce)",
    );
    expect(rule).toBeDefined();
    const declarations = Array.from(rule!.cssRules)
      .map((item) => item.cssText)
      .join(" ");
    expect(declarations).toMatch(/transition:\s*none/);
    expect(declarations).toMatch(/animation:\s*none/);
    expect(declarations).toMatch(/scroll-behavior:\s*auto/);
  });
});
