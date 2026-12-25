import { describe, expect, test } from "bun:test";
import { randomBytes } from "crypto";
import { parseMasterKey } from "./crypto";

describe("master key parsing", () => {
  test("accepts raw 32 bytes, base64 and hex", () => {
    const key = randomBytes(32);
    expect(parseMasterKey(key)).toEqual(key);
    expect(parseMasterKey(key.toString("base64"))).toEqual(key);
    expect(parseMasterKey(key.toString("hex"))).toEqual(key);
    expect(parseMasterKey("a".repeat(32))).toEqual(Buffer.from("a".repeat(32)));
  });

  test("rejects values that are not 32 bytes", () => {
    expect(() => parseMasterKey("short")).toThrow(/not 32 bytes/);
    expect(() => parseMasterKey(Buffer.alloc(31))).toThrow(/not 32 bytes/);
    expect(() => parseMasterKey("not base64 !")).toThrow(/not 32 bytes/);
  });
});
