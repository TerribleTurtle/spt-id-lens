# SPT ID Lens — Feature Ideas, Gaps & Triage Backlog

This document captures alternative user perspectives, concrete gaps observed in the v1 (`0.1.0`) codebase, and candidate post-v1 capabilities. Each item includes explicit **counter-arguments / refutation criteria** so it can be **Promoted** (scheduled for implementation), **Deferred** (parked for a later milestone), or **Refuted** (explicitly rejected with rationale).

## Triage Summary

| ID | Proposal | Primary Perspective | Scope Fit | Status |
| :--- | :--- | :--- | :--- | :--- |
| [IDEA-01](#idea-01-config-tweaker--profile-activation--workspace-signals) | Config-tweaker & profile activation + workspace signals | Modpack Curators / Config Tweakers | Small (`package.json`, `workspaceSignal.ts`) | `Proposed` |
| [IDEA-02](#idea-02-bulk-insert-node-children--commented-snippets-in-quick-search) | Bulk-insert parent-node children & commented snippets | Modpack Curators / Config Tweakers | Medium (`search.ts`, `quickSearch.ts`) | `Proposed` |
| [IDEA-03](#idea-03-profile-integrity-checker-removed-mod-id-detector) | Profile integrity checker (removed-mod ID detector) | Profile Surgeons / Save Debuggers | Medium (`core` + command/view) | `Proposed` |
| [IDEA-04](#idea-04-plain-text-inline-label-scanning-for-logs--notes) | Plain-text inline labels for `.log` / `.txt` / `.md` | Log Triage & Support Helpers | Tiny (`scanner.ts`, `inlineLabels.ts`) | `Proposed` |
| [IDEA-05](#idea-05-copy-selection-with-resolved-names) | "Copy Selection with Resolved Names" command | Log Triage & Support Helpers | Small (`core` + command) | `Proposed` |
| [IDEA-06](#idea-06-peek--open-raw-spt-json--clickable-hover-navigation) | Virtual "Peek Raw SPT JSON" viewer & clickable hover links | Custom Content & Quest Designers | Medium–Large (worker + virtual FS) | `Proposed` |
| [IDEA-07](#idea-07-workspace-wide-broken-id-scan-command) | Wire existing workspace-wide scan to a command | Mod Authors / CI Parity | Small (`diagnosticsProvider.ts`, `extension.ts`) | `Proposed` |
| [IDEA-08](#idea-08-wrong-kind-semantic-id-diagnostics) | Wrong-kind (semantic) ID diagnostics | Mod Authors & Content Designers | Medium (`diagnosticsEngine.ts`, `completionEngine.ts`) | `Proposed` |
| [IDEA-09](#idea-09-duplicate-custom-id--vanilla-collision-detection) | Duplicate custom ID & vanilla-shadow detection | Mod Authors & Content Designers | Small–Medium (`selfIds.ts`, `diagnosticsEngine.ts`) | `Proposed` |
| [IDEA-10](#idea-10-expanded-c-and-spt-45-schema-autocomplete--constant-helpers) | Expanded C# / SPT 4–5 autocomplete & comment/constant actions | SPT 4–5 C# Server Mod Authors | Small–Medium (`completionEngine.ts`, `codeActionProvider.ts`) | `Proposed` |
| [IDEA-11](#idea-11-watch-valid-id-code-actions-for-modwatchjsonc) | "Add to `watchedIds` / `watchedParents`" Code Actions | `spt-data-diff` Users / Maintainers | Small (`codeActionProvider.ts`, `watchProfile.ts`) | `Proposed` |
| [IDEA-12](#idea-12-spt-data-diff-report--two-snapshot-upgrade-overlay) | `spt-data-diff` report / two-snapshot upgrade overlay | SPT Upgrade Maintainers | Large (new loader + diagnostics/decorations) | `Proposed` |
| [IDEA-13](#idea-13-opt-in-multi-mod-dependency-sptids-files) | Opt-in multi-mod `.sptids` dependency imports | Multi-Mod / Framework Authors | Small–Medium (`sptidsLoader.ts`, settings) | `Proposed` |
| [IDEA-14](#idea-14-offline-cli--mcp-server-companion-over-srccore) | Offline CLI / MCP server over pure `src/core` | AI Coding Agents & Automation | Medium (separate entrypoint / package) | `Proposed` |
| [IDEA-15](#idea-15-editor-agnostic-lsp-server-over-srccore) | Editor-agnostic LSP wrapper for Rider / VS / Neovim | Non-VS Code C# Modders | Large (separate server + editor clients) | `Proposed` |

---

## Detailed Proposals

### IDEA-01: Config-Tweaker & Profile Activation + Workspace Signals
- **Status:** `Proposed`
- **Perspective:** Modpack curators and power players who open `user/mods/<mod>/config/`, `BepInEx/config/`, or `user/profiles/` directly in VS Code rather than a C#/TS mod repository.
- **Current Gap:** `package.json` activation events only fire on `mod.watch.jsonc`, `.sptids*`, `SPT_Data/**`, `*.csproj`, `package.json`, view open, or command execution. `src/core/workspaceSignal.ts` checks `user/mods` but not `BepInEx/config` or `user/profiles`.
- **Proposal:** Expand `detectSptWorkspaceSignal()` to recognize `BepInEx/config` and `user/profiles` paths, and consider whether safe, low-noise activation events (or clear onboarding guidance) should cover config-only folders.
- **Refutation / Risks:** Adding broad `workspaceContains:**/*.json` or `**/*.cfg` activation events would violate quiet-outside-SPT startup discipline and wake the extension in unrelated repos. Any activation change must stay strictly bounded (e.g., `workspaceContains:**/BepInEx/**` or `workspaceContains:**/user/mods/**`).
- **Decision Notes:** _Pending triage._

---

### IDEA-02: Bulk-Insert Node Children & Commented Snippets in Quick Search
- **Status:** `Proposed`
- **Perspective:** Config tweakers and mod authors editing blacklists, whitelists, loot tables, and trader filters.
- **Current Gap:** `src/vscode/quickSearch.ts` is single-select and inserts only the bare 24-hex ID. `src/core/search.ts` searches `parentName` as a token but has no `@parent:<node>` filter or "insert all descendants of node" workflow.
- **Proposal:**
  1. Support multi-select or secondary action buttons in Quick Search (e.g., Insert Bare ID, Insert `"<id>", // Name`, or Insert All Children of a `node` / `handbookCategory`).
  2. Add an `@parent:` filter or node-expansion pick so users can grab all mechanical keys or a specific caliber's ammo in one action.
- **Refutation / Risks:** Multi-select QuickPick adds UI complexity and can slow down the 1-Enter muscle memory for single-ID lookup. Keep single-Enter bare-ID insertion as the default path and put commented/bulk insert behind secondary QuickPick buttons or a separate command.
- **Decision Notes:** _Pending triage._

---

### IDEA-03: Profile Integrity Checker (Removed-Mod ID Detector)
- **Status:** `Proposed`
- **Perspective:** Players and support volunteers debugging broken `user/profiles/*.json` save files (e.g., infinite loading screens caused by leftover modded item `_tpl`s or quest IDs after uninstalling a mod).
- **Current Gap:** `src/core/scanner.ts` skips lines longer than `MAX_SCAN_LINE_LENGTH` (2,000 chars), which skips minified profile files. General diagnostics also are not tailored to profile JSON structure (distinguishing random inventory instance `_id`s and `parentId` references from template `_tpl`, `qid`, or trader references).
- **Proposal:** Add an explicit on-demand command ("Inspect Profile JSON for Unknown SPT IDs") that parses the active JSON file structurally (handling minified files safely with a size cap), ignores instance `_id`s and intra-profile `parentId`s, and reports only unresolved `_tpl`, quest, trader, hideout, or customization IDs.
- **Refutation / Risks:** Profile JSONs can be several megabytes and vary slightly across SPT 3.x–5.0 versions. Must run in the worker or via streaming/bounded parsing to avoid freezing the extension host, and should stay opt-in (command-triggered) rather than running live on every keystroke.
- **Decision Notes:** _Pending triage._

---

### IDEA-04: Plain-Text Inline Label Scanning for Logs & Notes
- **Status:** `Proposed`
- **Perspective:** Support helpers and modders reading server logs (`user/logs/*.log`, `BepInEx/LogOutput.log`), crash dumps, or markdown notes in VS Code.
- **Current Gap:** `src/vscode/inlineLabels.ts` runs on any visible file/untitled editor, calling `scanMongoIdOccurrences(..., { stripComments: true })`. In `src/core/scanner.ts`, `stripCommentsPreservingPositions()` defaults to C-style `//` stripping for unrecognized extensions (`.log`, `.txt`, `.md`), causing any 24-hex ID after `//` (such as URLs or log prefixes) on the same line to lose its inline label.
- **Proposal:** Treat `.log`, `.txt`, `.md`, and extensionless plain-text documents as `stripComments: false` during inline-label scanning (while keeping diagnostics restricted to `SUPPORTED_SCAN_EXTENSIONS`).
- **Refutation / Risks:** Very low risk; only affects inline decoration rendering on non-code text files. Only edge case is a `.txt` file containing commented-out JSON where a user might see labels on commented IDs—which is usually desirable in logs and notes anyway.
- **Decision Notes:** _Pending triage._

---

### IDEA-05: "Copy Selection with Resolved Names"
- **Status:** `Proposed`
- **Perspective:** Discord/GitHub support helpers, bug reporters, and modders sharing log excerpts or config snippets with people who do not have SPT ID Lens installed.
- **Current Gap:** Inline labels exist only as editor decorations and cannot be copied out as readable text.
- **Proposal:** Add a command ("SPT ID Lens: Copy Selection with Resolved Names") that copies the active selection (or current line) to the clipboard with each recognized 24-hex ID annotated (e.g., `5448fb534bdc2d6c0f8b4567 /* Salewa */` or `[Salewa]`).
- **Refutation / Risks:** Adds one more command to the Command Palette; keep it lightweight with zero new settings or activation changes (or only activate via `onCommand`). Note: adding a new command touches the frozen command surface and should be batched for v1.1+.
- **Decision Notes:** _Pending triage._

---

### IDEA-06: Peek / Open Raw SPT JSON & Clickable Hover Navigation
- **Status:** `Proposed`
- **Perspective:** Custom item, quest, trader, and weapon preset creators who currently open 28–32 MB `items.json` or `quests.json` files just to inspect one object's `_props`, slot filters, or quest conditions.
- **Current Gap:** `src/vscode/hoverProvider.ts` renders compact metadata and a 320-char description with `md.isTrusted = false`. Users cannot click a parent ID to inspect it, see which quests/crafts reference an item, or view the full raw JSON block from `SPT_Data`.
- **Proposal:**
  1. Register a read-only `TextDocumentContentProvider` (`spt-id-lens://entity/<kind>/<id>.json`) that extracts a single entity's raw JSON from live `SPT_Data` via the worker on demand (gracefully unavailable with clear message in snapshot mode).
  2. Enable trusted command links (strictly scoped to extension-owned commands via `enabledCommands` on `MarkdownString`) in hover tooltips for `Inspect Raw JSON`, `Copy ID`, and `Inspect Parent`.
  3. Optionally pre-index lightweight reverse links (e.g., quests/crafts referencing an item) if memory stays within budget.
- **Refutation / Risks:**
  - `md.isTrusted` must strictly use `{ enabledCommands: [...] }` (never `true`) to avoid command-injection risk from localized strings.
  - Extracting raw JSON from a 32 MB `quests.json` on demand requires careful streaming or byte-offset indexing in the worker so it does not re-parse 32 MB per click or blow up the disk cache.
  - Unavailable in `.json.gz` snapshot mode (which stores pruned entities, not raw `_props`).
- **Decision Notes:** _Pending triage._

---

### IDEA-07: Workspace-Wide Broken ID Scan Command
- **Status:** `Proposed`
- **Perspective:** Mod authors who want to verify an entire mod repository before launching the SPT server, not just files currently open in editor tabs.
- **Current Gap:** `scanWorkspaceForDiagnostics()` is already implemented and tested in `src/core/diagnosticsEngine.ts`, but `src/vscode/diagnosticsProvider.ts` only runs `evaluateFileDiagnostics()` on currently open `vscode.workspace.textDocuments`.
- **Proposal:** Expose a command ("SPT ID Lens: Scan Workspace for Unknown IDs") and a clickable row in the Status Sidebar that runs `scanWorkspaceForDiagnostics()` asynchronously (ideally in the worker or chunked) and publishes results to the VS Code Problems panel.
- **Refutation / Risks:** Running synchronously on the extension host over a huge workspace (like a full SPT install root containing `SPT_Data` or `user/mods/`) could stall the UI or produce thousands of diagnostics. Must skip `SPT_Data/` and enforce file-count / cancellation limits, or run inside the worker thread.
- **Decision Notes:** _Pending triage._

---

### IDEA-08: Wrong-Kind (Semantic) ID Diagnostics
- **Status:** `Proposed`
- **Perspective:** Mod authors and config/quest editors who accidentally paste a valid Trader ID into `_tpl`, an Item ID into `traderId`, or an Item ID into `handbookParentId`.
- **Current Gap:** `src/core/diagnosticsEngine.ts` checks only catalog existence (`index.hasCatalogId(occ.id)`). `src/core/completionEngine.ts` already defines `SPT_ID_KEY_KIND_HINTS`, so the extension knows expected kinds for common keys but does not validate them.
- **Proposal:** Emit a softer diagnostic (Info or Warning with a distinct code, e.g., `sptIdLens.kindMismatch`) when a recognized vanilla ID's `EntityKind` clearly contradicts a high-confidence JSON/code key (e.g., `traderId` holding an `item`, `_tpl` holding a `trader` or `quest`).
- **Refutation / Risks:** False-positive risk if key names are reused ambiguously across custom mod schemas (e.g., `parentId` can be a `node` in `items.json`, an instance `_id` in inventory/presets, or a `handbookCategory` in `handbook.json`). Restrict strictly to unambiguous keys (`_tpl`, `itemTplToClone`, `traderId`, `questId`, `suiteId`, `achievementId`, `handbookParentId`) and make it opt-outable if noisy.
- **Decision Notes:** _Pending triage._

---

### IDEA-09: Duplicate Custom ID & Vanilla-Collision Detection
- **Status:** `Proposed`
- **Perspective:** Mod authors creating custom items, quests, presets, or traders by copy-pasting JSON/C# templates.
- **Current Gap:** `src/core/selfIds.ts` collects declared custom IDs into a `Set<string>` solely to suppress unknown-ID warnings, discarding declaration locations and duplicate counts. `.sptids` entries that duplicate a vanilla ID are silently shadowed (`Vanilla DB -> .sptids` precedence) with no warning.
- **Proposal:**
  1. Warn when `.sptids*` defines an ID that already exists in the loaded vanilla SPT database (collision / accidental override).
  2. Optionally flag when the same non-vanilla ID is declared via `_id` / `newId` / `customId` in two distinct template definitions across a mod workspace.
- **Refutation / Risks:** Legitimate multi-file mods sometimes declare a constant `CustomId` in one file and reference `_id` in a JSON fixture or test file. Tracking declarations vs. references cleanly requires careful heuristics so it doesn't recreate false alarms. Warning on `.sptids`-vs-vanilla collisions is zero-ambiguity and much safer as a first step.
- **Decision Notes:** _Pending triage._

---

### IDEA-10: Expanded C# and SPT 4/5 Schema Autocomplete & Constant Helpers
- **Status:** `Proposed`
- **Perspective:** Modern SPT 4.x / 5.0 C# server mod authors and BepInEx client modders.
- **Current Gap:**
  - `src/core/completionEngine.ts` `SPT_ID_KEY_KIND_HINTS` currently maps `parentid: 'item'` (often `node` in SPT item creation) and omits common keys such as `handbookparentid`, `target`, `traders`, `barter_scheme`, and `cloneid`.
  - Quote trigger does not recognize C# dictionary indexers (`items["..."]`), `Contains("...")`, or `HashSet<MongoId> { "..." }`.
  - No Code Action exists to annotate a raw magic string with an inline comment (`// Salewa`) for teammates who do not use VS Code.
- **Proposal:**
  1. Audit and expand `SPT_ID_KEY_KIND_HINTS` and C# trigger patterns (`["`, `Contains("`, collection initializers for `MongoId`).
  2. Add a refactoring Code Action on any valid ID: "Insert inline name comment (`// <Name>`)" (for `.cs`, `.ts`, `.js`, `.jsonc`).
- **Refutation / Risks:** Over-broad quote triggers (like any `["` in C# or JS) could pop up SPT items inside unrelated dictionary lookups. Keep automatic quote triggers strictly gated to SPT-specific symbols/keys or `MongoId`-typed constructs, while keeping `Ctrl+Space` available everywhere.
- **Decision Notes:** _Pending triage._

---

### IDEA-11: "Watch Valid ID" Code Actions for `mod.watch.jsonc`
- **Status:** `Proposed`
- **Perspective:** Mod authors using `spt-data-diff` alongside `spt-id-lens` to track vanilla items/parents their mod depends on.
- **Current Gap:** `src/vscode/codeActionProvider.ts` only provides Quick Fixes for *unknown* IDs (`Add to .sptids.jsonc`, `Ignore in mod.watch.jsonc`). There is no Code Action on a *valid* vanilla ID to add it to `watchedIds` or `watchedParents` in `mod.watch.jsonc`.
- **Proposal:** When the cursor is on a recognized vanilla ID in an SPT workspace (especially when `mod.watch.jsonc` already exists), offer a non-preferred Refactor/Quick Action: `Add "<id>" to watchedIds in mod.watch.jsonc` (or `watchedParents` for `node` entities), mutating comment-safely via `jsonc-parser`.
- **Refutation / Risks:** Minor lightbulb clutter on every valid ID if offered aggressively. Mitigate by using `CodeActionKind.Refactor` (or only surfacing when `mod.watch.jsonc` is present in the workspace and the ID is not already watched).
- **Decision Notes:** _Pending triage._

---

### IDEA-12: `spt-data-diff` Report / Two-Snapshot Upgrade Overlay
- **Status:** `Proposed`
- **Perspective:** Mod maintainers migrating mods across SPT versions (e.g., 3.11 -> 4.0 -> 5.0).
- **Current Gap:** `spt-id-lens` currently loads a single `SPT_Data` or `.json.gz` snapshot, so it can tell whether an ID exists in one version, but not whether it was *removed, reparented, renamed, or repriced* relative to an older baseline.
- **Proposal:** Allow pointing a workspace setting (or command) at an `spt-data-diff` JSON/SARIF diff report (or baseline snapshot) to overlay inline warnings/hover badges on IDs in the mod that changed between versions.
- **Refutation / Risks:** Significant scope expansion that overlaps with `spt-data-diff`'s own SARIF output (which VS Code's SARIF Viewer extension can already render). Worth evaluating whether native SARIF export from `spt-data-diff` already solves 80% of this without duplicating diff logic in `spt-id-lens`.
- **Decision Notes:** _Pending triage._

---

### IDEA-13: Opt-In Multi-Mod Dependency `.sptids` Files
- **Status:** `Proposed`
- **Perspective:** Authors building add-on mods or compatibility patches for large ecosystem packs (e.g., WTT, Realism, custom traders/weapons).
- **Current Gap:** Automatic `user/mods/` scanning was intentionally excluded from v1 (broken by SPT 4–5 compiled `.dll` mods, unavailable in snapshot mode, and risks catalog poisoning). However, workspaces currently only load `.sptids*` files from their own workspace folders.
- **Proposal:** Add an opt-in setting (e.g., `sptIdLens.extraIdFiles: string[]`) accepting relative/absolute paths to shared `.sptids.jsonc` files published by dependency mods, loaded with clear provenance badges in hover tooltips.
- **Refutation / Risks:** Adds path-resolution and file-watcher surface area (external files outside workspace folders). Needs strict schema validation and a clear precedence rule (`vanilla DB -> workspace .sptids -> extraIdFiles -> ignoredIds`).
- **Decision Notes:** _Pending triage._

---

### IDEA-14: Offline CLI & MCP Server Companion over `src/core`
- **Status:** `Proposed`
- **Perspective:** Modders using AI coding assistants (Cursor, Copilot, Claude Code, Antigravity) that regularly hallucinate 24-hex SPT MongoIds.
- **Current Gap:** `src/core/**` is already pure TypeScript with zero `vscode` imports, yet its lookup, search, diagnostic, and MongoId-generation capabilities are only accessible inside the VS Code GUI.
- **Proposal:** Expose a lightweight read-only CLI and/or MCP server (as a separate package or secondary build target sharing `src/core`) providing `lookup`, `search`, `validate_file`, and `generate_mongoid` backed by the same local `SPT_Data` / `.json.gz` snapshot and disk cache.
- **Refutation / Risks:** Separate distribution/packaging lifecycle (npm vs. VS Code Marketplace) and potential overlap with `spt-data-diff` CLI. Should only be promoted if there is real demand beyond VS Code, and must not bloat the `.vsix` bundle.
- **Decision Notes:** _Pending triage._

---

### IDEA-15: Editor-Agnostic LSP Server over `src/core`
- **Status:** `Proposed`
- **Perspective:** SPT 4.x / 5.0 C# mod authors who primarily develop in JetBrains Rider, Visual Studio, or Neovim rather than VS Code.
- **Current Gap:** VS Code extensions cannot run in Rider or Visual Studio, even though the core indexing, hover formatting, search, completion, and diagnostics logic is editor-agnostic TypeScript.
- **Proposal:** Wrap `src/core/**` in a standard Language Server Protocol (LSP) stdio server so thin client plugins for Rider, Visual Studio, Neovim, or Zed can reuse the exact same offline engine.
- **Refutation / Risks:** High maintenance cost across multiple IDE ecosystems (JetBrains plugin SDK, Visual Studio VSIX, marketplace accounts) and LSP cannot natively express every VS Code UX element (Status Sidebar, custom QuickPick). Best deferred unless Rider/VS demand strongly justifies multi-IDE maintenance.
- **Decision Notes:** _Pending triage._
