# Plugin authoring scaffold

This is a copy-paste recipe for building a new Claude Code plugin that is
distributed on npm, adopts the `@theglitchking/claude-plugin-runtime`, and
plays nicely with both the Claude Code plugin marketplace and direct
`npm install` adoption.

If you're retrofitting an existing plugin, start from
["Retrofitting an existing plugin"](#retrofitting-an-existing-plugin) at
the bottom.

## File layout

```
my-plugin/
├── .claude-plugin/
│   ├── plugin.json                 # Claude Code plugin manifest
│   └── marketplace.json            # if you publish your own marketplace
├── bin/
│   └── my-plugin                   # CLI shim pointing at dist/cli/index.js
├── commands/                       # Claude Code slash commands
│   ├── update.md
│   ├── policy.md
│   ├── status.md
│   └── relink.md
├── hooks/
│   ├── hooks.json                  # registers SessionStart with Claude Code
│   └── session-start.js            # Node ESM, imports runtime
├── scripts/
│   └── link-skills.js              # postinstall, imports runtime
├── skills/                         # optional — bundled skills
│   └── my-skill/
│       └── SKILL.md
├── src/
│   ├── cli/index.ts                # commander CLI
│   └── core/…                      # plugin-specific guts
├── package.json
├── tsup.config.ts
└── tsconfig.json
```

## package.json

Minimum keys this pattern requires:

```json
{
  "name": "@theglitchking/my-plugin",
  "version": "0.1.0",
  "type": "module",
  "main": "./dist/core/index.js",
  "bin": { "my-plugin": "bin/my-plugin" },
  "files": [
    "bin",
    "dist",
    ".claude-plugin",
    "hooks",
    "commands",
    "scripts/link-skills.js",
    "skills",
    "README.md",
    "LICENSE"
  ],
  "scripts": {
    "build": "tsup",
    "prepublishOnly": "npm run build",
    "postinstall": "node scripts/link-skills.js"
  },
  "dependencies": {
    "@theglitchking/claude-plugin-runtime": "^0.1.0",
    "commander": "^14.0.0"
  }
}
```

Rules:

- **Pin** `@theglitchking/claude-plugin-runtime` with a conservative semver
  range. A broken release there breaks every plugin's install.
- Ship `scripts/link-skills.js` in `files` — postinstall won't find it
  otherwise.
- Ship `commands/` in `files` so slash commands work from both plugin
  marketplace and npm install paths.

## scripts/link-skills.js

```js
#!/usr/bin/env node
import { runPostinstall } from "@theglitchking/claude-plugin-runtime";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

try {
  runPostinstall({
    packageName: "@theglitchking/my-plugin",
    pluginName: "my-plugin",
    configFile: "my-plugin.json",
    skillsDir: "skills",        // omit or pass null if you ship no skills
    packageRoot,
    hookCommand:
      "node ./node_modules/@theglitchking/my-plugin/hooks/session-start.js",
  });
} catch (err) {
  console.warn(`[my-plugin] postinstall failed: ${err?.message || err}`);
}
```

## hooks/session-start.js

```js
#!/usr/bin/env node
import { runSessionStart } from "@theglitchking/claude-plugin-runtime";
import { reconcile } from "./reconcile.js"; // optional plugin-specific step

await runSessionStart({
  packageName: "@theglitchking/my-plugin",
  pluginName: "my-plugin",
  configFile: "my-plugin.json",
  reconcile,
});
```

If your plugin has no reconcile step (e.g. a skill-only plugin), just omit
the `reconcile` field. The update check still runs.

## hooks/hooks.json

```json
{
  "description": "my-plugin SessionStart — reconciles state and nudges/auto-updates per policy.",
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"${CLAUDE_PLUGIN_ROOT}/hooks/session-start.js\""
          }
        ]
      }
    ]
  }
}
```

## src/cli/index.ts (commander skeleton)

```ts
import { program } from "commander";
import { registerUpdateCommands } from "@theglitchking/claude-plugin-runtime";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const require_ = createRequire(import.meta.url);
const { version } = require_("../../package.json") as { version: string };

program
  .name("my-plugin")
  .description("My plugin")
  .version(version);

registerUpdateCommands(program, {
  packageName: "@theglitchking/my-plugin",
  pluginName: "my-plugin",
  configFile: "my-plugin.json",
  onAfterUpdate: (cwd) => {
    const linker = join(
      cwd, "node_modules", "@theglitchking", "my-plugin", "scripts", "link-skills.js"
    );
    spawnSync(process.execPath, [linker], {
      cwd,
      env: { ...process.env, INIT_CWD: cwd },
      stdio: "inherit",
    });
  },
});

// ... your plugin-specific commands here

program.parse();
```

## commands/*.md

Four thin slash-command wrappers. Each one delegates to the CLI via
`npx --no` so the same code runs whether the user came in via the plugin
marketplace or a project-level npm install.

### commands/update.md

```md
---
description: Update my-plugin to the latest version
allowed-tools: Bash(npx:*)
---

Run `npx --no @theglitchking/my-plugin update` and report the before/after versions.
```

### commands/policy.md

```md
---
description: Get or set the my-plugin update policy (auto | nudge | off)
allowed-tools: Bash(npx:*)
argument-hint: "[auto|nudge|off]"
---

Arguments: $ARGUMENTS

- Empty: run `npx --no @theglitchking/my-plugin policy` and report current policy.
- `auto`, `nudge`, or `off`: run `npx --no @theglitchking/my-plugin policy $ARGUMENTS` and confirm.
- Otherwise: tell the user the valid values are `auto`, `nudge`, `off`.
```

### commands/status.md

```md
---
description: Show installed version, latest available, policy, and hook state
allowed-tools: Bash(npx:*)
---

Run `npx --no @theglitchking/my-plugin status` and relay the output verbatim.
```

### commands/relink.md

```md
---
description: Re-symlink bundled skills into .claude/skills/
allowed-tools: Bash(npx:*)
---

Run `npx --no @theglitchking/my-plugin relink` and report the result.
```

## Policy file format

`<project>/.claude/<configFile>`:

```json
{
  "updatePolicy": "nudge"
}
```

Values: `"off" | "nudge" | "auto"`. Default: `"nudge"`.

## Env-var contract

Plugins using this runtime inherit a uniform env-var surface. The prefix
defaults to the upper-snake form of `pluginName` (e.g. `my-plugin` →
`MY_PLUGIN`).

| Variable | Default | Effect |
|----------|---------|--------|
| `<PREFIX>_UPDATE_POLICY` | unset | One-shot override for the current session: `off` / `nudge` / `auto`. |
| `<PREFIX>_SKIP_LINK` | `0` | If `1`, postinstall skips skill symlinking. |
| `<PREFIX>_SKIP_HOOK_REGISTER` | `0` | If `1`, postinstall skips writing a hook entry in `.claude/settings.json`. |

## Testing checklist

Before every release, run each of these against a freshly built tarball
(`npm pack` → install into a scratch dir). All should pass:

1. **Fresh install, no `.claude/settings.json`** — skill symlinked, config
   written, hook NOT registered (summary: `hook deferred to plugin` or
   nothing, depending on whether the marketplace plugin is enabled in
   `~/.claude/settings.json`).
2. **Fresh install, `.claude/settings.json` exists, marketplace plugin
   NOT enabled** — hook registered under
   `settings.hooks.SessionStart[*].hooks[*].command`.
3. **Re-install** (same version) — idempotent: no duplicate hook entries,
   no duplicate skill symlinks, summary says `hook already registered`.
4. **`<PREFIX>_SKIP_HOOK_REGISTER=1`** — settings.json untouched.
5. **`<PREFIX>_SKIP_LINK=1`** — no `.claude/skills/` directory created,
   config still written, hook still (de)registered as normal.
6. **Marketplace plugin enabled globally** — summary says
   `hook deferred to plugin`, settings.json untouched.
7. **Dev in place** — `INIT_CWD` equals the package root. Postinstall
   no-ops entirely (no self-linking).
8. **SessionStart with `policy=off`** — no network call, emits empty
   `hookSpecificOutput`, exits 0.
9. **SessionStart with `policy=nudge`** and stale cache + newer version
   on npm — emits `💡` one-liner as `additionalContext`.
10. **SessionStart with `policy=auto`** and newer version — runs
    `npm update`, re-links skills, emits `⬆️` message.

Commands to wire these as a smoke test:

```bash
npm pack
SCRATCH=$(mktemp -d)
cd "$SCRATCH"
echo '{}' > package.json
mkdir -p .claude

# Test 1
npm install /path/to/my-plugin-0.1.0.tgz

# Test 4
SEMANTIC_PAGES_SKIP_HOOK_REGISTER=1 node node_modules/.../scripts/link-skills.js

# etc.
```

## Publishing checklist

Adapted from the [semantic-pages runbook](https://github.com/TheGlitchKing/semantic-pages/blob/main/.claude/rules/operational-runbook.md):

1. **Sync the CLI version string** — your CLI's `.version()` call should
   read dynamically from `package.json` via `createRequire`. Verify with
   `node dist/cli/index.js --version`.
2. **Build is clean** — `prepublishOnly` runs `npm run build`, but
   confirm no warnings in the output.
3. **Run the 10-test smoke checklist above.**
4. **Publish** — `npm publish`.
5. **Clear npx cache on affected machines** —
   `rm -rf ~/.npm/_npx/*/node_modules/@theglitchking`. Consumers using
   `@latest` via `npx -y` will otherwise be served a stale version from
   their local npx cache.
6. **Bump the plugin marketplace entry** if you maintain one — the
   version in `.claude-plugin/plugin.json` and any marketplace manifest
   should match the npm version.

## Retrofitting an existing plugin

For plugins that predate this runtime:

1. Add `@theglitchking/claude-plugin-runtime` to `dependencies`.
2. Replace your existing `scripts/link-skills.js` (or whatever postinstall
   logic you had) with the template above. Keep `configFile` consistent
   with any existing config file your plugin uses — don't rename it and
   break existing installs.
3. Port your SessionStart hook to Node, importing `runSessionStart`. If
   you had shell logic, extract it into a `reconcile(projectRoot)`
   function. Preserve any idempotency tricks (only-write-when-changed,
   etc.) — they belong inside `reconcile`, not in the runtime.
4. Replace your hand-rolled `update` / `policy` / `status` / `relink`
   CLI subcommands (if you have them) with `registerUpdateCommands`.
5. Add or update `commands/*.md` to match the four templates above.
6. Bump a **minor** version — this is an additive behavior change for
   existing users.
7. Run the testing checklist.

## Anti-patterns

Things not to do:

- **Don't add deep transitive dependencies to this runtime.** The whole
  point is that it's boring. If you need more than `fs`/`path`/`child_process`/
  `fetch`, push the logic back into the plugin.
- **Don't let plugins introspect each other.** Dedup is via
  `enabledPlugins` in `~/.claude/settings.json` and substring-match in
  `.claude/settings.json` hooks. Don't shell out to other plugins, read
  their config files, or import their modules.
- **Don't skip hooks with `--no-verify`, `--no-gpg-sign`, or
  `--ignore-scripts` in published tarballs.** If postinstall fails, the
  user should hear about it — and the runtime already fails open with a
  warning, so there's no good reason to bypass.
- **Don't bake `@latest` into `npx` calls you write into settings.json.**
  The hook commands we register use the project-local install path
  (`./node_modules/...`). Fetching `@latest` at every session start is
  both slow and a source of version drift.
