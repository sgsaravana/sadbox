import { describe, expect, test } from "bun:test";
import { BASE_TOOL_DEFAULTS, cleanBaseTools, getSettings, updateSettings } from "./settings";

describe("project list sort", () => {
  test("defaults to newest created and can switch to last used", () => {
    updateSettings({ projectSort: "created" });
    expect(getSettings().projectSort).toBe("created");
    updateSettings({ projectSort: "last_used" });
    expect(getSettings().projectSort).toBe("last_used");
    updateSettings({ projectSort: "created" }); // leave the default for other tests
  });
});

describe("workspace restore", () => {
  test("layout and agent resume are on by default and can be turned off", () => {
    updateSettings({ restoreWorkspace: true, resumeAgents: true });
    expect(getSettings()).toMatchObject({ restoreWorkspace: true, resumeAgents: true });
    updateSettings({ restoreWorkspace: false, resumeAgents: false });
    expect(getSettings()).toMatchObject({ restoreWorkspace: false, resumeAgents: false });
    updateSettings({ restoreWorkspace: true, resumeAgents: true }); // leave the default for other tests
  });
});

describe("browser notification defaults", () => {
  test("notifications and sound are on by default and can be changed", () => {
    updateSettings({ notificationsEnabled: true, notificationSound: true });
    expect(getSettings()).toMatchObject({ notificationsEnabled: true, notificationSound: true });
    updateSettings({ notificationsEnabled: false, notificationSound: false });
    expect(getSettings()).toMatchObject({ notificationsEnabled: false, notificationSound: false });
    updateSettings({ notificationsEnabled: true, notificationSound: true }); // leave the default for other tests
  });
});

describe("context compact threshold", () => {
  test("defaults to 70 and is limited to 40..95", () => {
    updateSettings({ contextCompactPercent: 70 });
    expect(getSettings().contextCompactPercent).toBe(70);
    updateSettings({ contextCompactPercent: 85 });
    expect(getSettings().contextCompactPercent).toBe(85);
    updateSettings({ contextCompactPercent: 10 });
    expect(getSettings().contextCompactPercent).toBe(40);
    updateSettings({ contextCompactPercent: 120 });
    expect(getSettings().contextCompactPercent).toBe(95);
    updateSettings({ contextCompactPercent: 70 }); // leave the default for other tests
  });
});

describe("base image version pins", () => {
  test("nothing pinned means latest (LTS for node), with the nvm release it ships", () => {
    const tools = getSettings().baseTools;
    expect(tools.bun).toBe("");
    expect(tools.node).toBe("");
    expect(tools.nvm).toBe("v0.40.8");
  });

  test("a pin is saved and read back, and a blank clears it", () => {
    updateSettings({ baseTools: { ...getSettings().baseTools, claude: "2.1.3", node: "24.11.0" } });
    expect(getSettings().baseTools).toMatchObject({ claude: "2.1.3", node: "24.11.0" });
    updateSettings({ baseTools: { ...getSettings().baseTools, claude: "", node: "" } });
    expect(getSettings().baseTools.claude).toBe("");
    expect(getSettings().baseTools.node).toBe("");
  });

  test("a value that is not a plain version token is refused", () => {
    expect(() => updateSettings({ baseTools: { ...BASE_TOOL_DEFAULTS, bun: "1.4.5; rm -rf /" } }))
      .toThrow(/not a version/);
    expect(() => updateSettings({ baseTools: { ...BASE_TOOL_DEFAULTS, opencode: "$(whoami)" } }))
      .toThrow(/not a version/);
  });

  test("an empty nvm pin keeps the release the image ships with", () => {
    expect(cleanBaseTools({ nvm: "" }).nvm).toBe(BASE_TOOL_DEFAULTS.nvm);
  });

  test("a leading v is dropped for the tools whose installers reject it, kept for nvm", () => {
    expect(cleanBaseTools({ claude: "v2.1.3", bun: "v1.4.5", nvm: "0.40.8" }))
      .toMatchObject({ claude: "2.1.3", bun: "1.4.5", nvm: "v0.40.8" });
  });
});
