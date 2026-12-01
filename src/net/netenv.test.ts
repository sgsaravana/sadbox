// The guest's env file: proxy URLs and the CA, plus what this VM is in sadbox.
// An agent started in the workdir has no other way to learn the project's name
// (the hostname is `sadbox-<name>`, the cwd is generic), so it invents one.
import { describe, expect, test } from "bun:test";
import { netEnvContent } from "./proxy";

describe("netEnvContent", () => {
  test("names the project, so an agent calls the work by its own name", () => {
    const env = netEnvContent({ isolated: true }, { id: "d62c1e13", name: "gasbyte" });
    expect(env).toContain('export SADBOX_PROJECT="gasbyte"');
    expect(env).toContain('export SADBOX_PROJECT_ID="d62c1e13"');
  });

  test("leaves it out when the caller has no project (the toolchain probe)", () => {
    const env = netEnvContent({ isolated: true });
    expect(env).not.toContain("SADBOX_PROJECT");
    expect(env).toContain("HTTP_PROXY=");
  });
});
