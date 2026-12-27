import { Database } from "bun:sqlite";
import { mkdirSync } from "fs";
import { config, dbPath } from "./config";

mkdirSync(config.dataDir, { recursive: true });
export const db = new Database(dbPath(), { create: true });
db.run("PRAGMA journal_mode = WAL");
// WAL + NORMAL: a commit no longer fsyncs on every log line, which is what the
// create/destroy progress log does thousands of times. A power cut can lose the
// last commits but not corrupt the database (docs/PERFORMANCE-IMPROVEMENT-PLAN Q-07).
db.run("PRAGMA synchronous = NORMAL");
db.run("PRAGMA busy_timeout = 5000");
db.run("PRAGMA foreign_keys = ON");

// --- migration: workers-era schema → projects-era (rename tables/columns) ---
// A microVM used to be a "worker"; it is now a "project". Rename in place so an
// existing dev DB keeps its rows. RENAME TABLE also rewrites child tables' FK
// clauses to follow the new name, so order doesn't orphan references.
const tableExists = (name: string) =>
  db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) != null;

if (tableExists("workers") && !tableExists("projects")) {
  db.run("PRAGMA foreign_keys = OFF");
  db.run("ALTER TABLE workers RENAME TO projects");
  if (tableExists("secrets")) db.run("ALTER TABLE secrets RENAME COLUMN worker_id TO project_id");
  if (tableExists("worker_secrets")) {
    db.run("ALTER TABLE worker_secrets RENAME TO project_secrets");
    db.run("ALTER TABLE project_secrets RENAME COLUMN worker_id TO project_id");
  }
  if (tableExists("events")) db.run("ALTER TABLE events RENAME COLUMN worker_id TO project_id");
  // drop old index names (recreated below under new names)
  for (const idx of ["workers_active_name", "secrets_worker_name"]) {
    db.run(`DROP INDEX IF EXISTS ${idx}`);
  }
  db.run("PRAGMA foreign_keys = ON");
}

