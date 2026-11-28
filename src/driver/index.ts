import { config } from "../config";
import { perfTime } from "../perf";
import { containerDriver } from "./container";
import { kvmDriver } from "./kvm";
import { vzDriver } from "./vz";
import type { ProjectDriver } from "./types";

// Linux → Cloud Hypervisor on KVM; Intel Mac → Virtualization.framework
// through vfkit; Apple silicon Mac → Apple's container CLI
// (docs/research/14-intel-mac.md). SADBOX_DRIVER=container|kvm|vz overrides.
function pickDriver(): ProjectDriver {
  const want = process.env.SADBOX_DRIVER
    || (process.platform === "linux" ? "kvm" : process.arch === "x64" ? "vz" : "container");
  if (want === "kvm") return kvmDriver;
  if (want === "vz") return vzDriver;
  if (want === "container") return containerDriver;
  throw new Error(`SADBOX_DRIVER=${want}: not a driver (container, kvm or vz)`);
}

/** With SADBOX_PERF=1, every driver call is timed under `driver.<name>` (and
 *  `driver.images.<name>`), so /api/perf shows how much of a request is the
 *  backend. The proxy adds no cost when the counters are off. */
function instrumented<T extends object>(target: T, prefix: string): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value === "function") {
        return (...args: unknown[]) => {
          const t0 = performance.now();
          const done = () => perfTime(`${prefix}.${String(prop)}`, performance.now() - t0);
          try {
            const r = value.apply(obj, args);
            if (r && typeof (r as { then?: unknown }).then === "function") {
              return (r as Promise<unknown>).then(
                (v) => { done(); return v; },
                (e) => { done(); throw e; },
              );
            }
            done();
            return r;
          } catch (e) {
            done();
            throw e;
          }
        };
      }
      if (prop === "images" && value && typeof value === "object") {
        return instrumented(value as object, `${prefix}.images`);
      }
      return value;
    },
  });
}

let cached: ProjectDriver | null = null;

export function getDriver(): ProjectDriver {
  if (cached) return cached;
  const driver = pickDriver();
  cached = config.perf ? instrumented(driver, `driver.${driver.name}`) : driver;
  return cached;
}
