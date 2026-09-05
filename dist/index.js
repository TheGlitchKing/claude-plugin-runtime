// src/index.ts
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "fs";
import { homedir } from "os";
import { dirname, join, relative, resolve } from "path";
import { spawnSync } from "child_process";
var VALID_POLICIES = ["auto", "nudge", "off"];
function envPrefixOf(cfg) {
  return cfg.envPrefix || cfg.pluginName.toUpperCase().replace(/-/g, "_");
}
function readJson(path, fallback = null) {
  try {
    const raw = readFileSync(path, "utf8");
    return raw.trim() ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}
function lstatSafe(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}
function isCi() {
  return ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI"].some(
    (k) => !!process.env[k]
  );
}
function compareVersions(a, b) {
  const pa = String(a).split(/[.-]/).map((p) => /^\d+$/.test(p) ? +p : p);
  const pb = String(b).split(/[.-]/).map((p) => /^\d+$/.test(p) ? +p : p);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}
function loadPolicy(projectRoot, cfg) {
  const prefix = envPrefixOf(cfg);
  const env = process.env[`${prefix}_UPDATE_POLICY`];
  if (env && VALID_POLICIES.includes(env)) return env;
  const path = join(projectRoot, ".claude", cfg.configFile);
  const fileCfg = readJson(path);
  const p = fileCfg?.updatePolicy;
  if (p && VALID_POLICIES.includes(p)) return p;
  return "nudge";
}
function setPolicy(projectRoot, cfg, policy) {
  if (!VALID_POLICIES.includes(policy)) {
    throw new Error(`Invalid policy: ${policy}. Valid: ${VALID_POLICIES.join(", ")}`);
  }
  const path = join(projectRoot, ".claude", cfg.configFile);
  const current = readJson(path) ?? {};
  current.updatePolicy = policy;
  writeJson(path, current);
  return path;
}
function marketplaceInstall(projectRoot, pluginName) {
  const db = readJson(
    join(homedir(), ".claude", "plugins", "installed_plugins.json")
  );
  const entries = Object.entries(db?.plugins ?? {}).filter(([k]) => k === pluginName || k.startsWith(`${pluginName}@`)).flatMap(([, v]) => Array.isArray(v) ? v : []);
  const here = resolve(projectRoot);
  const pick = entries.find((e) => e?.scope === "project" && e?.projectPath && resolve(e.projectPath) === here) ?? entries.find((e) => e?.scope === "user");
  if (!pick?.version) return null;
  return { version: pick.version, kind: "plugin", path: pick.installPath ?? "" };
}
function resolveInstall(projectRoot, cfg) {
  const localDir = join(projectRoot, "node_modules", ...cfg.packageName.split("/"));
  const pkg = readJson(join(localDir, "package.json"));
  if (pkg?.version) return { version: pkg.version, kind: "project", path: localDir };
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) {
    const ppkg = readJson(join(pluginRoot, "package.json"));
    if (ppkg?.version) return { version: ppkg.version, kind: "plugin", path: pluginRoot };
  }
  return marketplaceInstall(projectRoot, cfg.pluginName);
}
function installedVersion(projectRoot, cfg) {
  return resolveInstall(projectRoot, cfg)?.version ?? null;
}
function hookRegistration(projectRoot, pluginName, install) {
  if (settingsHasMatchingHook(readJson(join(projectRoot, ".claude", "settings.json")), pluginName))
    return ".claude/settings.json";
  if (settingsHasMatchingHook(readJson(join(homedir(), ".claude", "settings.json")), pluginName))
    return "~/.claude/settings.json";
  if (install?.kind === "plugin" && install.path && existsSync(join(install.path, "hooks", "hooks.json")))
    return "plugin hooks.json";
  return null;
}
async function fetchLatestVersion(packageName, cacheFile, opts = {}) {
  const ttl = opts.ttlMs ?? 6 * 60 * 60 * 1e3;
  const timeoutMs = opts.timeoutMs ?? 3e3;
  const cached = readJson(cacheFile);
  if (cached?.latest && typeof cached.checkedAt === "number" && Date.now() - cached.checkedAt < ttl) {
    return cached.latest;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://registry.npmjs.org/${packageName}/latest`, {
      signal: ctrl.signal,
      headers: { accept: "application/json" }
    });
    if (!res.ok) return null;
    const json = await res.json();
    const latest = json?.version;
    if (latest) {
      try {
        writeJson(cacheFile, { latest, checkedAt: Date.now() });
      } catch {
      }
    }
    return latest || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
