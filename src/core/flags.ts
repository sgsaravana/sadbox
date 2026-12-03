// Host-level capability flags. These are the switches that change what a VM is
// allowed to do, so they are not scattered process.env reads:
//
//   environment   SADBOX_WS_EGRESS=0   hard off — the UI cannot override it
//                 SADBOX_WS_EGRESS=1   forced on (existing / IaC deployments)
//   UI            Settings → Features  the normal switch, persisted in `settings`
//   default       off
//
// Only capabilities live here. Bootstrap values (host, port, data dir, auth,
// network mode) stay environment-only; ordinary preferences (backups, log
// retention) can join this registry later.
import { db, logEvent } from "../db";

export type FlagKey = "wsEgress";

export interface FlagDef {
  key: FlagKey;
  env: string;
  label: string;
  help: string;
  type: "bool";
  default: boolean;
  /** capability: a security boundary, confirmed and audited in the UI */
  scope: "capability" | "preference";
  /** ask before turning it on */
  confirm?: boolean;
}

const DEFS: Record<FlagKey, FlagDef> = {
  wsEgress: {
    key: "wsEgress",
    env: "SADBOX_WS_EGRESS",
    label: "Outbound WebSockets",
    help: "Let a project open wss:// connections through the proxy. Each project still needs its own timed grant and a ws rule per host.",
    type: "bool",
    default: false,
    scope: "capability",
    confirm: true,
  },
};

const byKey = (key: string): FlagDef => {
  const d = DEFS[key as FlagKey];
  if (!d) throw new Error(`unknown feature flag: ${key}`);
  return d;
};

/** `0`/`1` in the environment, or undefined when the UI decides. Any other
 *  value is ignored: a typo must not silently enable a capability. */
function envValue(d: FlagDef): boolean | undefined {
  const v = process.env[d.env];
  if (v === "0") return false;
  if (v === "1") return true;
  return undefined;
}

export type FlagSource = "environment" | "setting" | "default";

export interface FlagView {
  key: FlagKey;
  label: string;
  help: string;
  type: "bool";
  value: boolean;
  source: FlagSource;
  /** false when an environment veto/force is in charge */
  editable: boolean;
  env: string;
  confirm: boolean;
}

const row = (key: string): string | undefined =>
  db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key=?").get(`flag.${key}`)?.value;

export function getFlag(key: FlagKey): FlagView {
  const d = byKey(key);
  const env = envValue(d);
  let value: boolean;
  let source: FlagSource;
  if (env !== undefined) {
    value = env;
    source = "environment";
  } else {
    const stored = row(key);
    value = stored === "1" ? true : stored === "0" ? false : d.default;
    source = stored === "1" || stored === "0" ? "setting" : "default";
  }
  return {
    key: d.key, label: d.label, help: d.help, type: d.type, value, source,
    editable: env === undefined, env: d.env, confirm: !!d.confirm,
  };
}

export const flagsView = (): FlagView[] => (Object.keys(DEFS) as FlagKey[]).map(getFlag);

/** Store a flag. Refuses when the environment is in charge, so a UI click can
 *  never undo a deployment's veto. */
export function setFlag(key: string, value: boolean): FlagView {
  const d = byKey(key);
  if (typeof value !== "boolean") throw new Error(`${d.label} is a boolean`);
  if (envValue(d) !== undefined) {
    throw new Error(`${d.label} is set by ${d.env} on this host — change that environment variable to manage it here`);
  }
  db.query(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(`flag.${key}`, value ? "1" : "0");
  logEvent(null, "settings.flag", `${d.label} ${value ? "on" : "off"} (Settings → Features)`);
  return getFlag(d.key);
}

export const wsEgressEnabled = (): boolean => getFlag("wsEgress").value;
