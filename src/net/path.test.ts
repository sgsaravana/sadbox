import { describe, expect, test } from "bun:test";
import { normalizeRequestPath } from "./path";

describe("normalizeRequestPath", () => {
  test("resolves dot segments and percent-encoded traversal", () => {
    expect(normalizeRequestPath("/safe/../admin")).toBe("/admin");
    expect(normalizeRequestPath("/safe/%2e%2e/admin")).toBe("/admin");
    expect(normalizeRequestPath("/safe%2f..%2fadmin")).toBe("/admin");
    expect(normalizeRequestPath("/a//b/./c/..")).toBe("/a/b/");
    expect(normalizeRequestPath("/a\\..\\admin")).toBe("/admin");
    expect(normalizeRequestPath("/a%3Fb#c")).toBe("/a%3Fb%23c");
  });

  test("keeps the query and normalizes only the path", () => {
    expect(normalizeRequestPath("/safe/../items?token=a%20b&x=..")).toBe("/items?token=a%20b&x=..");
    expect(normalizeRequestPath("/")).toBe("/");
    expect(normalizeRequestPath("*")).toBe("*");
  });

  test("rejects malformed or relative request targets", () => {
    for (const raw of ["/%ZZ", "/%E0%A4%A", "relative/path", "/bad\npath"]) {
      expect(normalizeRequestPath(raw)).toBeNull();
    }
  });
});
