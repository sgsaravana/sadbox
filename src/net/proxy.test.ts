import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { config } from "../config";
import { classifyAddress, mayReachSelf, narrowPrivateRule, readBody, resolveTarget } from "./proxy";

// the machine's own interface addresses, as os.networkInterfaces() would list them
const own = new Set(["127.0.0.1", "::1", "192.168.50.48", "192.168.64.1", "fe80::1", "2001:db8::10"]);
const reach = (a: string) => classifyAddress(a, own);

describe("where a VM's request is allowed to go", () => {
  test("this machine is never a destination, by any of its addresses", () => {
    for (const a of ["127.0.0.1", "127.8.9.10", "0.0.0.0", "::1", "::", "[::1]",
                     "192.168.50.48", "192.168.64.1", "2001:db8::10", "2001:DB8::10", "fe80::1%en0",
                     "0:0:0:0:0:0:0:1", "[0:0:0:0:0:0:0:1]", "::ffff:7f00:1", "::ffff:192.168.50.48",
                     "0:0:0:0:0:ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::"]) {
      expect(reach(a)).toBe("self");
    }
  });

  test("an IPv4-mapped IPv6 address is judged as the IPv4 address it is", () => {
    expect(reach("::ffff:127.0.0.1")).toBe("self");
    expect(reach("::ffff:192.168.50.48")).toBe("self");
    expect(reach("::ffff:10.0.0.5")).toBe("private");
    expect(reach("::ffff:93.184.216.34")).toBe("public");
    expect(reach("::ffff:a00:5")).toBe("private");
  });

  test("LAN, link-local and carrier-NAT ranges are private", () => {
    for (const a of ["10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.50.1",
                     "169.254.169.254", "100.64.0.1", "100.127.255.255", "fd00::1", "fc00::1", "fe80::abcd", "febf::1"]) {
      expect(reach(a)).toBe("private");
    }
  });

  test("everything else is public — including addresses just outside the private ranges", () => {
    for (const a of ["93.184.216.34", "1.1.1.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "192.169.1.1",
                     "169.253.1.1", "100.63.255.255", "100.128.0.1", "11.0.0.1", "2606:4700:4700::1111"]) {
      expect(reach(a)).toBe("public");
    }
  });
});

describe("this machine is opened only by a rule naming exactly that host", () => {
  const allow = (host: string) => ({ decision: "allow" as const, rule: { host } });
  const own = { address: "192.168.50.48", loopback: false };

  test("an exact host rule may reach a service published on the supervisor's host", () => {
    // the case this exists for: a git server behind the host's own Caddy
    expect(mayReachSelf(allow("git.internal.example.com"), own, 443)).toBe(true);
  });

  test("a catch-all, a wildcard, ask or block does not", () => {
    expect(mayReachSelf(allow("*"), own, 443)).toBe(false);
    expect(mayReachSelf(allow("*.internal.example.com"), own, 443)).toBe(false);
    expect(mayReachSelf({ decision: "ask" }, own, 443)).toBe(false);
    expect(mayReachSelf({ decision: "block", rule: { host: "git.internal.example.com" } }, own, 443)).toBe(false);
  });

  test("loopback, an unresolved name and sadbox's own ports stay closed", () => {
    expect(mayReachSelf(allow("git.internal.example.com"), { address: "127.0.0.1", loopback: true }, 443)).toBe(false);
    expect(mayReachSelf(allow("git.internal.example.com"), { address: "", loopback: false }, 443)).toBe(false);
    for (const p of [config.port, config.proxyPort, config.routesPort]) {
      expect(mayReachSelf(allow("git.internal.example.com"), own, p)).toBe(false);
    }
  });

  test("resolveTarget flags loopback separately from another own address", async () => {
    expect(await resolveTarget("localhost")).toMatchObject({ reach: "self", loopback: true });
    expect(await resolveTarget("127.0.0.1")).toMatchObject({ reach: "self", loopback: true });
    for (const h of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::"]) {
      expect(await resolveTarget(h)).toMatchObject({ reach: "self", loopback: true });
    }
    const { networkInterfaces } = await import("node:os");
    const own4 = Object.values(networkInterfaces()).flat()
      .find((i) => i?.family === "IPv4" && !i.address.startsWith("127."))?.address;
    if (own4) expect(await resolveTarget(own4)).toMatchObject({ reach: "self", loopback: false });
  });

  test("LAN addresses need an exact rule: catch-all and wildcard rules fall through to ask", () => {
    const allow = (host: string) => ({ decision: "allow" as const, rule: { host } });
    const lan = { reach: "private" as const };
    expect(narrowPrivateRule(allow("*"), lan)).toEqual({ decision: "ask" });
    expect(narrowPrivateRule(allow("*.internal.example.com"), lan)).toEqual({ decision: "ask" });
    expect(narrowPrivateRule(allow("db.internal.example.com"), lan)).toEqual(allow("db.internal.example.com"));
    expect(narrowPrivateRule(allow("*.internal.example.com"), { reach: "public" })).toEqual(allow("*.internal.example.com"));
    expect(narrowPrivateRule(allow("*"), null)).toEqual(allow("*"));
  });
});

describe("reading a request body", () => {
  class FakeRequest extends EventEmitter {
    complete = false;
    destroyed = false;
    aborted = false;
    pause() {}
  }

  test("resolves with what arrived when the request aborts or errors", async () => {
    for (const event of ["aborted", "error"] as const) {
      const req = new FakeRequest();
      const result = readBody(req as unknown as IncomingMessage, 1024);
      req.emit("data", Buffer.from("partial"));
      req.emit(event, new Error("gone"));
      await expect(result).resolves.toEqual({ chunks: [Buffer.from("partial")], over: false, aborted: true });
    }
  });

  test("resolves over the cap and stops listening for data", async () => {
    const req = new FakeRequest();
    const result = readBody(req as unknown as IncomingMessage, 4);
    req.emit("data", Buffer.from("12345"));
    req.complete = true;
    req.emit("end");
    await expect(result).resolves.toEqual({ chunks: [Buffer.from("12345")], over: true, aborted: false });
    expect(req.listenerCount("data")).toBe(0);
  });
});

describe("the supervisor itself (its API, the reveal endpoint) is out of a VM's reach", () => {
  test("localhost names and loopback addresses are this machine — refused before any rule is looked at", async () => {
    for (const h of ["localhost", "LOCALHOST", "api.localhost", "127.0.0.1", "[::1]", "0.0.0.0",
                     "0:0:0:0:0:0:0:1", "[::ffff:7f00:1]", "64:ff9b::7f00:1"]) {
      expect((await resolveTarget(h))?.reach).toBe("self");
    }
  });

  test("so is every address this machine has (the VM's gateway among them)", async () => {
    const { networkInterfaces } = await import("node:os");
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) expect((await resolveTarget(a.address))?.reach).toBe("self");
    }
  });
});
