import { expect, test } from "bun:test";
import { LICENSE, LICENSE_FOOTER } from "./license";

test("the MITNC-1.0 licence is embedded from LICENSE", () => {
  expect(LICENSE.startsWith("MIT + NO CLAUDE License (MITNC-1.0)")).toBe(true);
  expect(LICENSE).toContain("SPDX-License-Identifier: LicenseRef-MITNC-1.0");
  expect(LICENSE).toContain("Permission is hereby granted");
  expect(LICENSE).toContain("NO CLAUDE EXCLUSION");
  expect(LICENSE).toContain("WITHOUT WARRANTY OF ANY KIND");
  expect(LICENSE).toContain("Copyright (c) 2026 Saravana");
});

test("the licence footer points at the disclaimer and third-party notices", () => {
  expect(LICENSE_FOOTER).toContain("#disclaimer-and-liability");
  expect(LICENSE_FOOTER).toContain("THIRD_PARTY_NOTICES.md");
});
