<img src="assets/icon.png" alt="SPT ID Lens" width="72" height="72" align="right" />

# SPT ID Lens

[![CI](https://github.com/TerribleTurtle/spt-id-lens/actions/workflows/ci.yml/badge.svg)](https://github.com/TerribleTurtle/spt-id-lens/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TerribleTurtle/spt-id-lens)](https://github.com/TerribleTurtle/spt-id-lens/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/TerribleTurtle/spt-id-lens/blob/main/LICENSE)

Offline VS Code extension and local MCP server for Single Player Tarkov (SPT 3.11-5.0) modders. Point it at your local `SPT_Data` folder or a portable `spt-data-diff` `.json.gz` v2 snapshot to turn 24-hex MongoIds across JSON, JSONC, C#, TypeScript, configs, and server logs into readable names, item and quest stats, raw JSON tabs, and verified offline lookups for AI coding assistants.

## Preview

![SPT ID Lens workbench showing Status sidebar, Handbook Category Browser, inline labels, custom .sptids entry, and rich CPC MOD.1 armor hover card](assets/preview-workbench.png)

![SPT ID Lens Peek Descendants picker listing all 196 weapons from the Handbook Category Browser with one-click bulk insert](assets/preview-descendants.png)

Recognized 24-hex IDs show inline labels in the active viewport without editing your files:

```jsonc
{
  "weapon": "5447a9cd4bdc2dbd208b4567" /* M4A1 */,
  "ammo":   "59e690b686f7746c9f75e848" /* M995 */,
  "med":    "544fb45d4bdc2dee738b4568" /* Salewa */
}
```

Works in `.json`, `.jsonc`, `.cs`, `.ts`, `.js`, `.cfg`, `.ini`, `.toml`, `.yaml`, and `.xml`, plus `.log`, `.txt`, `.md`, and untitled log pastes (`[Name]`).

Hovering an ID shows offline stats with identical values on live `SPT_Data` and v2 snapshots:

> **Ars Arma CPC MOD.1 plate carrier (A-TACS FG)** (CPC MOD.1)  
> `Item` · `5e4ac41886f77406a511c9a8`
>
> **Parent:** Chest rig (`5448e5284bdc2dcb718b4567`)  
> **Handbook:** 3,950 ₽  
> **Flea:** 210,360 ₽  
> **Size:** 4×3  
> **Armor:** Plates Class 5 · Soft Class 3 · Dur 240  
> **Penalties:** Ergo -1  
> **Capacity:** 23 slots (11 grids)  
> **Weight:** 2.75 kg
>
> `Inspect Raw JSON` | `Copy ID` | `Inspect Parent`

Hover cards cover ammo ballistics (using `ProjectileCount` for pellet vs slug rounds), flea-blacklisted status and stack sizes, weapon caliber/RPM/ergo/recoil/default ammo, hard-plate and soft-armor classes with coverage zones, stimulator buffs, grenades, magnified/thermal/NVG optics, filtered containers, medical HP and treated conditions, consumables, keys, mags, weapon mods, quest prerequisites/objectives/flags/split reward unlocks, hideout stages, locked/continuous crafts, Scav Case costs and yields, plus compact summaries for locations, traders, suits, customizations, and item presets.

## Quickstart

1. Install SPT ID Lens (`terribleturtle.spt-id-lens`) from VS Code Marketplace, or for VSCodium, Cursor, and Antigravity download the `.vsix` file from [GitHub Releases](https://github.com/TerribleTurtle/spt-id-lens/releases/latest) and run Extensions -> Install from VSIX.
2. Open an SPT mod folder. With `sptIdLens.autoDetect` on (default), the extension checks `SPT_DATA_DIR`, trusted workspace `.env` and parent folders, and common local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`, `~/SPT*`, `~/Games/SPT*`, and `~/Desktop/SPT*`). You can also run `SPT ID Lens: Select Data Source` to pick a detected SPT install (saved as your User default, with a per-workspace option on each row), browse for an SPT folder, or load a portable `spt-data-diff` `.json.gz` v2 snapshot.
3. Hover any 24-hex ID for stats (or workspace self-ID declaration info), right-click in an SPT editor to open the SPT ID Lens menu, click the Status Bar item for quick actions, or use `Ctrl+Click`, `F12`, or `Alt+F12` to open or inline-peek a read-only `spt-id-lens://` raw JSON tab (or jump straight to a `.sptids*`, C#, TypeScript, or JSON declaration).
4. Open the SPT ID Lens Activity Bar icon to search or reload from the Status title bar, open loaded `.sptids*` files, toggle Installed Mods (`user/mods/`), browse Handbook Categories, Template Nodes, and Entity Kinds, scan the workspace for unknown IDs, or expand Tools to generate MongoIds, export `.sptids.jsonc` from a mod folder, or copy your local MCP server config.

To stay quiet in non-SPT repositories, the extension does not auto-activate on generic `*.json` files, and hides both the Status Bar indicator and right-click editor menu unless you are in an SPT workspace, viewing an `spt-id-lens://` tab, editing a file with recognized SPT IDs, or have the SPT sidebar open. If your workspace contains only loose `.json` files (no `.csproj`, `package.json`, `.sptids*`, `mod.watch.jsonc`, `SPT_Data`, `user/mods/`, or `BepInEx/plugins/spt*/`), click the SPT ID Lens sidebar icon or run any SPT ID Lens command once to activate it.

## What it does

- Indexes local `SPT_Data` (all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`, lazy single-locale loading with friendly language names in `Select Locale`) or portable `spt-data-diff` `.json.gz` v2 snapshots in a Node `worker_threads` worker with a local disk cache (~50 ms cached load for 22k+ SPT 5.0 entities).
- Opens read-only `spt-id-lens://entity/<kind>/<id>.jsonc` tabs on `Ctrl+Click` / `F12` / `Alt+F12` for vanilla IDs (including recursive navigation inside raw JSON tabs), and provides hover cards plus direct `Go to Declaration` jumps for `.sptids*` keys, trusted external mod IDs, and workspace self-IDs.
- Adds a Browser sidebar view opening on Handbook Categories by default (with an `Uncategorized Items` bucket), plus Template Nodes and Entity Kinds, with live `@item`/`@quest`/`@trader`/`@node`/`@custom`/`@parent:` filtering, clickable leaf inspection (raw JSON or custom declaration jump), item counts, 200-item pagination, inline Inspect/Insert/Copy/Bulk-Insert buttons (with confirmation above 50 IDs), and Peek Descendants (automatically resolving a hovered item's parent or offering a Node/Handbook picker when invoked without a container ID).
- Supports opt-in indexing of external `.sptids*` files (`sptIdLens.extraIdFiles`) and installed `user/mods/` folders (`sptIdLens.indexInstalledMods`, covering all 5 WTT-CommonLib `db/*` layouts, toggleable directly from the Status sidebar) behind VS Code Workspace Trust (`limited` Restricted Mode) with UNC, device, and symlink guards, custom hover source badges and `Go to Declaration` links, plus comment-safe `Export .sptids.jsonc from Mod` for workspace or external mod folders.
- Highlights unrecognized 24-hex IDs only in workspaces with a positive workspace-scoped SPT signal (never bare `BepInEx`, `user/profiles`, or unrelated repos), ignores GUIDs, SHA hashes, comments, lockfiles, build outputs, and workspace self-IDs, flags `.sptids*` keys that shadow vanilla IDs (`sptIdLens.vanillaShadow`) with an inspect Quick Fix, surfaces config/load warnings in the Status sidebar, and runs full off-thread workspace scans that persist in the Problems panel across closed tabs.
- Provides comment-safe Quick Fixes and Refactor actions to add unknown IDs to `.sptids.jsonc` (or `mod.watch.jsonc` `ignoredIds` when a watch profile is present) with one-click `Open File` confirmation, annotate recognized IDs with trailing `// Name` comments in comment-capable languages, and add IDs or nodes to `watchedIds` / `watchedParents`.
- Includes an SPT ID Lens right-click editor menu, Quick Search with match counts, filter hints, an `Inspect Raw JSON` button, and `@item`, `@node`, `@quest`, `@trader`, `@location`, `@hideout`, `@preset`, `@achievement`, `@suit`, `@customization`, `@handbook`, `@slot`, `@parent:"<node>"`, and `@custom` filters, quote autocomplete on SPT 4/5 and WTT mod JSON keys and C# `MongoId` expressions, Copy Selection with Resolved Names, and monotonic 24-hex BSON MongoId generation.

## Offline MCP server

Run `SPT ID Lens: Copy MCP Server Config` from the Command Palette or Status sidebar (under Tools) to copy a ready-to-paste `mcpServers` JSON block for Claude Desktop, Cursor, or Antigravity (the confirmation toast also includes a one-click Copy for VS Code (`.vscode/mcp.json`) button that outputs VS Code's native `"servers"` + `"type": "stdio"` format):

```json
{
  "mcpServers": {
    "spt-id-lens": {
      "command": "node",
      "args": [
        "<path-to-extension>/dist/mcp-server.js",
        "--data-source", "D:\\SPT\\SPT_Runtime\\SPT_Data",
        "--workspace", "C:\\dev\\my-spt-mod"
      ]
    }
  }
}
```

Copy MCP Server Config fills in the installed VSIX path automatically (re-copy after extension updates so the versioned path stays current). VSIX installs do not add `spt-id-lens-mcp` to `PATH`, though `spt-id-lens-mcp` is available as an npm bin when installed or linked from source.

| Tool | Purpose |
| :--- | :--- |
| `spt_lookup_id` | Resolve 1-50 24-hex MongoIds to kind, name, parent, handbook category, and stats. |
| `spt_search_entities` | Search by name, shortName, ID, or `@item`/`@quest`/`@parent:<node>`/`@custom` filters. |
| `spt_get_raw_entity` | Extract the raw SPT JSON object from live `SPT_Data` or a v2 snapshot. |
| `spt_list_descendants` | List transitive leaf items under a Template Node or Handbook Category (`json` or `snippet`). |
| `spt_scan_workspace` | Scan an allowed startup `--workspace` directory for unrecognized IDs and vanilla shadows. |
| `spt_generate_mongoid` | Generate 1-50 fresh monotonic 24-hex BSON MongoIds. |
| `spt_annotate_text` | Annotate recognized 24-hex IDs in a code, JSONC, or log snippet with display names. |
| `spt_get_index_summary` | Inspect active data source, locale, entity counts by kind, warnings, and allowed workspaces. |

The server speaks newline-delimited JSON-RPC 2.0 (NDJSON) over `stdin`/`stdout` with logs strictly on `stderr`, a 4 MB line cap, and stream backpressure. `--data-source` and `--cache-dir` are locked at startup, UNC and device paths are blocked, and `spt_scan_workspace` is confined to startup `--workspace` directories.

## Settings

| Setting | Default | Scope | Description |
| :--- | :--- | :--- | :--- |
| `sptIdLens.dataSource` | `""` | Resource | Path to an SPT installation folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` snapshot (restricted in untrusted workspaces). |
| `sptIdLens.locale` | `"en"` | Resource | Active locale code for live `SPT_Data` display names (snapshots always use English display names). |
| `sptIdLens.autoDetect` | `true` | Window | Auto-discover a local SPT installation when `sptIdLens.dataSource` is empty. |
| `sptIdLens.inlineLabels.enabled` | `true` | Resource | Render inline entity name labels next to recognized 24-hex IDs in the active viewport. |
| `sptIdLens.diagnostics.enabled` | `true` | Resource | Highlight unrecognized 24-hex IDs in SPT mod workspaces. |
| `sptIdLens.extraIdFiles` | `[]` | Resource | Opt-in external `.sptids*` files or mod directories to index for custom IDs (requires Workspace Trust). |
| `sptIdLens.indexInstalledMods` | `false` | Resource | Opt-in indexing of installed `user/mods/` folders (including WTT `db/*` mods) under your live SPT installation (requires Workspace Trust; also toggleable directly from the Status sidebar). |

## Commands

| Command | ID |
| :--- | :--- |
| SPT ID Lens: Select Data Source | `sptIdLens.selectDataSource` |
| SPT ID Lens: Select Locale | `sptIdLens.selectLocale` |
| SPT ID Lens: Reload Database | `sptIdLens.reloadDatabase` |
| SPT ID Lens: Toggle Inline Labels | `sptIdLens.toggleInlineLabels` |
| SPT ID Lens: Toggle Installed Mods Indexing | `sptIdLens.toggleIndexInstalledMods` |
| SPT ID Lens: Search & Insert ID | `sptIdLens.quickSearch` |
| SPT ID Lens: Generate MongoId | `sptIdLens.generateMongoId` |
| SPT ID Lens: Copy Selection with Resolved Names | `sptIdLens.copySelectionWithNames` |
| SPT ID Lens: Scan Workspace for Unknown IDs | `sptIdLens.scanWorkspace` |
| SPT ID Lens: Open Raw SPT JSON | `sptIdLens.openRawJson` |
| SPT ID Lens: Export .sptids.jsonc from Mod | `sptIdLens.exportSptIdsFromMod` |
| SPT ID Lens: Browse Categories | `sptIdLens.browseCategories` |
| SPT ID Lens: Peek Descendants | `sptIdLens.peekDescendants` |
| SPT ID Lens: Copy MCP Server Config | `sptIdLens.copyMcpConfig` |

The Status sidebar also provides title-bar Search and Reload icons, clickable status rows, a collapsed Tools group, and a ready-state Status Bar action menu. The Browser sidebar adds view-title and inline item actions for switching modes, filtering, inserting or copying IDs, and bulk-inserting descendants.

## Custom IDs (`.sptids.jsonc`)

Create `.sptids`, `.sptids.json`, or `.sptids.jsonc` in your workspace root or a nested mod subfolder (up to depth 2; Quick Fixes route to the nearest nested config), or run `Export .sptids.jsonc from Mod` to label custom mod IDs and suppress unknown-ID warnings. Files validate offline automatically against the bundled schema:

```jsonc
{
  "schemaVersion": 1,
  "66f000000000000000000001": "My Custom Sight",
  "66f000000000000000000002": {
    "name": "Custom Keycard",
    "shortName": "CKey",
    "kind": "item",
    "description": "Unlocks the custom storage room."
  }
}
```

Resolution precedence: vanilla SPT database -> workspace `.sptids*` -> trusted `extraIdFiles` -> trusted `user/mods/` -> workspace self-IDs -> `mod.watch.jsonc` `ignoredIds` (suppresses warnings only).

Existing `.sptids` files using nested-locale objects (per-ID or locale-outer maps), PascalCase `Name`/`ShortName`/`Description` fields, or `<id> Name`/`<id> ShortName` suffix keys also resolve automatically for hover, inline labels, and Go-to-Definition with zero schema warnings; Quick Fixes and exports write new entries to a sibling `.sptids.jsonc` so existing `.sptids` files stay untouched. If `sptIdLens.locale` is not explicitly set, SPT ID Lens reuses an existing `spt-id-highlighter.language` (or `sptushonka-id-highlighter.language`) setting read-only.

## Data sources and auto-detection

When `sptIdLens.dataSource` is empty and `sptIdLens.autoDetect` is enabled, SPT ID Lens checks in order:

1. `SPT_DATA_DIR` environment variable or trusted workspace `.env` (an explicit valid path takes precedence even when other local SPT installs exist; stale paths log and warn once in SPT workspaces)
2. Parent directories of open workspace folders (when Workspace Trust is granted)
3. Shallow local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`, `~/SPT*`, `~/Games/SPT*`, and `~/Desktop/SPT*`)

Live `SPT_Data` folders (SPT 3.11-5.0, including direct `database/` or one-level-deep `database/*` folder picks) load any installed locale on demand across all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`. Portable `spt-data-diff` `.json.gz` v2 snapshots work offline without a full SPT install (English display names only; schema v1 snapshots are rejected with upgrade guidance).

Working on a machine without a full SPT install? Generate a portable v2 snapshot once from any SPT install with [`spt-data-diff`](https://github.com/TerribleTurtle/spt-data-diff) and select the `.json.gz` file in `SPT ID Lens: Select Data Source`:

```bash
spt-data-diff snapshot <SPT_Data> <out.json.gz>
```

## Build and verify

```bash
npm run typecheck && npm run build && npm test && npm run package:check
```

Additional local checks:

- `npm run package:forge`: build and verify the flat-root SP Mod Forge `.zip` archive (`LICENSE`, `README.md`, and `.vsix`).
- `npm run test:coverage`: V8 coverage report for `src/core/**`, `src/mcp/**`, and `src/worker/**`.
- `npm run test:corpus`: skip-if-absent local multi-snapshot, live `SPT_Data`, and differential `spt-data-diff` mod corpus parity.
- `npm run test:host`: isolated VS Code Extension Host E2E matrix (trusted SPT workspace, quiet non-SPT workspace, untrusted Restricted Mode workspace, and explicit `SPT_DATA_DIR` auto-detect precedence).
- `npm run test:vsix`: black-box Extension Host smoke test plus live bundled MCP stdio check against the installed `.vsix`.
- `npm run install:local`: build, verify, package `out/spt-id-lens-1.2.0.vsix`, and install it into VS Code, VSCodium, Cursor, or Antigravity (`F5` launches the Extension Development Host via `.vscode/launch.json`).

See [CHANGELOG.md](CHANGELOG.md) for release notes and [docs/IDEAS.md](docs/IDEAS.md) for triaged future ideas.

## How this is built

AI writes the code; I handle the design, testing, and maintenance.

## Data policy and license

This repository ships zero BSG or SPT game files, locale dumps, snapshots, or hardcoded game IDs. Point the extension at your own local SPT folders or `.json.gz` snapshots.

Unofficial community tool. Not affiliated with, endorsed by, or sponsored by Battlestate Games or the SPT project; Escape from Tarkov is a trademark of Battlestate Games Limited.

MIT License. See [LICENSE](LICENSE).
