import { expect, test } from "bun:test";
import { LICENSE, LICENSE_FOOTER } from "./license";

test("the MIT licence is embedded from LICENSE", () => {
  expect(LICENSE.startsWith("MIT License")).toBe(true);
  expect(LICENSE).toContain("Permission is hereby granted");
  expect(LICENSE).toContain("WITHOUT WARRANTY OF ANY KIND");
  expect(LICENSE).toContain("Copyright (c) 2026 Saravana");
});

test("the licence footer points at the disclaimer and third-party notices", () => {
  expect(LICENSE_FOOTER).toContain("#disclaimer-and-liability");
  expect(LICENSE_FOOTER).toContain("THIRD_PARTY_NOTICES.md");
});
