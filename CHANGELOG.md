# Changelog

## [1.0.0] - Unreleased

### Added
- Schema-synchronized legacy `.sptids` parity for switchers from `refringe.spt-id-highlighter` (`1.2.0`) and `drakiaxyz.sptushonka-id-highlighter` (`2.0.0`): parses per-ID locale maps, locale-outer blocks, PascalCase `Name`/`ShortName`/`Description`/`Type`/`Parent`/`ParentID` objects, and `<id> Name`/`ShortName`/`Description` suffix keys with active -> `en` -> first-locale fallback, Go-to-Definition, `sptIdLens.vanillaShadow` checks, and zero JSON schema warnings.
- Non-destructive Quick Fix and mod export write routing: targets sibling `.sptids.jsonc` whenever the nearest config is a legacy nested `.sptids` file, preventing hybrid-JSON corruption.
- Read-only locale fallback to `spt-id-highlighter.language` (and `sptushonka-id-highlighter.language`) when `sptIdLens.locale` has no explicit Global/Workspace/Folder value.
- Structured install discovery (`discoverSptInstallsDetailed`) honoring valid explicit `SPT_DATA_DIR` / trusted `.env` paths even when other drive installs exist, warning once in trusted SPT workspaces on stale explicit paths, and formatting distinguishing parent install folder labels (`formatInstallLabel`) in the data source picker, Status sidebar, and Status Bar tooltip.
- Dismissible SPT-workspace-only onboarding notices for zero local installs and enabled companion highlighter extensions (staying silent in non-SPT workspaces and Restricted Mode), plus a 1-line `spt-data-diff snapshot` hint in the snapshot picker and a "Switching from SPT ID Highlighter?" guide in `README.md`.

### Changed
- Promoted package and bundled MCP server version from `0.1.0` to `1.0.0` while preserving all existing settings, commands, views, MCP tools, and virtual URI contracts.
- Tightened Marketplace storefront description and keywords so inline labels, hover stats, raw JSON inspection, and SPT 3.11-5.0 support appear in the opening 75 characters.

## [0.1.0] - 2026-12-27

### Added
- Offline background worker indexer and local disk cache for live SPT 3.11-5.0 `SPT_Data` folders (all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`, UTF-8 BOM/JSONC support, lazy single-locale loading) and portable `spt-data-diff` `.json.gz` v2 snapshots.
- Auto-detection of local SPT installs, welcome prompts in both the Status and Browser sidebar views when unconfigured, a Status sidebar showing database, locale, trust, and scan state (with a click-to-manage Workspace Trust row in Restricted Mode), and an active Status Bar indicator.
- Offline hover cards with live and snapshot stat parity: entity name, parent, handbook and flea prices, grid size, ammo ballistics with `ProjectileCount` pellet counts, weapon handling, hard-plate and soft-armor classes, medical/food/container/key/mag/mod stats, quest prerequisites/objectives/rewards, hideout stages and crafts, plus clickable Inspect Raw JSON, Copy ID, Inspect Parent, and Peek Descendants links.
- Viewport inline labels (`/* ShortName */`) next to recognized 24-hex IDs in code, JSON, JSONC, and config files, plus `[Name]` labels in `.log`, `.txt`, `.md`, and untitled log pastes without emitting diagnostics on log or note files.
- Go-to-Definition and inline Peek (`Ctrl+Click`, `F12`, `Alt+F12`) opening read-only `spt-id-lens://entity/<kind>/<id>.jsonc` tabs for vanilla IDs (including recursive jumps inside raw JSON tabs and automatic reload on data-source switches) and jumping straight to `.sptids*`, trusted external mod, and workspace self-ID declarations.
- Interactive Category and Hierarchy Browser sidebar (`sptIdLens.browser`) for Template Nodes, Handbook Categories (with an `Uncategorized Items` bucket), and Entity Kinds with mode/filter status header, live filtering, item counts, 200-item pagination, inline Inspect/Insert/Copy/Bulk-Insert buttons, and Peek Descendants (`sptIdLens.browseCategories`, `sptIdLens.peekDescendants`).
- Trust-gated external mod indexing (`sptIdLens.extraIdFiles` and `sptIdLens.indexInstalledMods`, including WTT-CommonLib `db/*` layouts) behind VS Code Workspace Trust (`limited` Restricted Mode), plus comment-safe `Export .sptids.jsonc from Mod` (`sptIdLens.exportSptIdsFromMod`).
- Quiet-outside-SPT unknown-ID diagnostics gated on positive workspace-scoped SPT signals (staying silent in unrelated repos, bare `BepInEx` installs, and `user/profiles`), skipping GUIDs, SHA hashes, comments, lockfiles, build outputs, and workspace self-IDs, flagging `.sptids*` vanilla shadows, and running off-thread full workspace scans (`sptIdLens.scanWorkspace`).
- Comment-safe Quick Fixes and Refactor actions to add unknown IDs to `.sptids.jsonc` (validated offline via the bundled schema) or `mod.watch.jsonc` (`ignoredIds`), annotate recognized IDs with trailing `// Name` comments in comment-capable languages, and add IDs or parent nodes to `watchedIds` / `watchedParents`.
- Quick Search (`sptIdLens.quickSearch`) with kind, `@parent:<node>`, and `@custom` filters plus bare, commented, and bulk-descendant insertion, quote autocomplete on SPT 4/5 JSON keys and C# `MongoId` expressions, Copy Selection with Resolved Names (`sptIdLens.copySelectionWithNames`), and monotonic 24-hex BSON MongoId generation (`sptIdLens.generateMongoId`).
- Bundled offline stdio MCP server (`dist/mcp-server.js`) exposing 8 read-only tools (`spt_lookup_id`, `spt_search_entities`, `spt_get_raw_entity`, `spt_list_descendants`, `spt_scan_workspace`, `spt_generate_mongoid`, `spt_annotate_text`, `spt_get_index_summary`) with startup-locked paths plus one-click Copy MCP Server Config (`sptIdLens.copyMcpConfig`).
