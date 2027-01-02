<img src="assets/icon.png" alt="SPT ID Lens" width="72" height="72" align="right" />

# SPT ID Lens

[![CI](https://github.com/TerribleTurtle/spt-id-lens/actions/workflows/ci.yml/badge.svg)](https://github.com/TerribleTurtle/spt-id-lens/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/TerribleTurtle/spt-id-lens)](https://github.com/TerribleTurtle/spt-id-lens/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/TerribleTurtle/spt-id-lens/blob/main/LICENSE)

Offline VS Code extension for Single Player Tarkov (SPT 3.11-5.0) players and modders. Point it at your local SPT install folder (or an optional portable `.json.gz` snapshot) to turn 24-hex IDs in configs, JSON, JSONC, C#, TypeScript, and server logs into readable item, quest, and trader names, hover stats, raw JSON tabs, and offline lookups for AI coding assistants via a bundled local MCP server.

![SPT ID Lens workbench showing the Status sidebar, Handbook Category Browser, inline labels, custom .sptids entry, unknown-ID warning, and full CPC MOD.1 armor hover card](assets/preview-workbench.png)

*Inline ID labels, custom `.sptids` entries, unknown-ID warnings, offline hover stats, and the Handbook Category Browser — loaded directly from your local SPT install.*

## See it in action

### Inline labels and rich hover cards

Recognized 24-hex IDs show inline labels in the active viewport without editing your files:

```jsonc
{
  "weapon": "5447a9cd4bdc2dbd208b4567" /* M4A1 */,
  "ammo":   "59e690b686f7746c9f75e848" /* M995 */,
  "med":    "544fb45d4bdc2dee738b4568" /* Salewa */
}
```

Works in `.json`, `.jsonc`, `.cs`, `.ts`, `.js`, `.cfg`, `.ini`, `.toml`, `.yaml`, and `.xml`, plus `.log`, `.txt`, `.md`, and untitled log pastes (`[Name]`).

Hovering any ID shows identical offline stats on live `SPT_Data` and v2 snapshots: ammo ballistics (using `ProjectileCount` for pellet vs slug rounds), flea-blacklisted status and stack sizes, weapon caliber/RPM/ergo/recoil/default ammo, hard-plate and soft-armor classes with coverage zones, stimulator buffs, grenades, magnified/thermal/NVG optics, filtered containers, medical HP and treated conditions, consumables, keys, mags, weapon mods, quest prerequisites/objectives/flags/split reward unlocks, hideout stages, locked/continuous crafts, Scav Case costs and yields, plus compact summaries for locations, traders, suits, customizations, and item presets.

### Side-by-side raw SPT JSON inspection

![Split editor with loadout.jsonc on the left and a read-only virtual Colt M4A1 raw SPT JSON tab on the right showing recursive inline labels for compatible ammo](assets/preview-raw-json.png)

*Press `F12`, `Ctrl+Click`, or `Alt+F12` on any vanilla ID to open a read-only `spt-id-lens://` raw JSON tab — complete with recursive inline labels inside nested filter arrays and jump-to-definition for custom IDs.*

### Offline search across items, quests, and presets

![SPT ID Lens Search and Insert ID picker filtering on M4A1 with inline item stats, Gunsmith quest details, weapon presets, and quick-inspect action buttons](assets/preview-search.png)

*Search across all indexed domains with live match counts, stat previews, `@item`/`@quest`/`@parent:"<node>"`/`@custom` filters, and one-click raw JSON inspection.*

## Key features

- **Fast offline indexing:** Reads your local `SPT_Data` folder (any installed locale) or a portable `spt-data-diff` `.json.gz` v2 snapshot in a background worker with a disk cache (~50 ms warm load on 22k+ SPT 5.0 entities).
- **Category browser and bulk insert:** Browse Handbook Categories, Template Nodes (including custom items with a `parentId`), and Entity Kinds. Filter with `@item`, `@quest`, `@custom`, or `@parent:"Assault rifle"`, inspect raw JSON in one click, or bulk-insert descendants.
- **Custom IDs and installed mods:** Resolves `.sptids*` files, workspace self-IDs, opt-in `extraIdFiles`, and installed `user/mods/` (including WTT mods and custom traders) behind VS Code Workspace Trust. `Export .sptids.jsonc from Mod` exports a single mod or your whole `user/mods/` folder with portable `parentId` links and clear scan-cap warnings.
- **Quiet unknown-ID checks:** Flags unrecognized 24-hex IDs only inside SPT workspaces, skips hashes, GUIDs, comments, and build outputs, catches `.sptids*` keys shadowing vanilla IDs, and runs full workspace scans in the background.
- **Comment-safe authoring tools:** Quick Fixes for `.sptids.jsonc` and `mod.watch.jsonc`, inline `// Name` comment refactors, quote autocomplete for SPT JSON and C# `MongoId`, Copy Selection with Resolved Names, right-click editor actions, and fresh MongoId generation.

## Quickstart

1. Install SPT ID Lens (`terribleturtle.spt-id-lens`) from VS Code Marketplace, or for VSCodium, Cursor, and Antigravity download the `.vsix` file from [GitHub Releases](https://github.com/TerribleTurtle/spt-id-lens/releases/latest) and run Extensions -> Install from VSIX.
2. Open an SPT mod folder — or, **if you are editing a single standalone `config.json` or compiled mod folder** (no `.csproj`, `package.json`, `.sptids*`, or `SPT_Data` inside), click the **SPT ID Lens** magnifying-glass icon in the left Activity Bar once to activate it. With `sptIdLens.autoDetect` on (default), the extension picks `SPT_DATA_DIR` / trusted `.env`, a unique parent SPT install enclosing your open folder, or a single local install (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`, `~/SPT*`, `~/Games/SPT*`, and `~/Desktop/SPT*`). If multiple installs are found outside your folder, click the Status Bar or run `SPT ID Lens: Select Data Source` to choose one (saved as your default, with a per-workspace option on each row) or pick a portable `.json.gz` snapshot.
3. Hover any 24-hex ID for stats and top-of-card actions (`Inspect Raw JSON`, `Copy ID`, `Inspect Parent`), right-click in an SPT editor to open the SPT ID Lens menu, click the Status Bar item for quick actions, or use `Ctrl+Click`, `F12`, or `Alt+F12` to open or inline-peek raw SPT JSON (or jump straight to custom `.sptids*`, C#, TypeScript, or JSON declarations). Tip: bind a personal shortcut to `SPT ID Lens: Search & Insert ID` in VS Code Keyboard Shortcuts (`Ctrl+K Ctrl+S`) if you insert IDs often.
4. Open the SPT ID Lens Activity Bar icon to search or reload from the Status title bar, open loaded `.sptids*` files, toggle Installed Mods (`user/mods/`), browse Handbook Categories, Template Nodes, and Entity Kinds, scan the workspace for unknown IDs, or expand `Tools` to generate MongoIds, export `.sptids.jsonc` from a single mod or `user/mods/` (`Tools -> Export .sptids.jsonc from Mod`), or copy your local MCP server config.

To stay quiet in non-SPT repositories, the extension never auto-activates on generic `*.json` files, and hides both the Status Bar indicator and right-click editor menu unless you are in an SPT workspace, viewing an `spt-id-lens://` tab, editing a file with recognized SPT IDs, or have the SPT sidebar open.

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
| `sptIdLens.dataSource` | `""` | Resource | Path to an SPT installation folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` v2 snapshot **file** — folders containing a single `.json.gz` snapshot also resolve automatically (restricted in untrusted workspaces; prefer `SPT ID Lens: Select Data Source` to browse). |
| `sptIdLens.locale` | `"en"` | Resource | Active locale code for live `SPT_Data` display names (snapshots always use English display names). |
| `sptIdLens.autoDetect` | `true` | Window | Auto-discover a local SPT installation when `sptIdLens.dataSource` is empty. |
| `sptIdLens.inlineLabels.enabled` | `true` | Resource | Render inline entity name labels next to recognized 24-hex IDs in the active viewport. |
| `sptIdLens.diagnostics.enabled` | `true` | Resource | Highlight unrecognized 24-hex IDs in SPT mod workspaces. |
| `sptIdLens.extraIdFiles` | `[]` | Resource | Opt-in external `.sptids*` files (up to 10 MB) or mod directories to index for custom mod IDs only — not vanilla `.json.gz` snapshots (requires Workspace Trust). |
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

Add a `.sptids`, `.sptids.json`, or `.sptids.jsonc` file in your workspace (up to depth 2, 10 MB per file; oversized files log a skip warning in Output) to name custom IDs and silence unknown-ID warnings. You can also export custom IDs from a single mod or a `user/mods/` folder (up to 100 mods / 3,000 files, with a warning if a cap is hit) via the Command Palette (`SPT ID Lens: Export .sptids.jsonc from Mod`) or the `Status` sidebar -> expand `Tools` -> `Export .sptids.jsonc from Mod`. Live `SPT_Data` users get an `Installed Mods (user/mods/)` picker item; `.json.gz` snapshot users pick `Browse for another mod folder...` -> `user/mods/`, writing `user/mods/.sptids.jsonc`. Exported entries keep `parentId` links (resolving WTT `itemTplToClone` automatically) so **Inspect Parent** and Template Nodes still work when you switch to a snapshot. Files validate offline against the bundled schema:

```jsonc
{
  "schemaVersion": 1,
  "66f000000000000000000001": "My Custom Sight",
  "66f000000000000000000002": {
    "name": "Custom Keycard",
    "shortName": "CKey",
    "kind": "item",
    "parentId": "5c164d2286f774194c5e69fa",
    "description": "Unlocks the custom storage room."
  }
}
```

Resolution precedence: vanilla SPT database -> workspace `.sptids*` -> trusted `extraIdFiles` -> trusted `user/mods/` -> workspace self-IDs -> `mod.watch.jsonc` `ignoredIds` (suppresses warnings only).

Existing `.sptids` files using nested-locale objects (per-ID or locale-outer maps), PascalCase `Name`/`ShortName`/`Description` fields, or `<id> Name`/`<id> ShortName` suffix keys also resolve automatically for hover, inline labels, and Go-to-Definition with zero schema warnings; Quick Fixes and exports write new entries to a sibling `.sptids.jsonc` so existing `.sptids` files stay untouched. If `sptIdLens.locale` is not explicitly set, SPT ID Lens reuses an existing `spt-id-highlighter.language` (or `sptushonka-id-highlighter.language`) setting read-only.

## Data sources and auto-detection

When `sptIdLens.dataSource` is empty and `sptIdLens.autoDetect` is enabled, SPT ID Lens checks in order:

1. `SPT_DATA_DIR` environment variable or trusted workspace `.env` (an explicit valid path takes precedence even when other local SPT installs exist; stale paths log and warn once in SPT workspaces)
2. Parent directories of open workspace folders (when Workspace Trust is granted; a unique enclosing SPT install wins automatically even if other local installs exist)
3. Shallow local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`, `~/SPT*`, `~/Games/SPT*`, and `~/Desktop/SPT*`)

Live `SPT_Data` folders (SPT 3.11-5.0, including direct `database/` or one-level-deep `database/*` folder picks) load any installed locale on demand across all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`. Portable `spt-data-diff` `.json.gz` v2 snapshots work offline without a full SPT install (English display names only; schema v1 snapshots are rejected with upgrade guidance).

Working on a second PC or laptop without a full SPT install? Generate a portable v2 snapshot once from any SPT install with [`spt-data-diff`](https://github.com/TerribleTurtle/spt-data-diff):

```bash
spt-data-diff snapshot <SPT_Data> <out.json.gz>
```

Then run `SPT ID Lens: Select Data Source` -> `Browse for .json.gz snapshot...` and pick the **`.json.gz` file itself** (not `sptIdLens.extraIdFiles`, which is only for custom `.sptids*` or mod folders). If you point `sptIdLens.dataSource` at a folder containing a single `.json.gz` snapshot, SPT ID Lens also resolves it automatically and logs a non-blocking tip recommending the direct file path (folders with multiple `.json.gz` files ask you to choose one explicitly). If you open a standalone `.json` file outside a recognized SPT workspace, click the **SPT ID Lens** magnifying-glass icon in the Activity Bar once to activate the extension.

## Companion tools

- [**`spt-data-diff`**](https://github.com/TerribleTurtle/spt-data-diff) ([Forge](https://sp-mod.com/mod/3568/spt-data-diff)) — Diff `SPT_Data` across SPT versions, check `mod.watch.jsonc` in CI, and build the portable `.json.gz` v2 snapshots SPT ID Lens loads offline.
- [**`spt-preset-exporter`**](https://github.com/TerribleTurtle/spt-preset-exporter) ([Web App](https://spt-presets.terribleturtles.dev)) — Export SPT profile weapon builds to `ItemPresets`, WTT-CommonLib, and locale JSON in your browser; pairs neatly with portable `.sptids.jsonc` files and `.json.gz` snapshots.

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
- `npm run install:local`: build, verify, package `out/spt-id-lens-1.3.2.vsix`, and install it into VS Code, VSCodium, Cursor, or Antigravity (`F5` launches the Extension Development Host via `.vscode/launch.json`).

See [CHANGELOG.md](CHANGELOG.md) for release notes and [docs/IDEAS.md](docs/IDEAS.md) for triaged future ideas.

## How this is built

AI writes the code; I handle the design, testing, and maintenance.

## Data policy and license

This repository ships zero BSG or SPT game files, locale dumps, snapshots, or hardcoded game IDs. Point the extension at your own local SPT folders or `.json.gz` snapshots.

Unofficial community tool. Not affiliated with, endorsed by, or sponsored by Battlestate Games or the SPT project; Escape from Tarkov is a trademark of Battlestate Games Limited.

MIT License. See [LICENSE](LICENSE).
