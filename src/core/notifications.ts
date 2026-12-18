// Browser notification preferences. The app-wide settings are the defaults;
// each project can inherit them or override notifications / sound on its own
// detail page. Delivery is done by the browser (web/notifications.js), which
// reads these values from the API and listens to the global approval stream.
import { db } from "../db";
import { getSettings } from "./settings";

export interface NotificationDefaults {
  enabled: boolean;
  sound: boolean;
}

export interface NotificationOverrides {
  enabled: boolean | null; // null = inherit the app-wide default
  sound: boolean | null;
}

export interface ProjectNotifications {
  enabled: boolean;   // effective value
  sound: boolean;     // effective value
  overrides: NotificationOverrides;
}

export interface NotificationsConfig {
  defaults: NotificationDefaults;
  projects: Record<string, ProjectNotifications>;
}

export interface ProjectNotificationsView {
  defaults: NotificationDefaults;
  project: ProjectNotifications;
}

export function notificationDefaults(): NotificationDefaults {
  const s = getSettings();
  return { enabled: s.notificationsEnabled, sound: s.notificationSound };
}

function overrideFromDb(v: number | null | undefined): boolean | null {
  if (v == null) return null;
  return v !== 0;
}

function resolve(overrides: NotificationOverrides, defaults: NotificationDefaults): ProjectNotifications {
  return {
    enabled: overrides.enabled ?? defaults.enabled,
    sound: overrides.sound ?? defaults.sound,
    overrides,
  };
}

interface ProjectNotifyRow {
  notify_enabled: number | null;
  notify_sound: number | null;
}

function readOverrides(projectId: string): NotificationOverrides | null {
  const row = db.query<ProjectNotifyRow, [string]>(
    "SELECT notify_enabled, notify_sound FROM projects WHERE id = ? AND state != 'destroyed'",
  ).get(projectId);
  if (!row) return null;
  return {
    enabled: overrideFromDb(row.notify_enabled),
    sound: overrideFromDb(row.notify_sound),
  };
}

export function projectNotifications(projectId: string): ProjectNotifications | null {
  const overrides = readOverrides(projectId);
  if (!overrides) return null;
  return resolve(overrides, notificationDefaults());
}

export function projectNotificationsView(projectId: string): ProjectNotificationsView | null {
  const overrides = readOverrides(projectId);
  if (!overrides) return null;
  const defaults = notificationDefaults();
  return { defaults, project: resolve(overrides, defaults) };
}

export function notificationsConfig(): NotificationsConfig {
  const defaults = notificationDefaults();
  const rows = db.query<{ id: string } & ProjectNotifyRow, []>(
    "SELECT id, notify_enabled, notify_sound FROM projects WHERE state != 'destroyed'",
  ).all();
  const projects: Record<string, ProjectNotifications> = {};
  for (const r of rows) {
    projects[r.id] = resolve({
      enabled: overrideFromDb(r.notify_enabled),
      sound: overrideFromDb(r.notify_sound),
    }, defaults);
  }
  return { defaults, projects };
}

function parseOverride(value: unknown, field: string): boolean | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  throw new Error(`${field} must be true, false or null`);
}

/** Update a project's overrides. Omitted fields stay as they are; null clears
 *  an override so the project follows the app-wide setting again. */
export function setProjectNotifications(
  projectId: string,
  patch: { enabled?: unknown; sound?: unknown },
): ProjectNotifications {
  const current = readOverrides(projectId);
  if (!current) throw new Error("project not found");
  const enabled = parseOverride(patch.enabled, "enabled");
  const sound = parseOverride(patch.sound, "sound");
  const next: NotificationOverrides = {
    enabled: enabled === undefined ? current.enabled : enabled,
    sound: sound === undefined ? current.sound : sound,
  };
  db.query("UPDATE projects SET notify_enabled = ?, notify_sound = ? WHERE id = ?").run(
    next.enabled == null ? null : next.enabled ? 1 : 0,
    next.sound == null ? null : next.sound ? 1 : 0,
    projectId,
  );
  return resolve(next, notificationDefaults());
}
