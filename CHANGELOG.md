# Changelog

## [0.1.0] - Unreleased

### Added
- Non-blocking `worker_threads` indexer supporting live `SPT_Data` (SPT 3.x–5.0 layouts, UTF-8 BOM + JSONC, 1-locale lazy loading, all 16 catalog domains + `achievements.json` and `mainQuestNotes.json`) and native `.json.gz` v2 snapshots with gzip magic validation and 256 MB inflation cap.
- Content-addressed disk cache in `globalStorageUri` keyed by source file mtimes and sizes.
- Zero-data onboarding with auto-detection, native `viewsWelcome` panel, Status Sidebar, and Status Bar indicator.
- Rich hover tooltips (with `Snapshot (English display names)` badge in snapshot mode) and debounced viewport-capped inline labels.
- Quiet-outside-SPT diagnostics with false-positive guards (GUID/SHA boundary checks, comment stripping, `*.d.ts`/vendor/lockfile/`spt-data-diff` artifact exclusion, `ModDeclaredIds` self-ID suppression, and > 2,000-char minified line skipping).
- Comment-safe Quick Fixes for `.sptids.jsonc` and `mod.watch.jsonc` (`watch-profile.v2.schema.json` compliant via `jsonc-parser`).
- Quick Search & Insert (`@item`, `@quest`, `@trader`, `@location`, `@custom` filters), context-gated quote autocomplete (top 50 ranked matches with `isIncomplete: true`), and monotonic BSON MongoId generator.
- Bounded activation events (`user/mods/**`, `BepInEx/plugins/spt*/**`) and SPT-verified `BepInEx/config` / `BepInEx/plugins/{spt,sptushonka}` workspace signals (while keeping bare Unity `BepInEx` and `user/profiles` quiet).
- Plain-text inline labels (`stripComments: false`, `[Name]` rendering) for `.log`, `.txt`, `.md`, and untitled plain-text log pastes without emitting diagnostics on log/note files.
- **Copy Selection with Resolved Names** (`sptIdLens.copySelectionWithNames`) using auto-by-file-type formatting (`/* Name */` in code/JSONC; `[Name]` in logs/plain text).
- Worker-backed **Scan Workspace for Unknown IDs** (`sptIdLens.scanWorkspace` + Status Sidebar row) that skips SPT runtime/log/profile/cache directories, honors dirty open buffers, persists Problems diagnostics when tabs close, and updates or clears cleanly on edits and re-scans.
- Quick Search `@parent:<node>` transitive non-`Node` descendant filtering and `QuickPickItem.buttons` (`"<id>", // Name` and bulk descendant insertion while preserving single-Enter bare ID insert).
- `.sptids` vanilla-shadow diagnostics (`sptIdLens.vanillaShadow`) warning when a `.sptids*` entry key collides with a vanilla SPT catalog ID.
- Expanded SPT 4/5 autocomplete (`parentId` -> `node`, `handbookParentId`, `cloneId`, `barter_scheme`, and C# `MongoId` casts, `Parse`, collection initializers, SPT table indexers, and `.Contains(...)` triggers) plus Refactor Code Actions for inline `// Name` comments (comment-capable files only, never strict `.json`) and comment-safe `watchedIds` / `watchedParents` additions in `mod.watch.jsonc`.
- Kind-routed worker raw SPT JSON extraction (`sptIdLens.openRawJson`), read-only `spt-id-lens://entity/<kind>/<id>.jsonc` virtual JSONC tabs (full live `SPT_Data` JSON or pruned snapshot entry with top banner, auto-refreshing on data-source switches, with hover and inline labels enabled inside virtual tabs), and scoped hover action links (`Inspect Raw JSON` | `Copy ID` | `Inspect Parent` via `MarkdownString.isTrusted = { enabledCommands: [...] }`).
- Go-to-Definition (`F12` / `Ctrl+Click`) and inline Peek (`Alt+F12`) via `SptDefinitionProvider`: resolves vanilla SPT IDs to read-only `spt-id-lens://entity/<kind>/<id>.jsonc` virtual tabs (including recursive navigation inside raw JSON tabs), custom `.sptids*` IDs to exact key locations, and workspace C#/TS/JSON self-IDs to BOM-safe worker-collected declaration positions (filtering self-locations when a counterpart definition exists).
- 6-layer verification & dogfooding harness: `fast-check` parser/scanner property fuzzing, `ajv` draft-07/2020-12 schema validation for `.sptids*` and `mod.watch.jsonc`, V8 coverage (`test:coverage`), skip-if-absent multi-snapshot & `spt-data-diff` differential corpus suite (`test:corpus`), read-only `SptIdLensApi` + optional programmatic command args, isolated Extension Host E2E matrix (`test:host`), black-box installed `.vsix` smoke (`test:vsix`), and `F5` / `install:local` local dogfooding.
- Locked `v0.1.0` public contract suite verifying all 5 settings (including resource scopes), 9 commands, 17 bounded activation events, `schemas/sptids.v1.schema.json`, changelog version header, and Forge listing copy hygiene.

### Fixed
- Index `Achievement` quest rewards in live `SPT_Data` loading (matching `.json.gz` v2 snapshots) and skip `EscapeFromTarkov_Data` in game-root scans so full-install walks stay fast.
- Fail `parseJsoncText` on any JSONC syntax or truncation error so malformed files never produce partial cached indexes.
- Keep non-English snapshot locale warnings outside the cached English snapshot index payload so warnings are never duplicated or leaked across locale switches.
- Omit the remote `$schema` URL when creating fresh `.sptids.jsonc` files so VS Code validates offline via the bundled schema without HTTP 404 warnings.
- Match both `kind: 'custom'` and object-typed `.sptids` (`source: 'sptids'`) entries with `@custom` and `@sptids` search filters.
- Expand comment-stripping parity for C# `@$"..."`/`$@"..."`/`"""..."""` strings, JS/TS regex literals, `.cfg`/`.ini`/`.yml`/`.yaml` apostrophes, TOML multiline strings, and XML `<![CDATA[...]]>`.
- Cache comment-stripped document lines per version for viewport inline labels, gate autocomplete before collecting combined entities with cached entity reuse, and expand comment/string-stripped array lookback to 250 lines.
- Gate workspace SPT signals strictly on workspace/folder-scoped `sptIdLens.dataSource` and real SPT `.csproj` markers (never Global `dataSource` or bare `BepInEx`), and skip `SPT_Data`, `Aki_Data`, `SPT_Runtime`, `BepInEx/{core,cache,patchers}`, and `user/{logs,profiles,cache}` consistently.
- Move workspace self-ID collection into the background worker with debounced refresh on mod file saves and `sptIdLens.reloadDatabase`.
- Route Quick Fixes to the nearest nested `.sptids*` or `mod.watch.jsonc` and honor `workspaceFolderValue -> workspaceValue -> Global` scopes when updating `sptIdLens.inlineLabels.enabled`, `sptIdLens.locale`, and `sptIdLens.dataSource`.
- Harden pre-release security and reliability: block symlink/hidden-dir/out-of-workspace Quick Fix config writes, isolate multi-root SPT diagnostics/scans/self-IDs per folder and exclude external files, guard worker crash/exit recovery and teardown listeners, escape markdown autolinks/newlines/backticks in hover tooltips, prevent `*/` and multi-line `/*` comment breakout in inline annotations and snippets, bound autocomplete regex windows, validate `sptIdLens.locale` against path traversal, coalesce snapshot raw-JSON extraction with an 8 MB output cap and file-size caps, preserve BepInEx `.cfg` mid-line semicolon lists, re-evaluate closed workspace-scanned files from disk on "Don't Save", react to dirty `.sptids*`/`mod.watch.jsonc` buffers, and fall back to clipboard on read-only virtual tabs.
