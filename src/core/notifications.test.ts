import { afterEach, describe, expect, test } from "bun:test";
import { db } from "../db";
import { makeProject } from "../../test/helpers";
import { updateSettings } from "./settings";
import { notificationsConfig, projectNotificationsView, setProjectNotifications } from "./notifications";

const reset = () => {
  updateSettings({ notificationsEnabled: true, notificationSound: true });
};

afterEach(() => {
  reset();
  db.run("UPDATE projects SET notify_enabled = NULL, notify_sound = NULL WHERE id IN ('notif-core-a', 'notif-core-b')");
  db.run("DELETE FROM projects WHERE id IN ('notif-core-a', 'notif-core-b')");
});

describe("browser notification preferences", () => {
  test("inherits the app-wide defaults, and overrides each field independently", () => {
    makeProject("notif-core-a");
    makeProject("notif-core-b");
    updateSettings({ notificationsEnabled: false, notificationSound: true });

    const inherited = projectNotificationsView("notif-core-a");
    expect(inherited).toMatchObject({
      defaults: { enabled: false, sound: true },
      project: { enabled: false, sound: true, overrides: { enabled: null, sound: null } },
    });

    const overridden = setProjectNotifications("notif-core-a", { enabled: true });
    expect(overridden).toMatchObject({ enabled: true, sound: true, overrides: { enabled: true, sound: null } });

    const muted = setProjectNotifications("notif-core-a", { sound: false });
    expect(muted).toMatchObject({ enabled: true, sound: false, overrides: { enabled: true, sound: false } });

    const cfg = notificationsConfig();
    expect(cfg.defaults).toEqual({ enabled: false, sound: true });
    expect(cfg.projects["notif-core-a"]).toMatchObject({ enabled: true, sound: false });
    expect(cfg.projects["notif-core-b"]).toMatchObject({ enabled: false, sound: true });

    // null clears an override, so the project follows the app setting again
    const back = setProjectNotifications("notif-core-a", { enabled: null, sound: null });
    expect(back).toMatchObject({ enabled: false, sound: true, overrides: { enabled: null, sound: null } });
  });

  test("rejects bad values and unknown projects", () => {
    makeProject("notif-core-a");
    expect(() => setProjectNotifications("notif-core-a", { enabled: "yes" })).toThrow(/true, false or null/);
    expect(() => setProjectNotifications("notif-core-a", { sound: 1 })).toThrow(/true, false or null/);
    expect(() => setProjectNotifications("no-such-project", { enabled: true })).toThrow(/project not found/);
  });
});
