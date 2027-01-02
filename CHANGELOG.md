# Changelog

## [1.3.2] - 2027-01-01

### Changed
- Item hover cards now honor SPT's `configs/ragfair.json` Flea blacklist rules (`dynamic.blacklist.custom`, `customItemCategoryList` when `enableCustomItemCategoryList` is enabled, `damagedAmmoPacks`, and `enableBsgList`) identically across live `SPT_Data` and v2 snapshots while keeping abstract `Node` and `QuestItem`-only hovers uncluttered.
- Bumped local disk index cache format (`CACHE_FORMAT_VERSION`) from `3` to `4` so existing caches refresh automatically with `configs/ragfair.json` Flea blacklist labels.

## [1.3.1] - 2026-12-31

### Added
- Depth-0 single-snapshot folder fallback in `detectDataSource` so pointing `sptIdLens.dataSource` at a folder containing a single valid `.json.gz` v2 snapshot resolves cleanly and emits a non-blocking warning recommending a direct file path (rejecting multi-snapshot ambiguity, symlinks/UNC/reparse points, non-gzip files, and `> 64 MB` compressed files).
- Safe `defaultUri` seeding for `Select Data Source` browse dialogs from trust-filtered `sptIdLens.dataSource` (or its existing parent directory), skipping UNC/device paths, symlinks, junctions, and untrusted workspace settings.

### Changed
- Raised the `.sptids*` read, re-export, Quick Fix, and open-buffer size cap from 2 MB to 10 MB with dynamic skip warnings (including `indexModDirectory` Pass 3) while keeping `mod.watch.jsonc` capped at 2 MB.
- Clarified `sptIdLens.dataSource` and `sptIdLens.extraIdFiles` setting descriptions for `.json.gz` snapshots and custom `.sptids*` files.

## [1.3.0] - 2026-12-31

