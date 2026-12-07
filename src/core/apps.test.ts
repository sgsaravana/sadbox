import { describe, expect, test } from "bun:test";
import { normalizeAppIds, optionalApp, optionalAppCatalog, optionalAppProbe, optionalAppsFromGuest, storedAppIds } from "./apps";

describe("optional apps", () => {
  test("the catalog offers Blender and Docker", () => {
    expect(optionalAppCatalog().map((a) => a.id)).toEqual(["blender", "docker"]);
    expect(optionalApp("blender")).toMatchObject({ label: "Blender", binary: "blender" });
    expect(optionalApp("docker")).toMatchObject({ label: "Docker", binary: "docker" });
  });

  test("an unknown id is refused, not silently dropped", () => {
    expect(() => optionalApp("gimp")).toThrow(/unknown optional app/);
    expect(() => normalizeAppIds(["blender", "gimp"])).toThrow(/unknown optional app/);
  });

  test("ids are trimmed, lowercased and de-duplicated", () => {
    expect(normalizeAppIds([" Blender ", "blender"])).toEqual(["blender"]);
    expect(normalizeAppIds("blender,docker")).toEqual(["blender", "docker"]);
    expect(normalizeAppIds(undefined)).toEqual([]);
  });

  test("a stored row drops apps the catalog no longer has", () => {
    expect(storedAppIds(JSON.stringify(["blender", "docker", "gone"]))).toEqual(["blender", "docker"]);
    expect(storedAppIds("not json")).toEqual([]);
    expect(storedAppIds(null)).toEqual([]);
  });

  test("the guest probe says what is installed, and its version", () => {
    const apps = optionalAppsFromGuest({ app_blender: "Blender 4.3.2\nbuild date" });
    const blender = apps.find((a) => a.id === "blender")!;
    expect(blender.installed).toBe(true);
    expect(blender.version).toBe("4.3.2");
    expect(blender.running).toBeNull(); // no daemon to ask about

    const missing = optionalAppsFromGuest({}).find((a) => a.id === "blender")!;
    expect(missing.installed).toBe(false);
    expect(missing.version).toBeNull();

    // a stopped VM has nothing to probe: the project's recorded choice stands in
    const stopped = optionalAppsFromGuest({}, ["blender"]).find((a) => a.id === "blender")!;
    expect(stopped.installed).toBe(true);
    expect(stopped.version).toBeNull();
  });

  test("a service app reports whether its daemon is running", () => {
    const installed = optionalAppsFromGuest({ app_docker: "26.1.5+dfsg1-9+deb13u1", app_docker_running: "1" })
      .find((a) => a.id === "docker")!;
    expect(installed).toMatchObject({ installed: true, version: "26.1.5", running: true });

    const stopped = optionalAppsFromGuest({ app_docker: "26.1.5+dfsg1-9+deb13u1" })
      .find((a) => a.id === "docker")!;
    expect(stopped.running).toBe(false);

    // a stopped VM cannot say: the probe did not run at all
    const cold = optionalAppsFromGuest({}, ["docker"]).find((a) => a.id === "docker")!;
    expect(cold.installed).toBe(true);
    expect(cold.running).toBeNull();
  });

  test("Docker carries a boot service for its daemon", () => {
    const docker = optionalApp("docker");
    expect(docker.packages).toContain("docker.io");
    expect(docker.service?.start).toContain("dockerd");
    expect(docker.service?.start).toContain("--bridge=none"); // the KVM kernel has no netfilter
    expect(docker.service?.running).toContain("dockerd");
  });

  test("the probe speaks for every catalog app", () => {
    const probe = optionalAppProbe();
    expect(probe).toContain("command -v blender");
    expect(probe).toContain("command -v docker");
    expect(probe).toContain("app_docker_running");
  });
});
