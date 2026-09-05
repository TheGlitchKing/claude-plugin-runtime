// @theglitchking/claude-plugin-runtime
//
// Shared runtime for Claude Code plugins that are distributed via npm.
//
// Three entry points, all plugin-agnostic:
//   - runPostinstall()  — skill symlinking + default policy config + hook
//                          registration with plugin/npm dedup
//   - runSessionStart() — .mcp.json reconcile (plugin-provided) + policy-aware
//                          update check (off/nudge/auto)
//   - registerUpdateCommands() — adds update/policy/status/relink to a
//                                 commander Program
//
// Plugin-specific blanks: packageName, pluginName, skillsDir (optional),
// configFile, reconcile (optional), and the hook command path used when
// registering in project settings.json.
//
// Every entry point fails open — errors downgrade to a warning and return.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";

// ============================================================================
// Types
// ============================================================================

export type UpdatePolicy = "auto" | "nudge" | "off";
export const VALID_POLICIES: readonly UpdatePolicy[] = ["auto", "nudge", "off"];

export interface PluginRuntimeConfig {
  /** npm package name, e.g. "@theglitchking/semantic-pages" */
  packageName: string;
  /** Claude Code plugin name (matches plugin.json `name`), e.g. "semantic-pages" */
  pluginName: string;
  /**
   * Filename (not full path) of the plugin's policy config inside
   * <project>/.claude/, e.g. "semantic-pages.json".
   */
  configFile: string;
  /** Env-var prefix for opt-outs, e.g. "SEMANTIC_PAGES". Used for
   *    <PREFIX>_UPDATE_POLICY
   *    <PREFIX>_SKIP_LINK
   *    <PREFIX>_SKIP_HOOK_REGISTER
   *  Default: pluginName uppercased with "-" replaced by "_". */
  envPrefix?: string;
}

export interface PostinstallOptions extends PluginRuntimeConfig {
  /** Package root (where this plugin was installed). Pass
   *  `dirname(fileURLToPath(import.meta.url))`-based resolution. */
  packageRoot: string;
  /** Directory under packageRoot containing skill dirs to symlink, or null. */
  skillsDir?: string | null;
  /**
   * Command string to register in the consumer's .claude/settings.json.
   * Must contain the pluginName as substring (used for dedup).
   */
  hookCommand: string;
}

export interface SessionStartOptions extends PluginRuntimeConfig {
  /**
   * Plugin-specific reconcile step run before the update check. Receives the
   * project root. Any thrown error is caught and logged; the update check
   * still runs.
   */
  reconcile?: (projectRoot: string) => void | Promise<void>;
  /** Override network timeout for the update check (default 3000ms). */
  updateTimeoutMs?: number;
  /** Override cache TTL (default 6h). */
  cacheTtlMs?: number;
  /** Override auto-update timeout (default 60s). */
  autoUpdateTimeoutMs?: number;
}

// ============================================================================
// Shared helpers
// ============================================================================

function envPrefixOf(cfg: PluginRuntimeConfig): string {
  return cfg.envPrefix || cfg.pluginName.toUpperCase().replace(/-/g, "_");
}

