// Covers issue: `update` exited 0 on a marketplace-only install because
// resolution only looked at node_modules + CLAUDE_PLUGIN_ROOT.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CFG = { packageName: "@scope/thing", pluginName: "thing", configFile: "thing.json" };
const tmp = () => mkdtempSync(join(tmpdir(), "cpr-"));
const write = (p, o) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, JSON.stringify(o)); };

// homedir() reads $HOME on POSIX — set it before importing so marketplaceInstall
// reads a fixture instead of the real ~/.claude.
const home = tmp();
process.env.HOME = home;
delete process.env.CLAUDE_PLUGIN_ROOT;
const { resolveInstall, hookRegistration } = await import("../dist/index.js");

test("nothing installed resolves to null", () => {
  assert.equal(resolveInstall(tmp(), CFG), null);
});

test("npm project dep wins and is npm-updatable", () => {
  const root = tmp();
  write(join(root, "node_modules/@scope/thing/package.json"), { version: "1.2.3" });
  assert.deepEqual(resolveInstall(root, CFG), {
    version: "1.2.3", kind: "project", path: join(root, "node_modules/@scope/thing"),
  });
});

test("marketplace install is found, prefers this project's scope", () => {
  const root = tmp();
  write(join(home, ".claude/plugins/installed_plugins.json"), {
    plugins: {
      "thing@some-marketplace": [
        { scope: "user", version: "2.0.0", installPath: "/cache/2.0.0" },
        { scope: "project", projectPath: root, version: "2.4.1", installPath: "/cache/2.4.1" },
      ],
    },
  });
  assert.deepEqual(resolveInstall(root, CFG), {
    version: "2.4.1", kind: "plugin", path: "/cache/2.4.1",
  });
  // another project falls back to the user-scope entry
  assert.equal(resolveInstall(tmp(), CFG).version, "2.0.0");
});

test("a plugin's own hooks.json counts as registered", () => {
  const pkg = tmp();
  write(join(pkg, "hooks/hooks.json"), { SessionStart: [] });
  const install = { version: "2.4.1", kind: "plugin", path: pkg };
  assert.equal(hookRegistration(tmp(), "thing", install), "plugin hooks.json");
  assert.equal(hookRegistration(tmp(), "thing", null), null);
});
