import { describe, expect, test } from "bun:test";
import { parseToolchain, probeScript } from "./toolchain";

describe("the toolchain probe", () => {
  test("runs nvm in bash, because nvm.sh does not load in the POSIX sh it runs under", () => {
    const script = probeScript();
    // the sh that runs the script never sources nvm itself…
    expect(script).not.toMatch(/^\s*\[ -s "\$HOME\/\.nvm\/nvm\.sh" \] && \. /m);
    // …it is read through bash, which nvm.sh supports
    expect(script).toContain(`bash -c '. "$HOME/.nvm/nvm.sh" --no-use`);
    expect(script).toContain("nvm --version");
  });

  test("keeps an nvm version from the probe's answer", () => {
    const tools = parseToolchain("node\tv24.11.0\nnvm\t0.40.8\n");
    expect(tools.find((t) => t.key === "nvm")?.version).toBe("0.40.8");
    expect(tools.find((t) => t.key === "node")?.version).toBe("24.11.0");
  });

  test("a tool that did not answer is reported as not installed", () => {
    const nvm = parseToolchain("nvm\t\n").find((t) => t.key === "nvm");
    expect(nvm?.version).toBeNull();
  });
});
