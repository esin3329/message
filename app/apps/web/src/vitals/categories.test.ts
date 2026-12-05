import { afterEach, describe, expect, it } from "vitest";
import {
  asTargetCategory,
  pageCategory,
  targetCategories,
  targetCategory,
} from "./categories";

afterEach(() => {
  document.body.innerHTML = "";
});

function mount(html: string): Document {
  document.body.innerHTML = html;
  return document;
}

describe("E3 page category", () => {
  it.each([
    ["/login", "auth"],
    ["/signup", "auth"],
    ["/rooms", "room_list"],
    ["/rooms/", "room_list"],
    ["/rooms/3f2a9c1e-0000-4000-8000-123456789abc", "room"],
    ["/rooms/abc/", "room"],
    ["/rooms/abc/members", "other"],
    ["/embed/widget", "other"],
    ["/", "other"],
  ])("%s -> %s", (pathname, expected) => {
    expect(pageCategory(pathname)).toBe(expected);
  });

  it("never returns anything but a category, whatever the path", () => {
    for (const pathname of [
      "/rooms/secret-room-id",
      "/x?token=abc",
      "//evil",
      "",
    ])
      expect(["auth", "room_list", "room", "other"]).toContain(
        pageCategory(pathname),
      );
  });
});

describe("E3 target category", () => {
  it("maps controls to a kind, including their children", () => {
    mount(`
      <textarea id="a"></textarea>
      <input id="b" type="text" />
      <div id="c" contenteditable="true"><span id="c1">x</span></div>
      <button id="d"><svg id="d1"></svg></button>
      <input id="e" type="submit" />
      <div id="f" role="button">go</div>
      <a id="g" href="/rooms"><b id="g1">room</b></a>
      <p id="h">text</p>
      <input id="i" type="checkbox" />
    `);
    const kind = (id: string) => targetCategory(document.getElementById(id));
    expect(["a", "b", "c", "c1"].map(kind)).toEqual(
      Array(4).fill("text_input"),
    );
    expect(["d", "d1", "e", "f"].map(kind)).toEqual(Array(4).fill("button"));
    expect(["g", "g1"].map(kind)).toEqual(["link", "link"]);
    expect(["h", "i"].map(kind)).toEqual(["other", "other"]);
  });

  it("falls back to other for no node, a text node without a parent and a detached element", () => {
    expect(targetCategory(null)).toBe("other");
    expect(targetCategory(document.createTextNode("secret text"))).toBe(
      "other",
    );
    expect(targetCategory(document.createElement("button"))).toBe("button");
  });

  it("returns a category even for elements that carry ids, classes and text", () => {
    mount(
      `<button id="send-room-42" class="user-jane-secret">Jane's token</button>`,
    );
    const result = targetCategory(document.getElementById("send-room-42"));
    expect(targetCategories).toContain(result);
    expect(result).toBe("button");
  });

  it("coerces anything else that the library hands back (for instance a CSS selector)", () => {
    expect(asTargetCategory("button")).toBe("button");
    expect(asTargetCategory("#root > div > textarea")).toBe("other");
    expect(asTargetCategory("")).toBe("other");
    expect(asTargetCategory(undefined)).toBe("other");
  });
});