### Added
- Optional 24-hex `parentId` field on `v1Entry` in `schemas/sptids.v1.schema.json` (keeping `schemaVersion: 1` and `additionalProperties: false`), emitted by `Export .sptids.jsonc from Mod` (resolving omitted or symbolic `parentId` from WTT `CustomItems` / `Items` / `CustomQuestItems` `itemTplToClone` and C# `NewItemFromCloneDetails` via the loaded vanilla index) so portable `.sptids.jsonc` files preserve hover parent links and Template Nodes hierarchy browsing.
- Installed `user/mods/` export support in `Export .sptids.jsonc from Mod` (`installedModsDir`, auto-detected `user/mods/` folders, and a QuickPick entry for the active live SPT install) using the 3,000-file / 100-mod installed-mods budget instead of the 1,500-file single-mod cap.
- Explicit scan-cap truncation warnings whenever `walkWorkspaceFiles` hits `maxFiles` or installed-mod indexing hits the 100-mod / 3,000-file budget, surfaced in Output logs and export completion warnings.

### Changed
- Expanded WTT mod indexing to support `db/Items/`, `db/locales/`, `db/Quests/`, and custom trader `db/base.json`, skip operational WTT offer/loadout/spawn files (`assort.json`, `CustomAssortSchemes`, `CustomBotLoadouts`, `CustomLootspawn*`, `CustomQuestZones`, etc.), preserve richer `kind`/`parentId` when merging legacy mod `.sptids` files, attach node-parented `custom` entities in the Template Nodes browser, and batch-write large `.sptids.jsonc` exports in linear time.

## [1.2.0] - 2026-12-28

### Added
- One-click Installed Mods toggle in the Status sidebar (`sptIdLens.toggleIndexInstalledMods`) showing live indexing state and external-ID counts.
- Status sidebar title icons (`Search & Insert ID`, `Reload Database`), a collapsed Tools group (`Generate MongoId`, `Export .sptids.jsonc from Mod`, `Copy MCP Server Config`), clickable Custom IDs (opening loaded `.sptids*` files or `sptIdLens.extraIdFiles` settings), clickable Diagnostics and Indexed IDs kind filters, and expandable Warnings.
- Ready-state Status Bar QuickPick action menu and an SPT ID Lens right-click editor submenu (`Open Raw SPT JSON`, `Peek Descendants`, `Search & Insert ID`, `Generate MongoId`, `Copy Selection with Resolved Names`), both hidden outside SPT workspaces, `spt-id-lens://` tabs, editors with recognized IDs, or an open SPT sidebar.
- Workspace self-ID hover cards with relative `file:line` badges and `Go to Declaration` jumps (`C#`, `TS`, `JS`, `JSON`), plus a Node/Handbook Category picker and leaf-item parent fallback for `Peek Descendants`.
- One-click `.vscode/mcp.json` (`"servers"`) copy option in `Copy MCP Server Config`, a vanilla-entity inspect Quick Fix on `sptIdLens.vanillaShadow` diagnostics, and expanded quote autocomplete for common WTT and mod JSON keys (`itemToClone`, `baseItem`, `handbookId`, `weapon`, `ammo`, `traders`, `quests`, etc.).

### Changed
- Split `category: "SPT ID Lens"` and concise titles across the 14 public commands, ordered all 7 settings (`1..7`) with `markdownDescription` text, and added a dark Marketplace `galleryBanner` (`#161B20`).
- Improved first-run setup: detected local SPT installs appear above manual browse options and save to User Settings by default (with a per-workspace option), a unique enclosing `workspace-parent` SPT install auto-loads even when other local installs exist, unconfigured multi-install Status Bar state shows `SPT: Pick Install (N found)`, `resolveSptDataPaths` recovers one level inside `database/*`, shallow auto-detect checks `~/SPT*`, `~/Games/SPT*`, and `~/Desktop/SPT*`, welcome/toast/filter copy uses plain language, and load errors offer `Select Data Source`, `Show Output`, and `Retry`.
- Overhauled hover cards and the Category Browser: hover cards now place clickable actions (`Inspect Raw JSON`, `Copy ID`, `Peek Descendants`, `Inspect Parent`) above stats and descriptions and pair `Handbook`/`Flea` (`Price`) and `Size`/`Weight` (`Size`) lines so actions never hide below the scroll fold; the Category Browser defaults to `Handbook Categories`, leaf clicks open raw JSON or jump straight to custom `.sptids`/WTT declarations, filters support `@item`/`@quest`/`@custom`/`@parent:"Assault rifle"` prefixes, `Clear Browser Filter` hides when unfiltered, Copy uses a quiet status-bar message, and bulk inserts above 50 IDs confirm first.
- Polished Quick Search, custom hovers, Quick Fixes, and mod export: Quick Search shows match counts, zero-match hints, `Inspect Raw JSON`, quoted `@parent:"Assault rifle"` queries, and strict-JSON quote awareness; custom/WTT hovers show source badges and `Go to Declaration` (`MapKey` renders as `Map Key`); `Ignore in mod.watch.jsonc` hides when no watch profile exists; and `Export .sptids.jsonc from Mod` lets single-folder workspaces browse external mods with progress and an `Open .sptids.jsonc` button.

### Fixed
- Abstract Template Nodes (`node` / `customizationNode`) no longer show placeholder `"Item"` short names in inline labels (`/* Assault rifle */` instead of `/* Item */`) or Quick Search / autocomplete pickers, and Quick Search no longer duplicates `Trader` alongside `Parent` on quests or `Size` on abstract nodes.
- `Reload Database` now retries the failed `sourcePath` after an auto-detected load error instead of prompting for a new data source, while automatic startup and settings-change load errors stay silent outside trusted SPT workspaces and never toast for superseded loads.
- Full off-thread workspace scans (`Scan Workspace for Unknown IDs`) now also report `.sptids*` vanilla-shadow warnings with the shadowed vanilla entity name (matching live editor diagnostics and MCP `spt_scan_workspace`), and routine file saves no longer trigger redundant background workspace rescans.
- Hardened multi-root `Select Data Source` workspace-folder targeting, multi-root SPT folder fallback (`getSptWorkspaceFolders()[0]` and `getActiveConfigResource`) for settings, Quick Fix targeting, and in-memory per-folder `mod.watch.jsonc` gating, Restricted Mode `Scan Workspace` trust prompts, async mod-export target re-checks and error handling, missing-file open prompts (`Reload Database`), strict-JSON bulk/descendant tooltips, UNC home-directory filtering, hover badge/parent formatting, and prototype-safe `ReadonlyMap` / `Object.hasOwn` lookups across core, hover stats, snapshot extraction, and VS Code helpers.
- Hardened installed-mod file-cap accounting across all scanned files, malformed trader `base.json` fallback during raw JSON extraction, explicit `Select Data Source` load-error reporting in non-SPT workspaces, C# raw string literal (`"""`) parsing in mod indexing, 2 MB capped reads, save-failure handling (`doc.save() === false`), and unsaved-buffer preservation across Quick Fixes and mod export, unconditional UNC/device gating with default root containment in workspace signal detection and directory walking, symlink-to-UNC blocking in data-source resolution and MCP startup (skipping workspace `.env` auto-discovery by default in MCP), and bounded gzip decompression for cached indexes.

## [1.1.0] - 2026-12-28

### Added
- Compact offline hover metadata (identical across live `SPT_Data` and v2 snapshots, zero extra disk I/O) for Locations (raid timer, bot cap, non-default level cap, extract/secret counts, access key, and boss roles), Traders (loyalty tiers, in-raid flag, suit count, and active insurance/repair services), Scav Case recipes (input cost, duration, and non-zero yields), Trader Suits (unlock requirements and cost, also merged onto matching `suiteId` customizations), Customizations (`BodyPart` and sorted `Side`), and Item Presets (part count and default-build badge).
- Expanded item, quest, and hideout hover cards within strict line-density limits: inline flea-blacklisted status on `Flea`, stack size (`> 1`) on `Size`, normalized armor coverage zones on `Armor`, restrictive-only container whitelists on `Capacity`, stimulator buff summaries from `globals.json`, grenade fuse/blast/cloud stats, magnified/thermal/NVG optics alongside `Mod Stats`, sparse non-default item flags (`Special slot only`, `Unremovable`), split quest reward unlocks and non-default quest/recipe flags (`Story`, `Can fail`, `Restartable`, `Locked`, `Continuous`).
- Friendly English language names in `SPT ID Lens: Select Locale` covering all 20 Tarkov/SPT locale codes (including non-ISO codes like `ge`, `ch`, `jp`, `kr`, `po`, `cz`, `tu`, `in`) and common ISO aliases while continuing to save raw locale codes to `sptIdLens.locale`.

### Changed
- Bumped local disk index cache format (`CACHE_FORMAT_VERSION`) from `2` to `3` so existing v1.0.0 caches refresh automatically with the expanded hover metadata.

## [1.0.0] - 2026-12-28

### Added
- Structured local SPT install discovery (`discoverSptInstallsDetailed`) honoring valid explicit `SPT_DATA_DIR` / trusted `.env` paths even when other drive installs exist, warning once in trusted SPT workspaces on stale explicit paths, and formatting distinguishing parent install folder labels (`formatInstallLabel`) in the data source picker, Status sidebar, and Status Bar tooltip.
- Dismissible SPT-workspace-only onboarding notices for missing local installs and overlapping ID hover providers (staying silent in non-SPT workspaces and Restricted Mode), plus a 1-line `spt-data-diff snapshot` tip in the snapshot picker.
- Broad `.sptids` format support and read-only language preference reuse: parses nested-locale `.sptids` objects (per-ID and locale-outer maps), PascalCase `Name`/`ShortName`/`Description`/`Type`/`Parent`/`ParentID` fields, and `<id> Name`/`ShortName`/`Description` suffix keys with active -> `en` -> first-locale fallback, Go-to-Definition, `sptIdLens.vanillaShadow` checks, zero JSON schema warnings, non-destructive sibling `.sptids.jsonc` Quick Fix/export write routing, and read-only fallback to `spt-id-highlighter.language` / `sptushonka-id-highlighter.language` when `sptIdLens.locale` is unset.

### Changed
- Promoted package and bundled MCP server version from `0.1.0` to `1.0.0` while preserving all existing settings, commands, views, MCP tools, and virtual URI contracts.
- Updated Marketplace and Forge storefront descriptions to highlight SPT 3.11-5.0 support, core inline/hover/raw JSON capabilities, and local offline `SPT_Data` usage up front.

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