export function readJson<T = unknown>(path: string, fallback: T | null = null): T | null {
  try {
    const raw = readFileSync(path, "utf8");
    return raw.trim() ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

function lstatSafe(p: string) {
  try { return lstatSync(p); } catch { return null; }
}

export function isCi(): boolean {
  return ["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "CIRCLECI"].some(
    (k) => !!process.env[k],
  );
}

export function compareVersions(a: string, b: string): number {
  const pa = String(a).split(/[.-]/).map((p) => (/^\d+$/.test(p) ? +p : p));
  const pb = String(b).split(/[.-]/).map((p) => (/^\d+$/.test(p) ? +p : p));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x: string | number = pa[i] ?? 0;
    const y: string | number = pb[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

export function loadPolicy(projectRoot: string, cfg: PluginRuntimeConfig): UpdatePolicy {
  const prefix = envPrefixOf(cfg);
  const env = process.env[`${prefix}_UPDATE_POLICY`] as UpdatePolicy | undefined;
  if (env && VALID_POLICIES.includes(env)) return env;
  const path = join(projectRoot, ".claude", cfg.configFile);
  const fileCfg = readJson<{ updatePolicy?: UpdatePolicy }>(path);
  const p = fileCfg?.updatePolicy;
  if (p && VALID_POLICIES.includes(p)) return p;
  return "nudge";
}

export function setPolicy(projectRoot: string, cfg: PluginRuntimeConfig, policy: UpdatePolicy): string {
  if (!VALID_POLICIES.includes(policy)) {
    throw new Error(`Invalid policy: ${policy}. Valid: ${VALID_POLICIES.join(", ")}`);
  }
  const path = join(projectRoot, ".claude", cfg.configFile);
  const current = readJson<Record<string, unknown>>(path) ?? {};
  current.updatePolicy = policy;
  writeJson(path, current);
  return path;
}

export interface ResolvedInstall {
  version: string;
  /** "project" = npm dependency of the cwd (npm can update it).
   *  "plugin"  = Claude Code plugin install (only /plugin can update it). */
  kind: "project" | "plugin";
  /** Package root on disk. "" when the marketplace record omits installPath. */
  path: string;
}

/** Marketplace installs live in ~/.claude/plugins/installed_plugins.json, keyed
 *  "<pluginName>@<marketplace>" with one entry per scope. Project scope wins for
 *  its own projectPath; otherwise the user-scope entry. */
function marketplaceInstall(projectRoot: string, pluginName: string): ResolvedInstall | null {
  const db = readJson<{ plugins?: Record<string, any[]> }>(
    join(homedir(), ".claude", "plugins", "installed_plugins.json"),
  );
  const entries = Object.entries(db?.plugins ?? {})
    .filter(([k]) => k === pluginName || k.startsWith(`${pluginName}@`))
    .flatMap(([, v]) => (Array.isArray(v) ? v : []));
  const here = resolve(projectRoot);
  const pick =
    entries.find((e) => e?.scope === "project" && e?.projectPath && resolve(e.projectPath) === here) ??
    entries.find((e) => e?.scope === "user");
  if (!pick?.version) return null;
  return { version: pick.version, kind: "plugin", path: pick.installPath ?? "" };
}

/** Where this plugin is actually installed, in precedence order: npm dependency
 *  of the cwd, the plugin root Claude Code exports, then the marketplace cache.
 *  Deliberately does NOT count the package the running CLI lives in — under
 *  `npx --no <pkg> update` that copy always exists, which is what let a no-op
 *  update report success. */
export function resolveInstall(projectRoot: string, cfg: PluginRuntimeConfig): ResolvedInstall | null {
  const localDir = join(projectRoot, "node_modules", ...cfg.packageName.split("/"));
  const pkg = readJson<{ version?: string }>(join(localDir, "package.json"));
  if (pkg?.version) return { version: pkg.version, kind: "project", path: localDir };

  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (pluginRoot) {
    const ppkg = readJson<{ version?: string }>(join(pluginRoot, "package.json"));
    if (ppkg?.version) return { version: ppkg.version, kind: "plugin", path: pluginRoot };
  }

  return marketplaceInstall(projectRoot, cfg.pluginName);
}

export function installedVersion(projectRoot: string, cfg: PluginRuntimeConfig): string | null {
  return resolveInstall(projectRoot, cfg)?.version ?? null;
}

/** Where the SessionStart hook is registered, or null. A marketplace plugin
 *  registers through its own hooks/hooks.json and needs nothing in
 *  settings.json, so checking only the project file reports a running hook as
 *  missing. */
export function hookRegistration(
  projectRoot: string,
  pluginName: string,
  install: ResolvedInstall | null,
): string | null {
  if (settingsHasMatchingHook(readJson<any>(join(projectRoot, ".claude", "settings.json")), pluginName))
    return ".claude/settings.json";
  if (settingsHasMatchingHook(readJson<any>(join(homedir(), ".claude", "settings.json")), pluginName))
    return "~/.claude/settings.json";
  if (install?.kind === "plugin" && install.path && existsSync(join(install.path, "hooks", "hooks.json")))
    return "plugin hooks.json";
  return null;
}

export async function fetchLatestVersion(
  packageName: string,
  cacheFile: string,
  opts: { timeoutMs?: number; ttlMs?: number } = {},
): Promise<string | null> {
  const ttl = opts.ttlMs ?? 6 * 60 * 60 * 1000;
  const timeoutMs = opts.timeoutMs ?? 3000;
  const cached = readJson<{ latest?: string; checkedAt?: number }>(cacheFile);
  if (
    cached?.latest &&
    typeof cached.checkedAt === "number" &&
    Date.now() - cached.checkedAt < ttl
  ) {
    return cached.latest;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`https://registry.npmjs.org/${packageName}/latest`, {
      signal: ctrl.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { version?: string };
    const latest = json?.version;
    if (latest) {
      try { writeJson(cacheFile, { latest, checkedAt: Date.now() }); } catch {}
    }
    return latest || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// Postinstall
// ============================================================================

function linkSkills(packageRoot: string, consumerRoot: string, skillsSubdir: string | null | undefined): number {
  if (!skillsSubdir) return 0;
  const skillsSrcDir = join(packageRoot, skillsSubdir);
  if (!existsSync(skillsSrcDir)) return 0;

  const skillDirs = readdirSync(skillsSrcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.endsWith("-workspace"))
    .map((d) => d.name);
  if (skillDirs.length === 0) return 0;

  const destDir = join(consumerRoot, ".claude", "skills");
  try { mkdirSync(destDir, { recursive: true }); } catch (err: any) {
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
          if (readlinkSync(dest) === rel) { linked++; continue; }
          rmSync(dest, { force: true });
        } else {
          console.warn(`[plugin-runtime] skipping ${dest} — a non-symlink already exists there.`);
          continue;
        }
      }
      symlinkSync(rel, dest, "dir");
      linked++;
    } catch (err: any) {
      console.warn(`[plugin-runtime] could not link skill "${name}": ${err.message}`);
    }
  }
  return linked;
}

function pluginAlreadyHandling(pluginName: string): boolean {
  const settings = readJson<{ enabledPlugins?: Record<string, boolean> }>(
    join(homedir(), ".claude", "settings.json"),
  );
  const enabled = settings?.enabledPlugins || {};
  return Object.keys(enabled).some(
    (k) => k.startsWith(`${pluginName}@`) && enabled[k] === true,
  );
}

export function settingsHasMatchingHook(settings: any, marker: string): boolean {
  const groups = settings?.hooks?.SessionStart;
  if (!Array.isArray(groups)) return false;
  return groups.some((g: any) =>
    (g?.hooks || []).some(
      (h: any) => typeof h?.command === "string" && h.command.includes(marker),
    ),
  );
}

export interface PostinstallResult {
  linkedCount: number;
  policy: UpdatePolicy;
  hook: "registered" | "already" | "skipped-env" | "skipped-plugin" | "skipped-no-settings" | "skipped-unparseable" | "skipped-write-failed";
  summary: string;
}

export function runPostinstall(opts: PostinstallOptions): PostinstallResult | null {
  const prefix = envPrefixOf(opts);
  const consumerRoot = process.env.INIT_CWD || process.cwd();
  if (resolve(consumerRoot) === resolve(opts.packageRoot)) return null; // dev in place

  const linkedCount = process.env[`${prefix}_SKIP_LINK`] === "1"
    ? 0
    : linkSkills(opts.packageRoot, consumerRoot, opts.skillsDir);
  if (process.env[`${prefix}_SKIP_LINK`] === "1") {
    console.log(`[${opts.pluginName}] ${prefix}_SKIP_LINK=1 — skipping skill linking.`);
  }

  // Default config
  const cfgPath = join(consumerRoot, ".claude", opts.configFile);
  let policy: UpdatePolicy = "nudge";
  if (existsSync(cfgPath)) {
    const cur = readJson<{ updatePolicy?: UpdatePolicy }>(cfgPath);
    policy = (cur?.updatePolicy && VALID_POLICIES.includes(cur.updatePolicy)) ? cur.updatePolicy : "nudge";
  } else {
    try { writeJson(cfgPath, { updatePolicy: "nudge" }); } catch (err: any) {
      console.warn(`[${opts.pluginName}] could not write ${cfgPath}: ${err.message}`);
    }
  }

  // Hook registration
  let hook: PostinstallResult["hook"] = "skipped-no-settings";
  if (process.env[`${prefix}_SKIP_HOOK_REGISTER`] === "1") {
    hook = "skipped-env";
  } else if (pluginAlreadyHandling(opts.pluginName)) {
    hook = "skipped-plugin";
  } else {
    const settingsPath = join(consumerRoot, ".claude", "settings.json");
    if (existsSync(settingsPath)) {
      const settings = readJson<any>(settingsPath);
      if (!settings || typeof settings !== "object") {
        console.warn(`[${opts.pluginName}] could not parse ${settingsPath}; not registering hook.`);
        hook = "skipped-unparseable";
      } else if (settingsHasMatchingHook(settings, opts.pluginName)) {
        hook = "already";
      } else {
        settings.hooks ||= {};
        settings.hooks.SessionStart ||= [];
        settings.hooks.SessionStart.push({
          hooks: [{ type: "command", command: opts.hookCommand }],
        });
        try {
          writeJson(settingsPath, settings);
          hook = "registered";
        } catch (err: any) {
          console.warn(`[${opts.pluginName}] could not write ${settingsPath}: ${err.message}`);
          hook = "skipped-write-failed";
        }
      }
    }
  }

  const parts: string[] = [];
  if (linkedCount > 0) parts.push(`${linkedCount} skill(s) linked`);
  parts.push(`update mode = ${policy}`);
  if (hook === "registered") parts.push("hook registered");
  else if (hook === "already") parts.push("hook already registered");
  else if (hook === "skipped-plugin") parts.push("hook deferred to plugin");
  const summary = `[${opts.pluginName}] ${parts.join(", ")} (change via /${opts.pluginName}:policy)`;
  console.log(summary);

  return { linkedCount, policy, hook, summary };
}

// ============================================================================
// SessionStart
// ============================================================================

export interface SessionStartResult {
  /** Message to include as additionalContext (may be empty). */
  message: string;
}

function emitHookResponse(additionalContext?: string): void {
  const out: any = { hookSpecificOutput: { hookEventName: "SessionStart" } };
  if (additionalContext) out.hookSpecificOutput.additionalContext = additionalContext;
  process.stdout.write(JSON.stringify(out) + "\n");
}

function hasProjectRegisteredHook(projectRoot: string, marker: string): boolean {
  const settings = readJson<any>(join(projectRoot, ".claude", "settings.json"));
  return settingsHasMatchingHook(settings, marker);
}

function runAutoUpdate(packageName: string, projectRoot: string, timeoutMs: number): boolean {
  const r = spawnSync("npm", ["update", packageName], {
    cwd: projectRoot,
    timeout: timeoutMs,
    stdio: "ignore",
  });
  return r.status === 0;
}

/**
 * Main SessionStart entry. Runs reconcile (if provided), then update check.
 * Always emits a valid SessionStart hook response and resolves normally.
 */
export async function runSessionStart(opts: SessionStartOptions): Promise<void> {
  const projectRoot = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try { process.chdir(projectRoot); } catch { emitHookResponse(); return; }

  if (opts.reconcile) {
    try { await opts.reconcile(projectRoot); }
    catch (err: any) {
      process.stderr.write(`${opts.pluginName} hook: reconcile failed: ${err.message}\n`);
    }
  }

  // Dedup: when invoked as the plugin-registered hook (CLAUDE_PLUGIN_ROOT set),
  // defer the update check to a project-registered hook if one exists.
  if (process.env.CLAUDE_PLUGIN_ROOT && hasProjectRegisteredHook(projectRoot, opts.pluginName)) {
    emitHookResponse();
    return;
  }

  if (isCi()) { emitHookResponse(); return; }

  const policy = loadPolicy(projectRoot, opts);
  if (policy === "off") { emitHookResponse(); return; }

  const current = installedVersion(projectRoot, opts);
  if (!current) { emitHookResponse(); return; }

  const cacheFile = join(projectRoot, ".claude", `.${opts.pluginName}-update-cache.json`);
  const latest = await fetchLatestVersion(opts.packageName, cacheFile, {
    timeoutMs: opts.updateTimeoutMs,
    ttlMs: opts.cacheTtlMs,
  });
  if (!latest || compareVersions(current, latest) >= 0) { emitHookResponse(); return; }

  if (policy === "nudge") {
    emitHookResponse(
      `💡 ${opts.pluginName} v${current} → v${latest} available.\n   Run /${opts.pluginName}:update to upgrade (or /${opts.pluginName}:policy auto for auto-update).`,
    );
    return;
  }

  // auto
  const ok = runAutoUpdate(opts.packageName, projectRoot, opts.autoUpdateTimeoutMs ?? 60_000);
  if (ok) {
    emitHookResponse(`⬆️  ${opts.pluginName} v${current} → v${latest}`);
  } else {
    emitHookResponse(
      `💡 ${opts.pluginName} v${current} → v${latest} available (auto-update failed — run /${opts.pluginName}:update).`,
    );
  }
}

// ============================================================================
// CLI subcommand registration (commander)
// ============================================================================

export interface RegisterCommandsOptions extends PluginRuntimeConfig {
  /**
   * Optional hook runner to invoke after a successful update — typically the
   * plugin's own postinstall linker. Receives the consumer cwd.
   */
  onAfterUpdate?: (cwd: string) => void;
}

/**
 * Add `update`, `policy`, `status`, `relink` subcommands to a commander
 * Program. Commander is a peer dependency — pass in the already-imported
 * program.
 */
export function registerUpdateCommands(program: any, opts: RegisterCommandsOptions): void {
  program
    .command("update")
    .description(`Update ${opts.packageName} to the latest version (project-local install)`)
    .action(async () => {
      const cwd = process.cwd();
      const install = resolveInstall(cwd, opts);

      if (!install) {
        console.error(`update failed: no managed install of ${opts.packageName} found.`);
        console.error("Looked in:");
        console.error(`  ${join(cwd, "node_modules", ...opts.packageName.split("/"), "package.json")}`);
        if (process.env.CLAUDE_PLUGIN_ROOT)
          console.error(`  ${join(process.env.CLAUDE_PLUGIN_ROOT, "package.json")}`);
        console.error(`  ${join(homedir(), ".claude", "plugins", "installed_plugins.json")}`);
        console.error(`\nInstall it with \`npm i -D ${opts.packageName}\`,`);
        console.error("or install the marketplace plugin with `/plugin` inside Claude Code.");
        process.exit(1);
      }

      if (install.kind === "plugin") {
        // ponytail: npm cannot update a plugin-cache install, so say so instead of
        // running a no-op. Upgrade path: shell out to `claude plugin update` once
        // that command is stable enough to depend on.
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

  program
    .command("policy [mode]")
    .description(`Show or set the update policy (${VALID_POLICIES.join(" | ")})`)
    .action((mode?: string) => {
      const cwd = process.cwd();
      if (!mode) {
        console.log(`updatePolicy = ${loadPolicy(cwd, opts)} (./.claude/${opts.configFile})`);
        process.exit(0);
      }
      if (!VALID_POLICIES.includes(mode as UpdatePolicy)) {
        console.error(`Invalid policy: ${mode}. Valid: ${VALID_POLICIES.join(", ")}`);
        process.exit(1);
      }
      const path = setPolicy(cwd, opts, mode as UpdatePolicy);
      console.log(`updatePolicy = ${mode} (${path})`);
      process.exit(0);
    });

  program
    .command("status")
    .description("Show installed version, latest available, policy, and hook registration state")
    .action(async () => {
      const cwd = process.cwd();
      const install = resolveInstall(cwd, opts);
      const cacheFile = join(cwd, ".claude", `.${opts.pluginName}-update-cache.json`);
      const latest = await fetchLatestVersion(opts.packageName, cacheFile, { timeoutMs: 5000, ttlMs: 0 });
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

  program
    .command("relink")
    .description("Re-run the skill linker (refreshes symlinks from node_modules into .claude/skills/)")
    .action(() => {
      if (opts.onAfterUpdate) {
        opts.onAfterUpdate(process.cwd());
        process.exit(0);
      }
      console.error("relink is not wired for this plugin.");
      process.exit(1);
    });
}
