# SPT ID Lens: Feature Ideas, Gaps & Triage Backlog

This ledger records feature proposals, user perspectives, and triage outcomes for SPT ID Lens. Each item is tracked as **Shipped**, **Deferred** (parked for a future milestone), or **Refuted** (explicitly rejected with rationale).

## Triage Summary

| ID | Proposal | Primary Perspective | Disposition | Status |
| :--- | :--- | :--- | :--- | :--- |
| [IDEA-01](#idea-01-config-tweaker--profile-activation--workspace-signals) | SPT-specific `BepInEx/config`, `BepInEx/plugins/spt*`, and `user/mods` activation/signals | Modpack Curators / Config Tweakers | Bounded activation; excludes `user/profiles` diagnostics | `Shipped (v0.1.0)` |
| [IDEA-02](#idea-02-bulk-insert-node-children--commented-snippets-in-quick-search) | Bulk-insert parent-node children, `@parent:`, and commented snippet buttons in Quick Search | Modpack Curators / Config Tweakers | `QuickPickItem.buttons`, single-Enter bare insert preserved | `Shipped (v0.1.0)` |
| [IDEA-03](#idea-03-profile-integrity-checker-removed-mod-id-detector) | Profile integrity checker (removed-mod ID detector) | Profile Surgeons / Save Debuggers | Cut due to save-corruption risk on modded `.dll` items | `Refuted` |
| [IDEA-04](#idea-04-plain-text-inline-label-scanning-for-logs--notes) | Plain-text inline labels for `.log`, `.txt`, `.md`, and untitled log pastes | Log Triage & Support Helpers | Viewport-sliced `stripComments: false` rendering | `Shipped (v0.1.0)` |
| [IDEA-05](#idea-05-copy-selection-with-resolved-names) | Copy Selection with Resolved Names command | Log Triage & Support Helpers | Auto format (`/* Name */` code, `[Name]` logs) | `Shipped (v0.1.0)` |
| [IDEA-06](#idea-06-peek--open-raw-spt-json--clickable-hover-navigation) | Virtual `spt-id-lens://` Open Raw SPT JSON viewer and scoped hover links | Custom Content & Quest Designers | Kind-routed worker extraction + scoped `enabledCommands` | `Shipped (v0.1.0)` |
| [IDEA-07](#idea-07-workspace-wide-broken-id-scan-command) | Worker-backed workspace-wide broken-ID scan command and sidebar row | Mod Authors / CI Parity | Skips SPT runtime/log/profile dirs; persists across tab close | `Shipped (v0.1.0)` |
| [IDEA-08](#idea-08-wrong-kind-semantic-id-diagnostics) | Wrong-kind (semantic) ID diagnostics | Mod Authors & Content Designers | Cut due to custom-schema false-positive risk | `Refuted` |
| [IDEA-09](#idea-09-duplicate-custom-id--vanilla-collision-detection) | `.sptids` vanilla-shadow warning (Pt 1) and workspace duplicate `_id`s (Pt 2) | Mod Authors & Content Designers | Pt 1 shipped (+ inspect Quick Fix in `v1.2.0`); Pt 2 cut | `Shipped (Pt 1)` / `Refuted (Pt 2)` |
| [IDEA-10](#idea-10-expanded-c-and-spt-45-schema-autocomplete--constant-helpers) | Expanded SPT 4-5 C#/JSON autocomplete and inline-comment Refactor Action | SPT 4-5 C# Server Mod Authors | Never offers `//` comments in strict `.json` | `Shipped (v0.1.0, expanded v1.2.0)` |
| [IDEA-11](#idea-11-watch-valid-id-code-actions-for-modwatchjsonc) | Add to `watchedIds` / `watchedParents` Refactor Code Actions | `spt-data-diff` Users / Maintainers | Per-folder in-memory `watchProfile` gate (zero disk I/O) | `Shipped (v0.1.0, refined v1.2.0)` |
| [IDEA-12](#idea-12-spt-data-diff-report--two-snapshot-upgrade-overlay) | `spt-data-diff` report / two-snapshot upgrade overlay | SPT Upgrade Maintainers | Cut; duplicates `spt-data-diff --format sarif` | `Refuted` |
| [IDEA-13](#idea-13-opt-in-multi-mod-dependency-sptids-files) | Opt-in multi-mod `.sptids` dependency imports (`extraIdFiles`) and `user/mods/` indexing | Multi-Mod / Framework Authors | Opt-in, Workspace Trust-gated; sidebar toggle in `v1.2.0`, whole-`user/mods/` export in `v1.3.0`, 10 MB cap in `v1.3.1` | `Shipped (v0.1.0, expanded v1.2.0-v1.3.1)` |
| [IDEA-14](#idea-14-offline-cli--mcp-server-companion-over-srccore) | Offline bundled stdio MCP server over pure `src/core` | AI Coding Agents & Automation | Zero-dep `dist/mcp-server.js`; `.vscode/mcp.json` copy in `v1.2.0` | `Shipped (v0.1.0, expanded v1.2.0)` |
| [IDEA-15](#idea-15-editor-agnostic-lsp-server-over-srccore) | Editor-agnostic LSP wrapper for Rider / VS / Neovim | Non-VS Code C# Modders | Parked due to multi-IDE client maintenance cost | `Deferred` |
| [IDEA-16](#idea-16-property-value-search-prop-in-quick-search--browser) | Property-value search (`prop=`) in Quick Search & Category Browser | Custom Content & Modpack Authors | Parked for a future release to avoid bloating the compact in-memory index | `Deferred` |
| [IDEA-17](#idea-17-standalone-json-onlanguagejson-auto-activation) | Standalone JSON (`onLanguage:json`) auto-activation | Second-PC / Standalone Config Tweakers | Cut; broader than banned `**/*.json` and triggers global worker/drive probes | `Refuted` |

---

## Detailed Proposals & Triage Decisions

### IDEA-01: Config-Tweaker & Profile Activation + Workspace Signals
- Status: `Shipped (v0.1.0)`
- Perspective: Modpack curators and power players opening `user/mods/<mod>/config/` or `BepInEx/config/` directly in VS Code.
- Original Gap: `package.json` did not activate on `user/mods/**` or `BepInEx/plugins/spt*/**`, and `src/core/workspaceSignal.ts` did not distinguish SPT-verified `BepInEx/config` or `BepInEx/plugins/{spt,sptushonka}` from unrelated Unity BepInEx installs.
- Decision Notes: Shipped with strict quiet-outside-SPT guardrails. Added bounded `workspaceContains:**/user/mods/**` and `workspaceContains:**/BepInEx/plugins/spt*/**` activation events (never `**/*.json` or bare `BepInEx/**`), and recognized `BepInEx/config` only when SPT sibling or plugin markers exist. `user/profiles` remains excluded from diagnostic signals so hover and inline labels work on save files without false-positive warnings on modded items.

### IDEA-02: Bulk-Insert Node Children & Commented Snippets in Quick Search
- Status: `Shipped (v0.1.0)`
- Perspective: Config tweakers and mod authors editing blacklists, whitelists, loot tables, and trader filters.
- Original Gap: `src/vscode/quickSearch.ts` only inserted a bare 24-hex ID on accept, and `src/core/search.ts` lacked `@parent:<node>` filtering and transitive descendant expansion.
- Decision Notes: Shipped using `QuickPickItem.buttons` (commented single-ID insert and bulk insert of transitive non-`Node` descendants for any `node` or `handbookCategory`, with strict-JSON awareness) plus `@parent:<node>` filtering. `canSelectMany` stays `false` so pressing `Enter` remains 1-keystroke bare-ID insertion.

### IDEA-03: Profile Integrity Checker (Removed-Mod ID Detector)
- Status: `Refuted`
- Perspective: Players and support volunteers debugging `user/profiles/*.json` save files.
- Gap: Minified profile files exceed `MAX_SCAN_LINE_LENGTH` and mix instance `_id`s with template `_tpl`s.
- Decision Notes: Refuted. Because `SPT ID Lens` does not scan compiled `.dll` plugins or runtime-generated items (and works in snapshot mode without installed mods), valid items or quests from active mods can appear unknown against the vanilla database. Flagging them inside a save-repair tool risks misleading users into deleting active modded gear and corrupting profiles.

### IDEA-04: Plain-Text Inline Label Scanning for Logs & Notes
- Status: `Shipped (v0.1.0)`
- Perspective: Support helpers and modders reading server logs (`user/logs/*.log`, `BepInEx/LogOutput.log`), crash dumps, markdown notes, or untitled log pastes.
- Original Gap: `src/vscode/inlineLabels.ts` defaulted untitled files to `.jsonc` with `stripComments: true`, causing `//` in URLs or log prefixes to hide inline labels for the rest of the line.
- Decision Notes: Shipped. `.log`, `.txt`, `.md`, and untitled `plaintext`/`log`/`markdown` buffers render viewport-sliced inline labels with `stripComments: false` while diagnostics remain restricted to code and config extensions.

### IDEA-05: Copy Selection with Resolved Names
- Status: `Shipped (v0.1.0)`
- Perspective: Support helpers, bug reporters, and modders sharing log excerpts or config snippets with people who do not have SPT ID Lens installed.
- Original Gap: Inline labels existed only as editor decorations and could not be copied out as readable text.
- Decision Notes: Shipped as `sptIdLens.copySelectionWithNames` using automatic file-type formatting (`/* Name */` in code and JSONC files, `[Name]` in `.log`, `.txt`, `.md`, and plain-text buffers).

### IDEA-06: Peek / Open Raw SPT JSON & Clickable Hover Navigation
- Status: `Shipped (v0.1.0)`
- Perspective: Custom item, quest, trader, and weapon preset creators inspecting individual `_props`, slot filters, or quest conditions without opening 28-32 MB database files.
- Original Gap: `src/vscode/hoverProvider.ts` rendered compact metadata only (`md.isTrusted = false`) with no raw-JSON viewer or parent navigation.
- Decision Notes: Shipped with strict safety and performance boundaries. Raw JSON is extracted inside `indexer.worker.ts` routed directly by `entity.kind` (or from the pruned snapshot entry with a top banner in snapshot mode) and served via read-only `spt-id-lens://entity/<kind>/<id>.jsonc`. Hover links (`Inspect Raw JSON`, `Copy ID`, `Inspect Parent`, `Go to Declaration`) use scoped `md.isTrusted = { enabledCommands: [...] }` (never boolean `true`).

### IDEA-07: Workspace-Wide Broken ID Scan Command
- Status: `Shipped (v0.1.0)`
- Perspective: Mod authors verifying an entire mod repository before launching the SPT server, not just open editor tabs.
- Original Gap: `scanWorkspaceForDiagnostics()` existed in `src/core/diagnosticsEngine.ts` without a VS Code command, and closing tabs cleared diagnostics.
- Decision Notes: Shipped. Full workspace scans run off-thread inside `indexer.worker.ts` (skipping `SPT_Data`, `Aki_Data`, `SPT_Runtime`, `BepInEx/{core,cache,patchers}`, and `user/{logs,profiles,cache}`), wired to `sptIdLens.scanWorkspace` and a Status sidebar row, persisting results in the Problems panel across tab close.

### IDEA-08: Wrong-Kind (Semantic) ID Diagnostics
- Status: `Refuted`
- Perspective: Mod authors who accidentally paste a Trader ID into `_tpl` or an Item ID into `traderId`.
- Gap: `src/core/diagnosticsEngine.ts` checks catalog existence only, not key-to-kind matching.
- Decision Notes: Refuted. Custom mod schemas reuse keys ambiguously (`parentId`, `target`, `id`), and vanilla entities overlap kinds (`suit` vs `customization` in `sptLoader.ts`). Unknown-ID diagnostics paired with kind-boosted autocomplete (`IDEA-10`) avoid false-positive semantic noise.

### IDEA-09: Duplicate Custom ID & Vanilla-Collision Detection
- Status: `Shipped (Part 1, v0.1.0; Quick Fix in v1.2.0)` / `Refuted (Part 2)`
- Perspective: Mod authors defining custom items or quests in `.sptids*` files or copying templates.
- Original Gap: `.sptids` entries colliding with vanilla SPT IDs were silently shadowed by `Vanilla DB -> .sptids` precedence with no diagnostic.
- Decision Notes: Part 1 shipped as a zero-ambiguity warning (`sptIdLens.vanillaShadow`) whenever a `.sptids*` key already exists in the loaded vanilla catalog, and `v1.2.0` added a Quick Fix to inspect the shadowed vanilla entity and wired `.sptids*` vanilla-shadow checks into off-thread full workspace scans (`Scan Workspace`). Part 2 (flagging cross-file duplicate `_id`/`newId`/`customId` declarations) was refuted because valid multi-file mods routinely declare constants in code and mirror them in JSON fixtures or tests.

### IDEA-10: Expanded C# and SPT 4/5 Schema Autocomplete & Constant Helpers
- Status: `Shipped (v0.1.0, expanded v1.2.0)`
- Perspective: SPT 4.x and 5.0 C# server mod authors and BepInEx client modders.
- Original Gap: `SPT_ID_KEY_KIND_HINTS` mapped `parentid` to `'item'` instead of `'node'`, omitted SPT 4/5 and WTT mod keys, missed C# `MongoId` collection triggers, and offered no inline-comment Refactor Action.
- Decision Notes: Shipped `parentid: 'node'`, SPT 4/5 and WTT mod JSON keys (`itemToClone`, `baseItem`, `handbookId`, `handbookParentId`, `cloneId`, `barter_scheme`, etc.), strictly gated C# `MongoId` patterns, and an inline-comment Refactor Action restricted to comment-capable languages (`.cs`, `.ts`, `.js`, `.jsonc`, never strict `.json`).

### IDEA-11: Watch Valid ID Code Actions for `mod.watch.jsonc`
- Status: `Shipped (v0.1.0, refined v1.2.0)`
- Perspective: Mod authors pairing `spt-data-diff` with `spt-id-lens` to track vanilla IDs and parent categories their mod depends on.
- Original Gap: `src/vscode/codeActionProvider.ts` only offered Quick Fixes on unknown IDs, and `src/core/watchProfile.ts` did not parse or mutate `watchedParents` or `watchedIds`.
- Decision Notes: Shipped `watchedParents` parsing and comment-safe `addWatchedTargetToWatchProfile()` via `jsonc-parser`, exposing non-preferred Refactor Code Actions (`Add to watchedIds` / `Add to watchedParents`). In `v1.2.0`, both `Ignore in mod.watch.jsonc` and the watch Refactors use a per-folder in-memory check over `workspaceContext.getLoadedWatchProfileFiles()` with zero disk I/O in `provideCodeActions`.

### IDEA-12: `spt-data-diff` Report / Two-Snapshot Upgrade Overlay
- Status: `Refuted`
- Perspective: Mod maintainers migrating mods across SPT versions (3.11 -> 4.x -> 5.0).
- Gap: `spt-id-lens` loads one data source at a time rather than diffing two snapshots.
- Decision Notes: Refuted. `spt-data-diff`'s `SarifDiffRenderer` already emits complete SARIF 2.1.0 (`SDD001`-`SDD005`, `%SRCROOT%` relative paths, fix hints, and related locations) that VS Code's official SARIF Viewer renders natively.

### IDEA-13: Opt-In Multi-Mod Dependency `.sptids` Files
- Status: `Shipped (v0.1.0, expanded v1.2.0-v1.3.1)`
- Perspective: Authors building compatibility patches for large mod packs (WTT, Realism, custom traders).
- Decision Notes: Shipped as opt-in resource-scoped `sptIdLens.extraIdFiles` and `sptIdLens.indexInstalledMods` (default `false`), gated on `vscode.workspace.isTrusted` (`capabilities.untrustedWorkspaces: "limited"`) with UNC/device and `realpathSync` containment guards, worker-side WTT-CommonLib `db/*` indexing, and comment-safe `Export .sptids.jsonc from Mod`. In `v1.2.0`, added a one-click `Installed Mods` toggle directly in the Status sidebar (`sptIdLens.toggleIndexInstalledMods`). In `v1.3.0`, expanded WTT mod indexing (`db/Items/`, `db/locales/`, `db/Quests/`, trader `db/base.json`) and added whole-`user/mods/` export with portable `parentId` links and scan-cap warnings. In `v1.3.1`, raised the `.sptids*` read/edit/buffer cap to 10 MB with dynamic skip warnings.

### IDEA-14: Offline CLI & MCP Server Companion over `src/core`
- Status: `Shipped (v0.1.0, expanded v1.2.0)`
- Perspective: Modders using AI coding assistants that hallucinate 24-hex SPT MongoIds.
- Decision Notes: Shipped as a zero-dependency read-only NDJSON stdio JSON-RPC 2.0 MCP server bundled to `dist/mcp-server.js` inside the `.vsix` (preserving `engines.vscode: "^1.85.0"` and the `< 500 KB` `.vsix` cap), exposing 8 offline tools over `src/core/indexFacade.ts` with startup-locked `--data-source` and `--workspace` containment plus `sptIdLens.copyMcpConfig` (expanded in `v1.2.0` with a one-click `.vscode/mcp.json` format option).

### IDEA-15: Editor-Agnostic LSP Server over `src/core`
- Status: `Deferred`
- Perspective: SPT 4.x and 5.0 C# modders working primarily in JetBrains Rider, Visual Studio, or Neovim.
- Gap: VS Code extensions do not run in Rider or Visual Studio.
- Decision Notes: Deferred due to ongoing maintenance across multiple IDE SDKs and marketplaces. Keeping `src/core/**` pure TypeScript with zero `vscode` imports preserves the LSP seam cleanly if future demand justifies it.

### IDEA-16: Property-Value Search (`prop=`) in Quick Search & Browser
- Status: `Deferred`
- Perspective: Custom item, compatibility patch, and modpack authors looking up items by raw `_props` fields (e.g., `prop=ConflictingItems`, `prop=Caliber`, `prop=armorClass`).
- Gap: `Quick Search` and the Category Browser currently search by name, short name, ID, kind (`@item`, `@quest`, etc.), and `@parent:`, without filtering arbitrary `_props` keys or values.
- Decision Notes: Deferred to a future release. Because `CompactEntity` intentionally stays small (~6.7 MB for 22k+ entities) rather than holding full raw `items.json` in extension host RAM, implementing `prop=` cleanly should either run on-demand streaming queries inside `indexer.worker.ts` (live `SPT_Data` / snapshot) or index a small high-value allowlist of `_props` fields without regressing warm load time or memory budget.

### IDEA-17: Standalone JSON (`onLanguage:json`) Auto-Activation
- Status: `Refuted`
- Perspective: Players or modders opening a single standalone `.json` config file (outside a workspace with `.csproj`, `package.json`, `.sptids*`, `mod.watch.jsonc`, `SPT_Data/`, or `user/mods/`) on a second PC with a global snapshot configured.
- Gap: None of the 23 bounded `activationEvents` in `package.json` fire when opening a standalone `.json` file, and VS Code does not support setting-gated or content-gated activation events.
- Decision Notes: Refuted. Adding `onLanguage:json` is strictly broader than the explicitly banned `workspaceContains:**/*.json` and violates the bounded-activation contract (`tests/smoke.test.ts`). Opening any unrelated `.json` file in any non-SPT workspace would immediately activate `WorkspaceContext` crawls, synchronous drive probing (`discoverSptInstallsDetailed`), worker-thread hydration, and global editor listeners. Keep the 23 bounded activation events intact and direct standalone-file users to click the SPT ID Lens Activity Bar icon (`onView:sptIdLens.status`) or run `SPT ID Lens: Select Data Source` once; second-PC snapshot friction is addressed separately via safe single-snapshot folder fallback in `detectDataSource` and safe `defaultUri` browse recovery.