function linkSkills(packageRoot, consumerRoot, skillsSubdir) {
  if (!skillsSubdir) return 0;
  const skillsSrcDir = join(packageRoot, skillsSubdir);
  if (!existsSync(skillsSrcDir)) return 0;
  const skillDirs = readdirSync(skillsSrcDir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.endsWith("-workspace")).map((d) => d.name);
  if (skillDirs.length === 0) return 0;
  const destDir = join(consumerRoot, ".claude", "skills");
  try {
    mkdirSync(destDir, { recursive: true });
  } catch (err) {
    console.warn(`[plugin-runtime] could not create ${destDir}: ${err.message}`);
    return 0;
  }
  let linked = 0;
  for (const name of skillDirs) {
    const src = join(skillsSrcDir, name);
    const dest = join(destDir, name);
    const rel = relative(dirname(dest), src);
    try {
      const st = lstatSafe(dest);
      if (st) {
        if (st.isSymbolicLink()) {
          if (readlinkSync(dest) === rel) {
            linked++;
            continue;
          }
          rmSync(dest, { force: true });
        } else {
          console.warn(`[plugin-runtime] skipping ${dest} \u2014 a non-symlink already exists there.`);
          continue;
        }
      }
      symlinkSync(rel, dest, "dir");
      linked++;
    } catch (err) {
      console.warn(`[plugin-runtime] could not link skill "${name}": ${err.message}`);
    }
  }
  return linked;
}
function pluginAlreadyHandling(pluginName) {
  const settings = readJson(
    join(homedir(), ".claude", "settings.json")
  );
  const enabled = settings?.enabledPlugins || {};
  return Object.keys(enabled).some(
    (k) => k.startsWith(`${pluginName}@`) && enabled[k] === true
  );
}
function settingsHasMatchingHook(settings, marker) {
  const groups = settings?.hooks?.SessionStart;
  if (!Array.isArray(groups)) return false;
  return groups.some(
    (g) => (g?.hooks || []).some(
      (h) => typeof h?.command === "string" && h.command.includes(marker)
    )
  );
}
function runPostinstall(opts) {
  const prefix = envPrefixOf(opts);
  const consumerRoot = process.env.INIT_CWD || process.cwd();
  if (resolve(consumerRoot) === resolve(opts.packageRoot)) return null;
  const linkedCount = process.env[`${prefix}_SKIP_LINK`] === "1" ? 0 : linkSkills(opts.packageRoot, consumerRoot, opts.skillsDir);
  if (process.env[`${prefix}_SKIP_LINK`] === "1") {
    console.log(`[${opts.pluginName}] ${prefix}_SKIP_LINK=1 \u2014 skipping skill linking.`);
  }
  const cfgPath = join(consumerRoot, ".claude", opts.configFile);
  let policy = "nudge";
  if (existsSync(cfgPath)) {
    const cur = readJson(cfgPath);
    policy = cur?.updatePolicy && VALID_POLICIES.includes(cur.updatePolicy) ? cur.updatePolicy : "nudge";
  } else {
    try {
      writeJson(cfgPath, { updatePolicy: "nudge" });
    } catch (err) {
      console.warn(`[${opts.pluginName}] could not write ${cfgPath}: ${err.message}`);
    }
  }
  let hook = "skipped-no-settings";
  if (process.env[`${prefix}_SKIP_HOOK_REGISTER`] === "1") {
    hook = "skipped-env";
  } else if (pluginAlreadyHandling(opts.pluginName)) {
    hook = "skipped-plugin";
  } else {
    const settingsPath = join(consumerRoot, ".claude", "settings.json");
    if (existsSync(settingsPath)) {
      const settings = readJson(settingsPath);
      if (!settings || typeof settings !== "object") {
        console.warn(`[${opts.pluginName}] could not parse ${settingsPath}; not registering hook.`);
        hook = "skipped-unparseable";
      } else if (settingsHasMatchingHook(settings, opts.pluginName)) {
        hook = "already";
      } else {
        settings.hooks ||= {};
        settings.hooks.SessionStart ||= [];
        settings.hooks.SessionStart.push({
          hooks: [{ type: "command", command: opts.hookCommand }]
        });
        try {
          writeJson(settingsPath, settings);
          hook = "registered";
        } catch (err) {
          console.warn(`[${opts.pluginName}] could not write ${settingsPath}: ${err.message}`);
          hook = "skipped-write-failed";
        }
      }
    }
  }
  const parts = [];
  if (linkedCount > 0) parts.push(`${linkedCount} skill(s) linked`);
  parts.push(`update mode = ${policy}`);
  if (hook === "registered") parts.push("hook registered");
  else if (hook === "already") parts.push("hook already registered");
  else if (hook === "skipped-plugin") parts.push("hook deferred to plugin");
  const summary = `[${opts.pluginName}] ${parts.join(", ")} (change via /${opts.pluginName}:policy)`;
  console.log(summary);
  return { linkedCount, policy, hook, summary };
}
function emitHookResponse(additionalContext) {
  const out = { hookSpecificOutput: { hookEventName: "SessionStart" } };
  if (additionalContext) out.hookSpecificOutput.additionalContext = additionalContext;
  process.stdout.write(JSON.stringify(out) + "\n");
}
function hasProjectRegisteredHook(projectRoot, marker) {
  const settings = readJson(join(projectRoot, ".claude", "settings.json"));
  return settingsHasMatchingHook(settings, marker);
}
function runAutoUpdate(packageName, projectRoot, timeoutMs) {
  const r = spawnSync("npm", ["update", packageName], {
    cwd: projectRoot,
    timeout: timeoutMs,
    stdio: "ignore"
  });
  return r.status === 0;
}
async function runSessionStart(opts) {
  const projectRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    process.chdir(projectRoot);
  } catch {
    emitHookResponse();
    return;
  }
  if (opts.reconcile) {
    try {
      await opts.reconcile(projectRoot);
    } catch (err) {
      process.stderr.write(`${opts.pluginName} hook: reconcile failed: ${err.message}
`);
    }
  }
  if (process.env.CLAUDE_PLUGIN_ROOT && hasProjectRegisteredHook(projectRoot, opts.pluginName)) {
    emitHookResponse();
    return;
  }
  if (isCi()) {
    emitHookResponse();
    return;
  }
  const policy = loadPolicy(projectRoot, opts);
  if (policy === "off") {
    emitHookResponse();
    return;
  }
  const current = installedVersion(projectRoot, opts);
  if (!current) {
    emitHookResponse();
    return;
  }
  const cacheFile = join(projectRoot, ".claude", `.${opts.pluginName}-update-cache.json`);
  const latest = await fetchLatestVersion(opts.packageName, cacheFile, {
    timeoutMs: opts.updateTimeoutMs,
    ttlMs: opts.cacheTtlMs
  });
  if (!latest || compareVersions(current, latest) >= 0) {
    emitHookResponse();
    return;
  }
  if (policy === "nudge") {
    emitHookResponse(
      `\u{1F4A1} ${opts.pluginName} v${current} \u2192 v${latest} available.
   Run /${opts.pluginName}:update to upgrade (or /${opts.pluginName}:policy auto for auto-update).`
    );
    return;
  }
  const ok = runAutoUpdate(opts.packageName, projectRoot, opts.autoUpdateTimeoutMs ?? 6e4);
  if (ok) {
    emitHookResponse(`\u2B06\uFE0F  ${opts.pluginName} v${current} \u2192 v${latest}`);
  } else {
    emitHookResponse(
      `\u{1F4A1} ${opts.pluginName} v${current} \u2192 v${latest} available (auto-update failed \u2014 run /${opts.pluginName}:update).`
    );
  }
}
function registerUpdateCommands(program, opts) {
  program.command("update").description(`Update ${opts.packageName} to the latest version (project-local install)`).action(async () => {
    const cwd = process.cwd();
    const install = resolveInstall(cwd, opts);
    if (!install) {
      console.error(`update failed: no managed install of ${opts.packageName} found.`);
      console.error("Looked in:");
      console.error(`  ${join(cwd, "node_modules", ...opts.packageName.split("/"), "package.json")}`);
      if (process.env.CLAUDE_PLUGIN_ROOT)
        console.error(`  ${join(process.env.CLAUDE_PLUGIN_ROOT, "package.json")}`);
      console.error(`  ${join(homedir(), ".claude", "plugins", "installed_plugins.json")}`);
      console.error(`
Install it with \`npm i -D ${opts.packageName}\`,`);
      console.error("or install the marketplace plugin with `/plugin` inside Claude Code.");
      process.exit(1);
    }
    if (install.kind === "plugin") {
      console.error(`${opts.pluginName} v${install.version} is installed as a Claude Code plugin:`);
      console.error(`  ${install.path || "(path unknown)"}`);
      console.error("\nnpm cannot update that copy. Update it with `/plugin` inside Claude Code,");
      console.error(`or add a project-local install with \`npm i -D ${opts.packageName}\`.`);
      process.exit(1);
    }
    const before = install.version;
    console.log(`Current: ${before}`);
    const r = spawnSync("npm", ["update", opts.packageName], { cwd, stdio: "inherit" });
    if (r.status !== 0) {
      console.error("npm update failed.");
      process.exit(r.status ?? 1);
    }
    const after = installedVersion(cwd, opts);
    console.log(`Now:     ${after ?? "(not installed)"}`);
    if (after && before && after !== before && opts.onAfterUpdate) opts.onAfterUpdate(cwd);
    process.exit(0);
  });
  program.command("policy [mode]").description(`Show or set the update policy (${VALID_POLICIES.join(" | ")})`).action((mode) => {
    const cwd = process.cwd();
    if (!mode) {
      console.log(`updatePolicy = ${loadPolicy(cwd, opts)} (./.claude/${opts.configFile})`);
      process.exit(0);
    }
    if (!VALID_POLICIES.includes(mode)) {
      console.error(`Invalid policy: ${mode}. Valid: ${VALID_POLICIES.join(", ")}`);
      process.exit(1);
    }
    const path = setPolicy(cwd, opts, mode);
    console.log(`updatePolicy = ${mode} (${path})`);
    process.exit(0);
  });
  program.command("status").description("Show installed version, latest available, policy, and hook registration state").action(async () => {
    const cwd = process.cwd();
    const install = resolveInstall(cwd, opts);
    const cacheFile = join(cwd, ".claude", `.${opts.pluginName}-update-cache.json`);
    const latest = await fetchLatestVersion(opts.packageName, cacheFile, { timeoutMs: 5e3, ttlMs: 0 });
    const policy = loadPolicy(cwd, opts);
    const hookAt = hookRegistration(cwd, opts.pluginName, install);
    const where = install?.kind === "plugin" ? "claude plugin" : "npm project dep";
    console.log(`${opts.pluginName} status`);
    console.log(`  installed: ${install ? `${install.version} (${where})` : "(not installed)"}`);
    console.log(`  latest:    ${latest ?? "(unknown)"}`);
    console.log(`  policy:    ${policy}`);
    console.log(`  hook:      ${hookAt ? `registered in ${hookAt}` : "not registered"}`);
    process.exit(0);
  });
  program.command("relink").description("Re-run the skill linker (refreshes symlinks from node_modules into .claude/skills/)").action(() => {
    if (opts.onAfterUpdate) {
      opts.onAfterUpdate(process.cwd());
      process.exit(0);
    }
    console.error("relink is not wired for this plugin.");
    process.exit(1);
  });
}
export {
  VALID_POLICIES,
  compareVersions,
  fetchLatestVersion,
  hookRegistration,
  installedVersion,
  isCi,
  loadPolicy,
  readJson,
  registerUpdateCommands,
  resolveInstall,
  runPostinstall,
  runSessionStart,
  setPolicy,
  settingsHasMatchingHook,
  writeJson
};
