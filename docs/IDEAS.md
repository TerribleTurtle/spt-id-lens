# SPT ID Lens — Feature Ideas, Gaps & Triage Backlog

This document captures alternative user perspectives, concrete gaps observed in the pre-v1 (`0.1.0`) codebase, and candidate capabilities. Every item has been triaged against `src/**`, `tests/**`, and `spt-data-diff` as **Promoted** (scheduled on the pre-v1 roadmap), **Deferred** (parked for post-v1), or **Refuted** (explicitly rejected with rationale).

## Triage Summary

| ID | Proposal | Primary Perspective | Target / Disposition | Status |
| :--- | :--- | :--- | :--- | :--- |
| [IDEA-01](#idea-01-config-tweaker--profile-activation--workspace-signals) | SPT-specific `BepInEx/config`, `BepInEx/plugins/spt*` & `user/mods` activation/signals | Modpack Curators / Config Tweakers | Pre-v1 (bounded; excludes `user/profiles` diagnostics) | `Shipped (v0.1.0)` |
| [IDEA-02](#idea-02-bulk-insert-node-children--commented-snippets-in-quick-search) | Bulk-insert parent-node children, `@parent:` & commented snippet buttons in Quick Search | Modpack Curators / Config Tweakers | Pre-v1 (`QuickPickItem.buttons`, single-Enter preserved) | `Shipped (v0.1.0)` |
| [IDEA-03](#idea-03-profile-integrity-checker-removed-mod-id-detector) | Profile integrity checker (removed-mod ID detector) | Profile Surgeons / Save Debuggers | Cut — save-corruption risk on modded `.dll` items | `Refuted` |
| [IDEA-04](#idea-04-plain-text-inline-label-scanning-for-logs--notes) | Plain-text inline labels for `.log` / `.txt` / `.md` & untitled log pastes | Log Triage & Support Helpers | Pre-v1 (`stripComments: false`) | `Shipped (v0.1.0)` |
| [IDEA-05](#idea-05-copy-selection-with-resolved-names) | "Copy Selection with Resolved Names" command | Log Triage & Support Helpers | Pre-v1 (auto format: `/* Name */` code, `[Name]` logs) | `Shipped (v0.1.0)` |
| [IDEA-06](#idea-06-peek--open-raw-spt-json--clickable-hover-navigation) | Virtual `spt-id-lens://` "Open Raw SPT JSON" viewer & scoped hover links | Custom Content & Quest Designers | Pre-v1 (kind-routed worker + scoped `enabledCommands`) | `Shipped (v0.1.0)` |
| [IDEA-07](#idea-07-workspace-wide-broken-id-scan-command) | Worker-backed workspace-wide broken-ID scan command & sidebar row | Mod Authors / CI Parity | Pre-v1 (skips SPT runtime/log/profile dirs) | `Shipped (v0.1.0)` |
| [IDEA-08](#idea-08-wrong-kind-semantic-id-diagnostics) | Wrong-kind (semantic) ID diagnostics | Mod Authors & Content Designers | Cut — custom-schema false-positive risk | `Refuted` |
| [IDEA-09](#idea-09-duplicate-custom-id--vanilla-collision-detection) | `.sptids` vanilla-shadow warning (Pt 1) & workspace duplicate `_id`s (Pt 2) | Mod Authors & Content Designers | Pre-v1 (Pt 1 shipped; Pt 2 refuted) | `Shipped (Pt 1)` / `Refuted (Pt 2)` |
| [IDEA-10](#idea-10-expanded-c-and-spt-45-schema-autocomplete--constant-helpers) | Expanded SPT 4–5 C#/JSON autocomplete & inline-comment Refactor Action | SPT 4–5 C# Server Mod Authors | Pre-v1 (never offers `//` in strict `.json`) | `Shipped (v0.1.0)` |
| [IDEA-11](#idea-11-watch-valid-id-code-actions-for-modwatchjsonc) | "Add to `watchedIds` / `watchedParents`" Refactor Code Actions | `spt-data-diff` Users / Maintainers | Pre-v1 (in-memory `watchProfile` gate, zero `existsSync`) | `Shipped (v0.1.0)` |
| [IDEA-12](#idea-12-spt-data-diff-report--two-snapshot-upgrade-overlay) | `spt-data-diff` report / two-snapshot upgrade overlay | SPT Upgrade Maintainers | Cut — duplicates `spt-data-diff --format sarif` | `Refuted` |
| [IDEA-13](#idea-13-opt-in-multi-mod-dependency-sptids-files) | Opt-in multi-mod `.sptids` dependency imports (`extraIdFiles`) & `user/mods/` indexing | Multi-Mod / Framework Authors | Workbench Phase 3 (opt-in, Workspace Trust-gated) | `Shipped (v0.1.0)` |
| [IDEA-14](#idea-14-offline-cli--mcp-server-companion-over-srccore) | Offline bundled stdio MCP server over pure `src/core` | AI Coding Agents & Automation | Workbench Phase 5 (zero-dep `dist/mcp-server.js` in `.vsix`) | `Shipped (v0.1.0)` |
| [IDEA-15](#idea-15-editor-agnostic-lsp-server-over-srccore) | Editor-agnostic LSP wrapper for Rider / VS / Neovim | Non-VS Code C# Modders | Post-v1 (high multi-IDE client maintenance cost) | `Deferred` |

---

## Detailed Proposals & Triage Decisions

### IDEA-01: Config-Tweaker & Profile Activation + Workspace Signals
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Modpack curators and power players opening `user/mods/<mod>/config/` or `BepInEx/config/` directly in VS Code.
- **Original Gap:** `package.json` did not activate on `user/mods/**` or `BepInEx/plugins/spt*/**`, and `src/core/workspaceSignal.ts` checked `user/mods` (and over-broad bare `BepInEx` in `.csproj`, tracked as `C-01`) but not SPT-verified `BepInEx/config` or `BepInEx/plugins/{spt,sptushonka}`.
- **Decision Notes:** **Promoted** with strict quiet-outside-SPT guardrails: add bounded `workspaceContains:**/user/mods/**` and `workspaceContains:**/BepInEx/plugins/spt*/**` activation events (never `**/*.json` or bare `BepInEx/**`), and recognize `BepInEx/config` only when SPT sibling/plugin markers exist. Explicitly **exclude `user/profiles`** from diagnostic signals because hover and inline labels already work in profile files without triggering false-positive unknown-ID warnings on modded items.

---

### IDEA-02: Bulk-Insert Node Children & Commented Snippets in Quick Search
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Config tweakers and mod authors editing blacklists, whitelists, loot tables, and trader filters.
- **Original Gap:** `src/vscode/quickSearch.ts` only inserted a bare 24-hex ID on accept, and `src/core/search.ts` lacked `@parent:<node>` filtering and transitive descendant expansion.
- **Decision Notes:** **Promoted** using `QuickPickItem.buttons` (Insert `"<id>", // Name`, and Insert all transitive non-`Node` descendants of a `node` or `handbookCategory`) plus `@parent:<node>` search filtering. Keep `canSelectMany = false` so 1-keystroke `Enter` remains bare-ID insertion.

---

### IDEA-03: Profile Integrity Checker (Removed-Mod ID Detector)
- **Status:** `Refuted`
- **Perspective:** Players and support volunteers debugging `user/profiles/*.json` save files.
- **Current Gap:** Minified profile files exceed `MAX_SCAN_LINE_LENGTH` and mix instance `_id`s with template `_tpl`s.
- **Decision Notes:** **Refuted.** Because `SPT ID Lens` does not scan compiled `.dll` plugins or runtime-generated items (and works in snapshot mode without installed mods), valid items/quests from active mods can look "unknown" against the vanilla DB. Flagging them inside a save-repair tool risks misleading users into deleting active modded gear and corrupting profiles.

---

### IDEA-04: Plain-Text Inline Label Scanning for Logs & Notes
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Support helpers and modders reading server logs (`user/logs/*.log`, `BepInEx/LogOutput.log`), crash dumps, markdown notes, or untitled log pastes.
- **Original Gap:** `src/vscode/inlineLabels.ts` defaulted untitled files to `.jsonc` and passed `stripComments: true`, causing `src/core/scanner.ts` to treat `//` in URLs or log prefixes as C-style comments and hide labels for the rest of the line.
- **Decision Notes:** **Promoted.** Treat `.log`, `.txt`, `.md`, and untitled `plaintext`/`log`/`markdown` buffers as `stripComments: false` during viewport-sliced inline label rendering while keeping diagnostics restricted to `SUPPORTED_SCAN_EXTENSIONS`.

---

### IDEA-05: "Copy Selection with Resolved Names"
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Discord/GitHub support helpers, bug reporters, and modders sharing log excerpts or config snippets with people who do not have SPT ID Lens installed.
- **Original Gap:** Inline labels existed only as editor decorations and could not be copied out as readable text.
- **Decision Notes:** **Promoted** as `sptIdLens.copySelectionWithNames` using auto-by-file-type formatting: `/* Name */` in code and JSONC files, and `[Name]` in `.log`, `.txt`, `.md`, and plain-text buffers.

---

### IDEA-06: Peek / Open Raw SPT JSON & Clickable Hover Navigation
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Custom item, quest, trader, and weapon preset creators who previously opened 28–32 MB `items.json` or `quests.json` files to inspect one object's `_props`, slot filters, or quest conditions.
- **Original Gap:** `src/vscode/hoverProvider.ts` rendered compact metadata only (`md.isTrusted = false`) with no raw-JSON inspection or parent navigation.
- **Decision Notes:** **Promoted** with strict safety and performance boundaries: extract raw JSON inside `indexer.worker.ts` routed directly by `entity.kind` to its owning file in live `SPT_Data` (and extract the pruned snapshot entry with a top `// Pruned snapshot entry — switch to live SPT_Data for full raw JSON` banner in snapshot mode); serve via read-only `spt-id-lens://entity/<kind>/<id>.jsonc`; register `spt-id-lens` in `docSelector` and `InlineLabelsController` so hover/labels work inside virtual tabs; and scope hover links (`Inspect Raw JSON`, `Copy ID`, `Inspect Parent`) via `md.isTrusted = { enabledCommands: [...] }` (never `true`).

---

### IDEA-07: Workspace-Wide Broken ID Scan Command
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Mod authors verifying an entire mod repository before launching the SPT server, not just open editor tabs.
- **Original Gap:** `scanWorkspaceForDiagnostics()` existed in `src/core/diagnosticsEngine.ts` but was unwired in VS Code, and `src/vscode/diagnosticsProvider.ts` cleared diagnostics on `onDidCloseTextDocument`.
- **Decision Notes:** **Promoted.** Run the full workspace scan inside `indexer.worker.ts` (skipping `SPT_Data`, `Aki_Data`, `SPT_Runtime`, `BepInEx/{core,cache,patchers}`, and `user/{logs,profiles,cache}`), wire `sptIdLens.scanWorkspace` + a Status Sidebar row, and preserve workspace-scan results in the Problems panel when tabs close.

---

### IDEA-08: Wrong-Kind (Semantic) ID Diagnostics
- **Status:** `Refuted`
- **Perspective:** Mod authors who accidentally paste a Trader ID into `_tpl` or an Item ID into `traderId`.
- **Current Gap:** `src/core/diagnosticsEngine.ts` checks catalog existence only, not key-to-kind matching.
- **Decision Notes:** **Refuted.** Custom mod schemas reuse keys ambiguously (`parentId`, `target`, `id`), and vanilla entities overlap kinds (`suit` vs `customization` in `sptLoader.ts`). Rely on unknown-ID diagnostics plus kind-boosted autocomplete (`IDEA-10`) rather than risking false-positive semantic noise.

---

### IDEA-09: Duplicate Custom ID & Vanilla-Collision Detection
- **Status:** `Shipped (Part 1, v0.1.0)` / `Refuted (Part 2)`
- **Perspective:** Mod authors defining custom items/quests in `.sptids*` or copy-pasting templates.
- **Original Gap:** `.sptids` entries that collided with a vanilla SPT ID were silently shadowed by `Vanilla DB -> .sptids` precedence with no diagnostic.
- **Decision Notes:**
  - **Part 1 — Promoted (Phase 5):** Emit a zero-ambiguity warning (`sptIdLens.vanillaShadow`) inside `.sptids*` files whenever an entry key already exists in the loaded vanilla catalog (`index.hasCatalogId(id)`).
  - **Part 2 — Refuted:** Flagging cross-file duplicate `_id`/`newId`/`customId` declarations spams valid multi-file mods that declare a constant in C#/TS and reference it in JSON fixtures or tests.

---

### IDEA-10: Expanded C# and SPT 4/5 Schema Autocomplete & Constant Helpers
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Modern SPT 4.x / 5.0 C# server mod authors and BepInEx client modders.
- **Original Gap:** `SPT_ID_KEY_KIND_HINTS` mapped `parentid: 'item'` instead of `'node'`, omitted SPT 4/5 keys (`handbookParentId`, `cloneId`, `barter_scheme`), missed C# `MongoId` dictionary/collection/`Contains` triggers, and offered no inline-comment Refactor Action.
- **Decision Notes:** **Promoted.** Fix `parentid: 'node'`, add SPT-specific 4/5 keys and strictly gated C# `MongoId` patterns (avoiding broad generic triggers like bare `target` or untyped `["`), and add an `"Annotate ID with inline comment"` Refactor Code Action strictly for comment-capable languages (`.cs`, `.ts`, `.js`, `.jsonc` — never strict `.json`).

---

### IDEA-11: "Watch Valid ID" Code Actions for `mod.watch.jsonc`
- **Status:** `Shipped (v0.1.0)`
- **Perspective:** Mod authors pairing `spt-data-diff` with `spt-id-lens` to track vanilla IDs and parent categories their mod depends on.
- **Original Gap:** `src/vscode/codeActionProvider.ts` only offered Quick Fixes on unknown IDs; `src/core/watchProfile.ts` did not parse or mutate `watchedParents` or `watchedIds`.
- **Decision Notes:** **Promoted.** Parse `watchedParents` and add comment-safe `addWatchedTargetToWatchProfile()` via `jsonc-parser`; offer non-preferred Refactor Code Actions (`Add to watchedIds` / `Add to watchedParents`) gated strictly via in-memory `workspaceContext.getLoadedWatchProfileFiles()` (zero `existsSync` in `provideCodeActions`, hidden when already watched).

---

### IDEA-12: `spt-data-diff` Report / Two-Snapshot Upgrade Overlay
- **Status:** `Refuted`
- **Perspective:** Mod maintainers migrating mods across SPT versions (3.11 -> 4.x -> 5.0).
- **Current Gap:** `spt-id-lens` loads one data source at a time rather than diffing two snapshots.
- **Decision Notes:** **Refuted.** `spt-data-diff`'s `SarifDiffRenderer` already emits complete SARIF 2.1.0 (`SDD001`–`SDD005`, `%SRCROOT%` relative paths, fix hints, and related locations) that VS Code's official SARIF Viewer renders natively. Rebuilding diff overlays in `spt-id-lens` would duplicate `spt-data-diff`.

---

### IDEA-13: Opt-In Multi-Mod Dependency `.sptids` Files
- **Status:** `Shipped (v0.1.0)` (Workbench Phase 3)
- **Perspective:** Authors building compatibility patches for large mod packs (WTT, Realism, custom traders).
- **Decision Notes:** Shipped in `v0.1.0` as opt-in resource-scoped `sptIdLens.extraIdFiles` + `sptIdLens.indexInstalledMods` (default `false`), both strictly gated on `vscode.workspace.isTrusted` (`capabilities.untrustedWorkspaces: "limited"`) with pre-`lstatSync` UNC/device and `realpathSync` containment guards, worker-side WTT-CommonLib `db/*` indexing across all 5 schema shapes, separate `externalCustomIds` workspace-scan precedence, and one-click **Export `.sptids.jsonc` from Mod**.

---

### IDEA-14: Offline CLI & MCP Server Companion over `src/core`
- **Status:** `Shipped (v0.1.0)` (Workbench Phase 5)
- **Perspective:** Modders using AI coding assistants that hallucinate 24-hex SPT MongoIds.
- **Decision Notes:** Shipped in `v0.1.0` as a zero-dependency read-only NDJSON stdio JSON-RPC 2.0 MCP server bundled to `dist/mcp-server.js` inside the `.vsix` (preserving `engines.vscode: "^1.85.0"` and the `< 500 KB` `.vsix` cap), exposing 8 offline tools over shared `src/core/indexFacade.ts` with startup-locked `--data-source` / `--workspace` containment, `sptIdLens.copyMcpConfig`, and `package.json` `bin.spt-id-lens-mcp`.

---

### IDEA-15: Editor-Agnostic LSP Server over `src/core`
- **Status:** `Deferred` (Post-v1)
- **Perspective:** SPT 4.x / 5.0 C# modders working primarily in JetBrains Rider, Visual Studio, or Neovim.
- **Current Gap:** VS Code extensions do not run in Rider or Visual Studio.
- **Decision Notes:** **Deferred.** High ongoing maintenance across multiple IDE SDKs and marketplaces. Keeping `src/core/**` pure TypeScript preserves the LSP seam cleanly if post-v1 demand justifies it.