// Corrective migration: SQLite's RENAME TABLE above does not rewrite child FK
// references while foreign_keys is OFF, so secrets/project_secrets can be left
// pointing at the vanished "workers" table (FK checks then fail with
// "no such table: main.workers"). Rebuild any such table against `projects`.
const refsOldTable = (table: string) => {
  const row = db.query<{ sql: string }, [string]>(
    "SELECT sql FROM sqlite_master WHERE name = ?").get(table);
  return row != null && /REFERENCES\s+workers/i.test(row.sql);
};
if (refsOldTable("secrets") || refsOldTable("project_secrets")) {
  db.run("PRAGMA foreign_keys = OFF");
  db.run(`CREATE TABLE secrets_fix (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id),
    name TEXT NOT NULL,
    value_enc TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
  db.run(`INSERT INTO secrets_fix SELECT id, project_id, name, value_enc, created_at FROM secrets`);
  db.run("DROP TABLE secrets");
  db.run("ALTER TABLE secrets_fix RENAME TO secrets");

  db.run(`CREATE TABLE project_secrets_fix (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending',
    PRIMARY KEY (project_id, secret_id)
  )`);
  db.run(`INSERT INTO project_secrets_fix SELECT project_id, secret_id, status FROM project_secrets`);
  db.run("DROP TABLE project_secrets");
  db.run("ALTER TABLE project_secrets_fix RENAME TO project_secrets");
  db.run("PRAGMA foreign_keys = ON");
}

// --- schema (versioned: applied once, in one transaction) ---
// Bump when createSchema() gains a table, column or index. An existing
// database then applies the DDL once and records it in PRAGMA user_version,
// so every later start pays a single PRAGMA read instead of ~30 statements.
export const SCHEMA_VERSION = 8;
const schemaVersion = db.query<{ user_version: number }, []>("PRAGMA user_version")
  .get()?.user_version ?? 0;

let addedNote = false; // set by createSchema(): the secrets.note column was new

function createSchema(): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      image TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'creating',   -- creating|running|stopped|error|destroyed
      source_path TEXT NOT NULL,
      source_branch TEXT,
      base_sha TEXT,
      last_synced_sha TEXT,
      apps TEXT NOT NULL DEFAULT '[]',
      optional_apps TEXT NOT NULL DEFAULT '[]', -- optional apps chosen for the VM (core/apps.ts)
      git_remote TEXT,                          -- optional external git remote (origin)
      git_token_enc TEXT,                       -- encrypted access token for git_remote
      error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  // add git columns to a pre-git projects table
  // sync_path: a local folder connected after the fact to a project that was
  // created from a git URL (source_path ''), so its work can be synced back. Kept
  // apart from source_path, which is what a Rebuild recreates the VM from.
  for (const [col, ddl] of [["git_remote", "git_remote TEXT"], ["git_token_enc", "git_token_enc TEXT"], ["sync_path", "sync_path TEXT"],
    // memory_mb: the VM's memory, per project (NULL on rows from before it was
    // recorded — those VMs were created with whatever the default was then)
    ["memory_mb", "memory_mb INTEGER"],
    // cpus: the VM's vCPUs, per project (NULL on older rows; the driver's own
    // configuration is used then, or the default at the next create/rebuild)
    ["cpus", "cpus INTEGER"],
    // branch: the branch the VM had checked out when last seen (NULL: never asked)
    ["branch", "branch TEXT"],
    // net_cutoff: 1 = the proxy refuses every request from this VM (one-click "internet off")
    ["net_cutoff", "net_cutoff INTEGER NOT NULL DEFAULT 0"],
    // history_mounted: 1 = the VM was created with the project's agent history
    // mounted (research/13, A2); 0 = an older VM that keeps it on its own disk
    ["history_mounted", "history_mounted INTEGER NOT NULL DEFAULT 0"],
    // history_key: the folder under agents/history that holds this project's
    // history. NULL = its own id (new projects, research/19). A pre-v0.9 row
    // keeps its old project-name folder until the VM is next rebuilt or
    // destroyed, when core/history.ts moves it to the id.
    ["history_key", "history_key TEXT"],
    // empty: 1 = created with neither a folder nor a git remote — the VM starts
    // with an empty workdir and repositories are cloned into it from the terminal
    ["empty", "empty INTEGER NOT NULL DEFAULT 0"],
    // optional_apps: catalog apps (core/apps.ts) chosen at create or installed
    // later; a Rebuild installs them again into the fresh VM
    ["optional_apps", "optional_apps TEXT NOT NULL DEFAULT '[]'"],
    // ws_egress_until: epoch ms of a project's outbound-WebSocket grant (NULL = off;
    // core/net/wsgrant.ts). Absolute, capped, and set from the host only.
    ["ws_egress_until", "ws_egress_until INTEGER"],
    // browser notification overrides per project (NULL = inherit the app-wide
    // default; core/notifications.ts): 1 = on, 0 = off/muted
    ["notify_enabled", "notify_enabled INTEGER"],
    ["notify_sound", "notify_sound INTEGER"],
    // last_used_at: when the project last had terminal input or an editor
    // workdir/code change; drives the optional last-used project list order
    ["last_used_at", "last_used_at TEXT"]]) {
    const has = db.query<{ name: string }, []>("PRAGMA table_info(projects)").all().some((c) => c.name === col);
    if (!has) db.run(`ALTER TABLE projects ADD COLUMN ${ddl}`);
  }
  // name uniqueness applies only to live projects — destroyed rows stay as history
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS projects_active_name
          ON projects(name) WHERE state != 'destroyed'`);

  // secrets: the vault's items (docs/research/12). The table keeps its old name
  // so placeholders, bindings and header rules keep pointing at it. Which
  // projects may use an item is project_secrets. secrets.project_id is from
  // before the vault (a project-specific secret) — migrateToVault() empties it.
  db.run(`
    CREATE TABLE IF NOT EXISTS secrets (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id),
      name TEXT NOT NULL,
      value_enc TEXT NOT NULL,
      note TEXT,
      managed_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  db.run(`
    CREATE TABLE IF NOT EXISTS project_secrets (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',   -- pending|injected|stale
      PRIMARY KEY (project_id, secret_id)
    )`);
  // delivery: how an item reaches a VM (docs/research/11, 12).
  //   proxy  the VM gets a placeholder; the egress proxy swaps in the real value
  //          on requests to the item's bindings, so it never enters the VM
  //   fetch  nothing in the VM; fetched at runtime (`in_env`: also written to
  //          the env file, as every secret was before the vault)
  //   env    before the vault: the real value in the env file → fetch + in_env
  // kind: variable (value shown in the UI) | secret (hidden until revealed)
  // value_type: string | number | json
  // ask_on_fetch: a fetch waits for the owner's approval
  // swap_url / swap_body: a proxy item is swapped in the URL / the request body
  //   too, not only in headers (docs/research/12, V3–V4)
  for (const [col, ddl] of [
    ["delivery", "delivery TEXT NOT NULL DEFAULT 'env'"],
    ["kind", "kind TEXT NOT NULL DEFAULT 'secret'"],
    ["value_type", "value_type TEXT NOT NULL DEFAULT 'string'"],
    ["in_env", "in_env INTEGER NOT NULL DEFAULT 0"],
    ["ask_on_fetch", "ask_on_fetch INTEGER NOT NULL DEFAULT 1"],
    ["updated_at", "updated_at TEXT"],
    ["swap_url", "swap_url INTEGER NOT NULL DEFAULT 0"],
    ["swap_body", "swap_body INTEGER NOT NULL DEFAULT 0"],
    ["note", "note TEXT"],
    ["managed_by", "managed_by TEXT"],
  ]) {
    const has = db.query<{ name: string }, []>("PRAGMA table_info(secrets)").all().some((c) => c.name === col);
    if (!has) {
      db.run(`ALTER TABLE secrets ADD COLUMN ${ddl}`);
      if (col === "note") addedNote = true;
    }
  }

  // One placeholder per (project, proxy secret), stable across restarts and
  // rebuilds, different in every VM — a placeholder copied out of one VM is
  // worthless from another. No cascade from projects: project rows are soft-
  // deleted, so purgeProjectVault clears these explicitly.
  db.run(`
    CREATE TABLE IF NOT EXISTS secret_placeholders (
      project_id TEXT NOT NULL REFERENCES projects(id),
      secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      placeholder TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, secret_id)
    )`);
  // Where a proxy secret's real value may be sent. Matched like net_rules:
  // host exact or *.suffix (never a bare *), optional path (exact | prefix*),
  // method and header name. expires_at drives time-boxed approvals.
  db.run(`
    CREATE TABLE IF NOT EXISTS secret_bindings (
      id TEXT PRIMARY KEY,
      secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      host TEXT NOT NULL,
      path TEXT,                                 -- exact | prefix* | NULL = any
      method TEXT,                               -- GET/POST/... | NULL = any
      header TEXT,                               -- lowercased | NULL = any header
      expires_at TEXT,                           -- ISO 8601 | NULL = permanent
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  db.run("CREATE INDEX IF NOT EXISTS secret_bindings_secret ON secret_bindings(secret_id)");
  // A project may fetch a vault item at runtime without being asked again
  // (docs/research/12, V6): made by an approval answered with a window or
  // "always". expires_at NULL = until revoked. No cascade from projects (rows
  // are soft-deleted): purgeProjectVault clears these.
  db.run(`
    CREATE TABLE IF NOT EXISTS vault_fetch_grants (
      project_id TEXT NOT NULL REFERENCES projects(id),
      secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, secret_id)
    )`);
  db.run(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
  db.run(`
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT,
      type TEXT NOT NULL,
      detail TEXT,
      at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  db.run("CREATE INDEX IF NOT EXISTS events_project_id ON events(project_id, id)");
  db.run("CREATE INDEX IF NOT EXISTS events_at ON events(at)");

  // --- network proxy rules ---
  // Egress firewall for the per-project proxy. scope 'global' (project_id NULL)
  // applies to every VM; scope 'project' applies to one. Block beats allow; with
  // no matching rule the request is held for interactive approval (block-by-
  // default). expires_at drives the timed "allow for N minutes" approvals.
  db.run(`
    CREATE TABLE IF NOT EXISTS net_rules (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,                       -- global | project
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      action TEXT NOT NULL,                      -- allow | block
      host TEXT NOT NULL,                        -- exact | *.suffix | *
      path TEXT,                                 -- glob prefix (foo*) | NULL = any
      method TEXT,                               -- GET/POST/... | NULL = any
      protocol TEXT NOT NULL DEFAULT 'http',     -- http | ws | any (blocks always match)
      expires_at TEXT,                           -- ISO 8601 | NULL = permanent
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  db.run("CREATE INDEX IF NOT EXISTS net_rules_lookup ON net_rules(scope, project_id)");
  // add protocol to a pre-WebSocket net_rules table; existing allows stay HTTP
  // (the restriction we want), existing blocks become "any" (a deny written
  // before sockets existed meant nothing to that host).
  {
    const has = db.query<{ name: string }, []>("PRAGMA table_info(net_rules)").all()
      .some((c) => c.name === "protocol");
    if (!has) {
      db.run("ALTER TABLE net_rules ADD COLUMN protocol TEXT NOT NULL DEFAULT 'http'");
      db.run("UPDATE net_rules SET protocol='any' WHERE action='block'");
    }
  }

  // Header rewrites applied to matching requests/responses as they pass through.
  // A 'set' value is either a literal (`value`) or resolved at proxy time from a
  // secret (`value_secret_id`) — so a real token can be injected per-host without
  // ever living inside the VM. No FK on value_secret_id: a dangling reference just
  // resolves to "skip" rather than blocking the secret's deletion.
  db.run(`
    CREATE TABLE IF NOT EXISTS net_header_rules (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,                       -- global | project
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      host TEXT NOT NULL,
      direction TEXT NOT NULL,                   -- request | response
      op TEXT NOT NULL,                          -- set | remove
      header TEXT NOT NULL,
      value TEXT,                                -- literal value for 'set'
      value_secret_id TEXT,                      -- resolve value from this secret instead
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  db.run("CREATE INDEX IF NOT EXISTS net_header_rules_lookup ON net_header_rules(scope, project_id)");
  // add value_secret_id to a pre-secret-value net_header_rules table
  {
    const has = db.query<{ name: string }, []>("PRAGMA table_info(net_header_rules)").all()
      .some((c) => c.name === "value_secret_id");
    if (!has) db.run("ALTER TABLE net_header_rules ADD COLUMN value_secret_id TEXT");
  }

  // Every request a VM made through the proxy (what the Network panel's Activity
  // shows), kept for config.netLogDays and pruned hourly (net/events.ts). Names
  // of secrets only — never values; paths can hold a placeholder, never a real one.
  db.run(`
    CREATE TABLE IF NOT EXISTS net_requests (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      rid TEXT NOT NULL,                         -- the live feed's id for the row
      project_id TEXT NOT NULL,
      ts INTEGER NOT NULL,                       -- ms since epoch, when the request arrived
      method TEXT NOT NULL,
      scheme TEXT NOT NULL,
      host TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER,
      decision TEXT NOT NULL,                    -- allowed | blocked
      rule_id TEXT,
      req_bytes INTEGER NOT NULL DEFAULT 0,
      resp_bytes INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      credentials TEXT,                          -- JSON array of secret names swapped in
      redacted TEXT,                             -- JSON array of secret names scrubbed from the response
      credential_in_url TEXT,                    -- JSON array of secret names whose placeholder was in the URL
      protocol TEXT,                             -- http | ws (NULL on old rows)
      url_fp TEXT,                               -- keyed fingerprint of a redacted WS URL
      url_secret_params TEXT                     -- JSON array of names that looked credential-like
    )`);
  for (const [col, ddl] of [
    ["protocol", "protocol TEXT"],
    ["url_fp", "url_fp TEXT"],
    ["url_secret_params", "url_secret_params TEXT"],
  ] as const) {
    const has = db.query<{ name: string }, []>("PRAGMA table_info(net_requests)").all()
      .some((c) => c.name === col);
    if (!has) db.run(`ALTER TABLE net_requests ADD COLUMN ${ddl}`);
  }
  db.run("CREATE INDEX IF NOT EXISTS net_requests_project_ts ON net_requests(project_id, ts)");
  db.run("CREATE INDEX IF NOT EXISTS net_requests_ts ON net_requests(ts)");

  // Sampled CPU/memory/disk/network for the detail view's long-range graphs.
  // Written while a VM runs (the supervisor samples every 30 s, and a detail
  // page's live poll can add finer samples); pruned to a little over 12 hours.
  db.run(`
    CREATE TABLE IF NOT EXISTS resource_samples (
      project_id TEXT NOT NULL,
      ts INTEGER NOT NULL,                       -- ms since epoch
      cpu_percent REAL,
      memory_used INTEGER,
      memory_limit INTEGER,
      disk_used INTEGER,
      disk_total INTEGER,
      net_rx INTEGER,                            -- cumulative counters
      net_tx INTEGER,
      PRIMARY KEY (project_id, ts)
    )`);
  db.run("CREATE INDEX IF NOT EXISTS resource_samples_project_ts ON resource_samples(project_id, ts)");
  // the (project_id, ts) index is the primary key already; the prune walks by ts
  db.run("DROP INDEX IF EXISTS resource_samples_project_ts");
  db.run("CREATE INDEX IF NOT EXISTS resource_samples_ts ON resource_samples(ts)");

  // Inbound port forwards: a listener on the supervisor host (host_port) piped to
  // a port inside one project's VM (guest_port). host_port is unique across all
  // projects — it is a real socket on this machine.
  db.run(`
    CREATE TABLE IF NOT EXISTS port_forwards (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      host_port INTEGER NOT NULL UNIQUE,
      guest_port INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  // access: 'signin' = HTTP, only for a browser signed in to sadbox (net/forwards.ts);
  // 'open' = raw TCP for anyone who reaches the port. Forwards made before this
  // were open; they move behind sign-in.
  {
    const has = db.query<{ name: string }, []>("PRAGMA table_info(port_forwards)").all()
      .some((c) => c.name === "access");
    if (!has) db.run("ALTER TABLE port_forwards ADD COLUMN access TEXT NOT NULL DEFAULT 'signin'");
  }
  // Named routes: <name>.<route domain> → a port inside one project's VM, served
  // by the one routes listener (net/routes.ts). Unlike a port forward this has no
  // host port of its own; Caddy (or a wildcard DNS record) sends every
  // <name>.<domain> request to that listener. Names are DNS labels and unique
  // across all projects.
  db.run(`
    CREATE TABLE IF NOT EXISTS named_routes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      guest_port INTEGER NOT NULL,
      access TEXT NOT NULL DEFAULT 'signin',      -- signin | open
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`);
  db.run("CREATE INDEX IF NOT EXISTS named_routes_project ON named_routes(project_id)");

  // A browser's pass to one sign-in forward, handed out by a signed-in session of
  // the web UI and ending with it (core/auth.ts). Only hashes are stored.
  db.run(`
    CREATE TABLE IF NOT EXISTS forward_sessions (
      token_hash TEXT PRIMARY KEY,
      forward_id TEXT NOT NULL,
      session_hash TEXT,                         -- the UI session it came from (NULL with sign-in off)
      expires_at INTEGER NOT NULL                -- ms since epoch
    )`);

  // Agent logins kept by the supervisor (core/logins.ts, research/13 A4 / A7):
  // one per tool and provider, for every project. 'api' logins (an API key) are
  // copied into VMs; an 'oauth' login (Claude) never is — sadbox holds the real
  // tokens and refreshes them, VMs hold placeholders the proxy swaps.
  db.run(`
    CREATE TABLE IF NOT EXISTS agent_logins (
      tool TEXT NOT NULL,                        -- claude | omp | opencode
      provider TEXT NOT NULL,                    -- the tool's name for whose login it is (deepseek, claude.ai, …)
      kind TEXT NOT NULL,                        -- api | oauth
      data_enc TEXT NOT NULL,                    -- the login itself (JSON), encrypted
      from_project TEXT,                         -- name of the project it was captured from
      captured_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at INTEGER,                        -- oauth: when the access token runs out (ms)
      refreshed_at INTEGER,                      -- oauth: last refresh by sadbox (ms)
      status TEXT,                               -- null = usable; otherwise why not
      PRIMARY KEY (tool, provider)
    )`);
  // A project's placeholders for an oauth login (stable across refreshes).
  db.run(`
    CREATE TABLE IF NOT EXISTS login_placeholders (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      tool TEXT NOT NULL,
      provider TEXT NOT NULL,
      field TEXT NOT NULL,                       -- access | refresh
      placeholder TEXT NOT NULL UNIQUE,
      PRIMARY KEY (project_id, tool, provider, field)
    )`);
  // What sadbox last saw (or put) in a VM for an api login: a VM whose login
  // differs from this has logged in anew, and its login becomes the one kept.
  db.run(`
    CREATE TABLE IF NOT EXISTS login_seen (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      tool TEXT NOT NULL,
      provider TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (project_id, tool, provider)
    )`);
  // User-level agent preferences (core/agentsettings.ts) shared by every VM:
  // one row per tool and preference file, plus what sadbox last saw or put in
  // each VM so a VM still holding the old value does not bring it back.
  db.run(`
    CREATE TABLE IF NOT EXISTS agent_settings (
      tool TEXT NOT NULL,                        -- claude | omp | opencode
      file TEXT NOT NULL,                        -- settings.json, config.yml, cli.json, …
      data TEXT NOT NULL,                        -- cleaned JSON or YAML text
      hash TEXT NOT NULL,
      from_project TEXT,                         -- name of the project it was captured from
      captured_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (tool, file)
    )`);
  db.run(`
    CREATE TABLE IF NOT EXISTS settings_seen (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      tool TEXT NOT NULL,
      file TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (project_id, tool, file)
    )`);

  // Project links (see net/links.ts): from_project may reach `port` inside
  // to_project's VM, as <to-name>.sadbox.internal:<port> — one way, one port.
  db.run(`
    CREATE TABLE IF NOT EXISTS project_links (
      id TEXT PRIMARY KEY,
      from_project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      to_project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      port INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (from_project, to_project, port)
    )`);

  // Browser sessions (see core/auth.ts). Only a hash of each token is stored.
  db.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL                -- ms since epoch
    )`);

  // Checkpoint metadata for the workdir archives (core/backups.ts): a label,
  // why the copy was made, and whether retention must keep it. Archives made
  // before this table have no row and show as legacy checkpoints.
  db.run(`
    CREATE TABLE IF NOT EXISTS workdir_checkpoints (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      file TEXT NOT NULL,
      label TEXT,
      trigger TEXT NOT NULL DEFAULT 'legacy',
      pinned INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, file)
    )`);

  // Lookup indexes for the hot read paths (vault view, projects list, proxy
  // credential swap): without them these scan the whole table (Q-08).
  for (const [name, on] of [
    ["project_secrets_secret", "project_secrets(secret_id)"],
    ["secret_placeholders_secret", "secret_placeholders(secret_id)"],
    ["vault_fetch_grants_secret", "vault_fetch_grants(secret_id)"],
    ["port_forwards_project", "port_forwards(project_id)"],
    ["forward_sessions_forward", "forward_sessions(forward_id)"],
    ["project_links_to", "project_links(to_project)"],
    ["net_requests_project_host", "net_requests(project_id, host, ts)"],
  ] as const) {
    db.run(`CREATE INDEX IF NOT EXISTS ${name} ON ${on}`);
  }
}

if (schemaVersion < SCHEMA_VERSION) {
  db.transaction(() => {
    createSchema();
    // Version 3 keys agent history by project id instead of project name: a
    // store can only ever be mounted into the one VM that owns the id. Rows
    // whose VM already has a name-keyed store mounted keep that key until the
    // VM is rebuilt or destroyed — renaming it under a running VM would break
    // the mounts its backend recorded at create. core/history.ts adopts it then.
    if (schemaVersion < 3) {
      db.run("UPDATE projects SET history_key = name WHERE history_mounted = 1 AND history_key IS NULL");
    }
    db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  })();
}

// Data migrations below stay idempotent and run on every start: a row written
// by an older binary (a downgrade) still has to be brought forward.
/** Secrets → vault items (docs/research/12, V9). Idempotent, run at every start.
 *  An env secret becomes a fetch item still written to the env file, with no
 *  approval, so nothing using it breaks. A project-specific secret becomes an
 *  item its project has access to — and, as before, wins over an assigned
 *  global of the same name, which that project loses access to. Names are
 *  unique per project now, not across the vault. */
export function migrateToVault(): void {
  db.transaction(() => {
    db.run("DROP INDEX IF EXISTS secrets_global_name");
    db.run("DROP INDEX IF EXISTS secrets_project_name");
    db.run("UPDATE secrets SET delivery = 'fetch', in_env = 1, ask_on_fetch = 0 WHERE delivery = 'env'");
    db.run(`DELETE FROM project_secrets WHERE EXISTS (
              SELECT 1 FROM secrets g JOIN secrets own ON own.name = g.name AND own.id != g.id
              WHERE g.id = project_secrets.secret_id AND own.project_id = project_secrets.project_id)`);
    db.run(`INSERT OR IGNORE INTO project_secrets (project_id, secret_id, status)
            SELECT project_id, id, 'injected' FROM secrets WHERE project_id IS NOT NULL`);
    db.run("UPDATE secrets SET project_id = NULL WHERE project_id IS NOT NULL");
  })();
}
migrateToVault();
// First run with `note`: label existing git-token items with the one project
// they belong to, so duplicates made before notes existed are told apart (and
// the label survives that project being destroyed). Only once, so clearing a
// note later is not undone.
if (addedNote) {
  db.run(`UPDATE secrets SET note = 'for ' || (
            SELECT p.name FROM project_secrets ps JOIN projects p ON p.id = ps.project_id
            WHERE ps.secret_id = secrets.id LIMIT 1)
          WHERE note IS NULL
            AND name IN ('GITHUB_TOKEN', 'GITLAB_TOKEN', 'GIT_TOKEN')
            AND (SELECT COUNT(*) FROM project_secrets ps WHERE ps.secret_id = secrets.id) = 1`);
}
export function logEvent(projectId: string | null, type: string, detail = "") {
  db.query("INSERT INTO events (project_id, type, detail) VALUES (?, ?, ?)").run(
    projectId, type, detail,
  );
}

/** Many events in one transaction: a verbose create used to commit (fsync) once
 *  per line. Callers keep their own per-line trimming/redaction. */
export function logEvents(projectId: string | null, rows: [type: string, detail: string][]): void {
  if (!rows.length) return;
  const insert = db.query("INSERT INTO events (project_id, type, detail) VALUES (?, ?, ?)");
  db.transaction(() => { for (const [type, detail] of rows) insert.run(projectId, type, detail); })();
}

/** Drop the oldest events in chunks (one unbounded DELETE takes a write lock
 *  for a long time). Bounded per call so startup and the hourly tick stay short. */
export function pruneEvents(days = config.eventsDays, now = Date.now()): number {
  const cutoff = new Date(now - days * 86_400_000).toISOString().replace("T", " ").slice(0, 19);
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const n = db.query(
      "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE at < ? LIMIT 1000)",
    ).run(cutoff).changes;
    total += n;
    if (n < 1000) break;
  }
  return total;
}

let eventsRetention: ReturnType<typeof setInterval> | null = null;
/** Prune old progress events now, then hourly. */
export function startEventRetention(): void {
  if (eventsRetention) return;
  const run = () => {
    try {
      const n = pruneEvents();
      if (n) console.log(`event log: pruned ${n} row(s) older than ${config.eventsDays} days`);
    } catch (e) { console.error(`⚠ event log prune: ${(e as Error).message}`); }
  };
  run();
  eventsRetention = setInterval(run, 3_600_000);
  eventsRetention.unref?.();
}
