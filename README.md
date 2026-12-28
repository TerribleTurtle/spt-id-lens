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

Hover cards cover ammo ballistics (using `ProjectileCount` for pellet vs slug rounds), weapon caliber/RPM/ergo/recoil/default ammo, hard-plate and soft-armor classes, medical HP and treated conditions, consumables, keys, mags, weapon mods, quest prerequisites/objectives/rewards, and hideout stages and crafts.

## Quickstart

1. Install SPT ID Lens (`terribleturtle.spt-id-lens`) from VS Code Marketplace, or for VSCodium, Cursor, and Antigravity download the `.vsix` file from [GitHub Releases](https://github.com/TerribleTurtle/spt-id-lens/releases/latest) and run Extensions -> Install from VSIX.
2. Open an SPT mod folder. With `sptIdLens.autoDetect` on (default), the extension checks `SPT_DATA_DIR`, trusted workspace `.env` and parent folders, and common local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`). You can also run `SPT ID Lens: Select Data Source` to pick an SPT folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` v2 snapshot.
3. Hover any 24-hex ID for stats, or use `Ctrl+Click`, `F12`, or `Alt+F12` to open or inline-peek its read-only `spt-id-lens://` raw JSON tab (or jump to its `.sptids*`, C#, TypeScript, or JSON declaration).
4. Open the SPT ID Lens Activity Bar icon to browse Template Nodes, Handbook Categories, and Entity Kinds, scan the workspace for unknown IDs, export `.sptids.jsonc` from a mod, or copy your local MCP server config.

To stay quiet in non-SPT repositories, the extension does not auto-activate on generic `*.json` files. If your workspace contains only loose `.json` files (no `.csproj`, `package.json`, `.sptids*`, `mod.watch.jsonc`, `SPT_Data`, `user/mods/`, or `BepInEx/plugins/spt*/`), click the SPT ID Lens sidebar icon or run any SPT ID Lens command once to activate it.

## Compatibility with SPT ID Highlighter

If you already have a workspace set up for `refringe.spt-id-highlighter` or `drakiaxyz.sptushonka-id-highlighter`, SPT ID Lens supports those conventions out of the box:

- Existing `.sptids` files work as-is: nested-locale `.sptids` objects (both per-ID locale maps like `{ "<id>": { "en": { "Name": "..." } } }` and locale-outer maps), PascalCase `Name`/`ShortName`/`Description` fields, and `<id> Name`/`<id> ShortName` suffix keys all resolve for hover, inline labels, and Go-to-Definition with zero JSON schema warnings. When you run a Quick Fix or export in a folder that already has a `.sptids` file in that format, SPT ID Lens writes new entries to a sibling `.sptids.jsonc` so your existing `.sptids` file stays untouched.
- Language setting reused automatically: if you have not explicitly set `sptIdLens.locale`, SPT ID Lens reads your existing `spt-id-highlighter.language` (or `sptushonka-id-highlighter.language`) setting without modifying it, across both live `SPT_Data` and `.sptids` entries.
- Uses your local SPT data: SPT ID Lens reads directly from your own SPT 3.11-5.0 `SPT_Data` folder (or a portable snapshot) rather than bundling game data inside the extension. That lets it stay aligned with whichever SPT version, server edits, and locales you have installed while keeping the package under 500 KB.
- Working on a laptop without SPT installed: generate a compact portable v2 snapshot once from any SPT install with [`spt-data-diff`](https://github.com/TerribleTurtle/spt-data-diff) and point `SPT ID Lens: Select Data Source` at the `.json.gz` file:

  ```bash
  spt-data-diff snapshot <SPT_Data> <out.json.gz>
  ```

- Want hover and inline labels without unknown-ID warnings: set `"sptIdLens.diagnostics.enabled": false` in User or Workspace settings.
- Editing a folder of loose `.json` files: click the SPT ID Lens Activity Bar icon or run any `SPT ID Lens:` command once to activate it in JSON-only folders.
- Running both extensions: VS Code shows hover cards from every active hover provider, so if you have both extensions installed, you may want to keep only one enabled per workspace to avoid duplicate hover cards (SPT ID Lens also shows a dismissible notice if both are enabled).

## What it does

- Indexes local `SPT_Data` (all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`, lazy single-locale loading) or portable `spt-data-diff` `.json.gz` v2 snapshots in a Node `worker_threads` worker with a local disk cache (~50 ms cached load for 22k+ SPT 5.0 entities).
- Opens read-only `spt-id-lens://entity/<kind>/<id>.jsonc` tabs on `Ctrl+Click` / `F12` / `Alt+F12` for vanilla IDs (including recursive navigation inside raw JSON tabs), and jumps straight to file and line declarations for `.sptids*` keys, trusted external mod IDs, and workspace self-IDs.
- Adds a Browser sidebar view for Template Nodes, Handbook Categories (with an `Uncategorized Items` bucket), and Entity Kinds with live filtering, item counts, 200-item pagination, inline Inspect/Insert/Copy/Bulk-Insert buttons, and Peek Descendants.
- Supports opt-in per-workspace indexing of external `.sptids*` files (`sptIdLens.extraIdFiles`) and installed `user/mods/` folders (`sptIdLens.indexInstalledMods`, covering all 5 WTT-CommonLib `db/*` layouts) behind VS Code Workspace Trust (`limited` Restricted Mode) with UNC, device, and symlink guards, plus comment-safe `Export .sptids.jsonc from Mod`.
- Highlights unrecognized 24-hex IDs only in workspaces with a positive workspace-scoped SPT signal (never bare `BepInEx`, `user/profiles`, or unrelated repos), ignores GUIDs, SHA hashes, comments, lockfiles, build outputs, and workspace self-IDs, flags `.sptids*` keys that shadow vanilla IDs (`sptIdLens.vanillaShadow`), and runs full off-thread workspace scans that persist in the Problems panel across closed tabs.
- Provides comment-safe Quick Fixes and Refactor actions to add unknown IDs to `.sptids.jsonc` or `mod.watch.jsonc` (`ignoredIds`), annotate recognized IDs with trailing `// Name` comments in comment-capable languages, and add IDs or nodes to `watchedIds` / `watchedParents`.
- Includes Quick Search with `@item`, `@quest`, `@trader`, `@location`, `@hideout`, `@preset`, `@achievement`, `@suit`, `@customization`, `@handbook`, `@slot`, `@parent:<node>`, and `@custom` filters, quote autocomplete on SPT 4/5 JSON keys and C# `MongoId` expressions, Copy Selection with Resolved Names, and monotonic 24-hex BSON MongoId generation.

## Offline MCP server

Run `SPT ID Lens: Copy MCP Server Config` from the Command Palette or Status sidebar to copy a ready-to-paste `mcpServers` JSON block for Claude Desktop, Cursor, Antigravity, or VS Code MCP clients:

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

Copy MCP Server Config fills in the installed VSIX path automatically. VSIX installs do not add `spt-id-lens-mcp` to `PATH`, though `spt-id-lens-mcp` is available as an npm bin when installed or linked from source.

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
| `sptIdLens.indexInstalledMods` | `false` | Resource | Opt-in indexing of installed `user/mods/` folders (including WTT `db/*` mods) under your live SPT installation (requires Workspace Trust). |

## Commands

| Command | ID |
| :--- | :--- |
| SPT ID Lens: Select Data Source | `sptIdLens.selectDataSource` |
| SPT ID Lens: Select Locale | `sptIdLens.selectLocale` |
| SPT ID Lens: Reload Database | `sptIdLens.reloadDatabase` |
| SPT ID Lens: Toggle Inline Labels | `sptIdLens.toggleInlineLabels` |
| SPT ID Lens: Search & Insert ID | `sptIdLens.quickSearch` |
| SPT ID Lens: Generate MongoId | `sptIdLens.generateMongoId` |
| SPT ID Lens: Copy Selection with Resolved Names | `sptIdLens.copySelectionWithNames` |
| SPT ID Lens: Scan Workspace for Unknown IDs | `sptIdLens.scanWorkspace` |
| SPT ID Lens: Open Raw SPT JSON | `sptIdLens.openRawJson` |
| SPT ID Lens: Export .sptids.jsonc from Mod | `sptIdLens.exportSptIdsFromMod` |
| SPT ID Lens: Browse Categories | `sptIdLens.browseCategories` |
| SPT ID Lens: Peek Descendants | `sptIdLens.peekDescendants` |
| SPT ID Lens: Copy MCP Server Config | `sptIdLens.copyMcpConfig` |

The Browser sidebar also provides view-title and inline item actions for switching modes, filtering, inserting or copying IDs, and bulk-inserting descendants.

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

## Data sources and auto-detection

When `sptIdLens.dataSource` is empty and `sptIdLens.autoDetect` is enabled, SPT ID Lens checks in order:

1. `SPT_DATA_DIR` environment variable or trusted workspace `.env` (an explicit valid path takes precedence even when other local SPT installs exist; stale paths log and warn once in SPT workspaces)
2. Parent directories of open workspace folders (when Workspace Trust is granted)
3. Shallow local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`)

Live `SPT_Data` folders (SPT 3.11-5.0) load any installed locale on demand across all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`. Portable `spt-data-diff` `.json.gz` v2 snapshots work offline without a full SPT install (English display names only; schema v1 snapshots are rejected with upgrade guidance).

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
- `npm run install:local`: build, verify, package `out/spt-id-lens-1.0.0.vsix`, and install it into VS Code, VSCodium, Cursor, or Antigravity (`F5` launches the Extension Development Host via `.vscode/launch.json`).

See [CHANGELOG.md](CHANGELOG.md) for release notes and [docs/IDEAS.md](docs/IDEAS.md) for triaged future ideas.

## How this is built

AI writes the code; I handle the design, testing, and maintenance.

## Data policy and license

This repository ships zero BSG or SPT game files, locale dumps, snapshots, or hardcoded game IDs. Point the extension at your own local SPT folders or `.json.gz` snapshots.

Unofficial community tool. Not affiliated with, endorsed by, or sponsored by Battlestate Games or the SPT project; Escape from Tarkov is a trademark of Battlestate Games Limited.

MIT License. See [LICENSE](LICENSE).
