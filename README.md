# SPT ID Lens

**Stop guessing 24-character hex MongoIds.**

`SPT ID Lens` is a 100% offline VS Code workbench and bundled AI-agent MCP server for SPT modders (SPT 3.x–5.0). Point it at your local `SPT_Data` folder or a portable `spt-data-diff` `.json.gz` v2 snapshot and turn raw hex IDs across JSON, JSONC, C#, TypeScript, BepInEx configs, and server logs into readable names, live combat/quest/hideout stats, `Ctrl+Click` raw JSON inspection, and zero-hallucination AI lookups.

---

## What It Looks Like in Your Editor

![SPT ID Lens workbench showing Status sidebar, Handbook Category Browser, inline labels, custom .sptids entry, and rich CPC MOD.1 armor hover card](assets/preview-workbench.png)

![SPT ID Lens Peek Descendants picker listing all 196 weapons from the Handbook Category Browser with one-click bulk insert](assets/preview-descendants.png)

### Inline Labels & Plain-Text Log Labels
Recognized 24-hex IDs get non-intrusive inline labels in your editor viewport without modifying your files:

```jsonc
{
  "weapon": "5447a9cd4bdc2dbd208b4567" /* M4A1 */,
  "ammo":   "59e690b686f7746c9f75e848" /* M995 */,
  "med":    "544fb45d4bdc2dee738b4568" /* Salewa */
}
```

Works in `.json`, `.jsonc`, `.cs`, `.ts`, `.js`, `.cfg`, `.ini`, `.toml`, `.yaml`, `.xml` — plus `.log`, `.txt`, `.md`, and untitled log pastes (`[Name]`).

### Rich Offline Hover Cards (Live `SPT_Data` & v2 Snapshot Parity)
Hover any 24-hex ID for instant offline stats and clickable actions:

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

Covers ammo ballistics (including accurate `ProjectileCount` pellets vs slugs), weapon caliber/RPM/ergo/recoil/default ammo, hard-plate + soft-armor carriers and helmets, medical HP/use time/treated conditions, consumables, keys, mags, weapon mods, quest prerequisites/objectives/rewards, and hideout area stages & craft recipes.

---

## 3-Step Quickstart

1. **Install:** Install **SPT ID Lens** (`terribleturtle.spt-id-lens`) from VS Code Marketplace, Open VSX (VSCodium / Cursor / Antigravity), or **Extensions → Install from VSIX...** using the `.vsix` package.
2. **Connect Your Data Source:** With `sptIdLens.autoDetect` enabled (default), SPT ID Lens automatically finds your local SPT install (or run **SPT ID Lens: Select Data Source** to pick an SPT folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` v2 snapshot).
3. **Start Modding:**
   - Hover any 24-hex ID for stats, or **`Ctrl+Click` / `F12` / `Alt+F12`** to open or inline-peek its read-only `spt-id-lens://` raw SPT JSON (or jump straight to your `.sptids*` / C# / TS / JSON declaration).
   - Open the **SPT ID Lens** Activity Bar icon to browse **Template Nodes**, **Handbook Categories**, and **Entity Kinds**, scan your entire workspace for unknown IDs, export `.sptids.jsonc` from a mod, or copy your offline MCP server config.
   - **JSON-only mod folders:** To stay dormant in unrelated repos, SPT ID Lens intentionally does not auto-activate on generic `*.json` files. If your workspace contains only loose `.json` files (no `.csproj`, `package.json`, `.sptids*`, `mod.watch.jsonc`, `SPT_Data`, `user/mods/`, or `BepInEx/plugins/spt*/`), click the **SPT ID Lens** sidebar icon or run any **SPT ID Lens** command once to activate it.

---

## Highlights

- **100% Offline, Zero Bundled Game Data:** Reads directly from your local `SPT_Data` (all 16 catalog domains + `achievements.json` + `mainQuestNotes.json`, lazy single-locale loading) or a portable `spt-data-diff` `.json.gz` v2 snapshot.
- **Non-Blocking Worker Indexing & Disk Cache:** Heavy JSON/JSONC/gzip parsing, workspace self-ID crawling, external mod indexing, raw entity extraction, and full workspace scans run in a Node `worker_threads` worker with a content-addressed disk cache (`~45 ms` cached load for 22k+ SPT 5.0 entities).
- **Go-to-Definition, Inline Peek & Virtual Raw SPT JSON Viewer:** `Ctrl+Click` / `F12` / `Alt+F12` opens read-only `spt-id-lens://entity/<kind>/<id>.jsonc` tabs for vanilla IDs (even recursively inside raw JSON tabs!) and jumps to exact file/line/column declarations for `.sptids*` keys, trusted external mod IDs, and workspace self-IDs.
- **Interactive Category / Hierarchy Browser & Descendant Peek:** Explore Template Nodes, Handbook Categories (with an `Uncategorized Items` bucket), and Entity Kinds directly in the **Browser** sidebar view with live filtering, cycle-safe counts, 200-item pagination, inline Inspect/Insert/Copy/Bulk-Insert buttons, and **Peek Descendants**.
- **Trust-Gated Multi-Mod Indexing & Export `.sptids.jsonc`:** Opt in per trusted workspace to `sptIdLens.extraIdFiles` and `sptIdLens.indexInstalledMods` (SPT 3.x–5.0 `user/mods/` including all 5 WTT-CommonLib `db/*` schemas) — strictly gated on VS Code Workspace Trust (`capabilities.untrustedWorkspaces: "limited"`) with UNC/device/symlink guards — or run **Export `.sptids.jsonc` from Mod** for comment-safe batch export.
- **Quiet Outside SPT & Full Workspace Scan:** Unknown-ID diagnostics activate only in workspaces with a positive workspace-scoped SPT signal (never bare `BepInEx`, `user/profiles`, or non-SPT repos). Run **Scan Workspace for Unknown IDs** to scan your whole mod off-thread and keep results in the Problems panel across closed tabs.
- **Comment-Safe Quick Fixes & Refactor Actions:** Add unrecognized IDs to `.sptids.jsonc` or `mod.watch.jsonc` (`ignoredIds`) without stripping JSONC comments, catch `.sptids` vanilla collisions (`sptIdLens.vanillaShadow`), annotate IDs with trailing `// Name` comments (comment-capable languages only), and add IDs/nodes to `watchedIds` / `watchedParents`.
- **Quick Search, SPT 4/5 Autocomplete, Copy with Names & MongoId Generator:** Filter with `@item`, `@quest`, `@trader`, `@location`, `@hideout`, `@preset`, `@achievement`, `@suit`, `@customization`, `@handbook`, `@slot`, `@parent:<node>`, and `@custom`; use Quick Search buttons for commented or bulk-descendant insertion; trigger quote autocomplete on SPT 4/5 JSON keys and C# `MongoId` expressions; copy log/code excerpts with resolved names; and generate monotonic 24-hex BSON MongoIds.
- **Bundled Offline MCP Server for AI Coding Agents:** Ships with a zero-dependency NDJSON stdio MCP server (`dist/mcp-server.js`) and one-click **Copy MCP Server Config** so AI assistants query your real local SPT database instead of hallucinating IDs.

---

## Offline MCP Server (AI Coding Agents)

Run **SPT ID Lens: Copy MCP Server Config** (Command Palette or Status Sidebar) to copy a ready-to-paste `mcpServers` JSON config for Claude Desktop, Cursor, Antigravity, or VS Code MCP clients:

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

Or run it directly from any terminal via `node <path-to-extension>/dist/mcp-server.js` (**Copy MCP Server Config** fills in the installed VSIX path automatically; VSIX installs do not add `spt-id-lens-mcp` to `PATH`, though `spt-id-lens-mcp` is available as an npm bin when installed or linked from source):

| Tool | Purpose |
| :--- | :--- |
| `spt_lookup_id` | Resolve 1–50 24-hex MongoIds to kind, name, parent, handbook category, and rich stats. |
| `spt_search_entities` | Search by name, shortName, ID, or `@item`/`@quest`/`@parent:<node>`/`@custom` filters. |
| `spt_get_raw_entity` | Extract the raw SPT JSON object (live `SPT_Data` entry or pruned v2 snapshot entry). |
| `spt_list_descendants` | List transitive leaf items under a Template Node or Handbook Category (`json` or `snippet`). |
| `spt_scan_workspace` | Scan an allowed startup `--workspace` directory for unrecognized IDs and vanilla shadows. |
| `spt_generate_mongoid` | Generate 1–50 fresh monotonic 24-hex BSON MongoIds. |
| `spt_annotate_text` | Annotate recognized 24-hex IDs in a code, JSONC, or log snippet with display names. |
| `spt_get_index_summary` | Inspect active data source, locale, entity counts by kind, warnings, and allowed workspaces. |

- **Transport & Safety:** Official newline-delimited JSON-RPC 2.0 (NDJSON) over `stdin`/`stdout` (logs strictly on `stderr`, `4 MB` max line cap, stream backpressure). `--data-source` and `--cache-dir` are locked at startup (never overridable by tool arguments), UNC/device paths are blocked, and `spt_scan_workspace` is strictly confined to startup `--workspace` directories.

---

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
| **SPT ID Lens: Select Data Source** | `sptIdLens.selectDataSource` |
| **SPT ID Lens: Select Locale** | `sptIdLens.selectLocale` |
| **SPT ID Lens: Reload Database** | `sptIdLens.reloadDatabase` |
| **SPT ID Lens: Toggle Inline Labels** | `sptIdLens.toggleInlineLabels` |
| **SPT ID Lens: Search & Insert ID** | `sptIdLens.quickSearch` |
| **SPT ID Lens: Generate MongoId** | `sptIdLens.generateMongoId` |
| **SPT ID Lens: Copy Selection with Resolved Names** | `sptIdLens.copySelectionWithNames` |
| **SPT ID Lens: Scan Workspace for Unknown IDs** | `sptIdLens.scanWorkspace` |
| **SPT ID Lens: Open Raw SPT JSON** | `sptIdLens.openRawJson` |
| **SPT ID Lens: Export .sptids.jsonc from Mod** | `sptIdLens.exportSptIdsFromMod` |
| **SPT ID Lens: Browse Categories** | `sptIdLens.browseCategories` |
| **SPT ID Lens: Peek Descendants** | `sptIdLens.peekDescendants` |
| **SPT ID Lens: Copy MCP Server Config** | `sptIdLens.copyMcpConfig` |

The **Browser** sidebar view also provides view-title and inline item actions for switching modes, filtering, inserting/copying IDs, and bulk-inserting descendants.

## Custom IDs (`.sptids.jsonc`)

Create `.sptids`, `.sptids.json`, or `.sptids.jsonc` in your workspace root or a nested mod subfolder (up to depth 2; Quick Fixes route to the nearest nested config), or run **Export `.sptids.jsonc` from Mod**, to label custom mod IDs and suppress unknown-ID warnings (validated offline automatically via the extension's bundled schema):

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

Precedence: **vanilla SPT database** -> **workspace `.sptids*`** -> **trusted `extraIdFiles`** -> **trusted `user/mods/`** -> **workspace self-IDs** -> **`mod.watch.jsonc` `ignoredIds`** (suppresses warnings only).

## Data Sources & Auto-Detection

When `sptIdLens.dataSource` is empty and `sptIdLens.autoDetect` is enabled, SPT ID Lens checks in order:

1. `SPT_DATA_DIR` environment variable (plus workspace `.env` when Workspace Trust is granted)
2. Parent directories of open workspace folders (when Workspace Trust is granted)
3. Shallow local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`)

Supported sources:
- **Live `SPT_Data` (SPT 3.x–5.0):** Supports all available locales via lazy single-locale loading and indexes all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`.
- **Portable `spt-data-diff` `.json.gz` v2 snapshots:** Works offline without a full SPT install (English display names only; schema v1 snapshots are rejected with upgrade guidance).

## Development & Verification

Verify locally:

```bash
npm run typecheck && npm run build && npm test && npm run package:check
```

Extended verification and local dogfooding:

- `npm run package:forge` — build and verify the flat-root SP Mod Forge `.zip` archive (`LICENSE`, `README.md`, and `.vsix`)
- `npm run test:coverage` — V8 coverage report for `src/core/**`, `src/mcp/**`, and `src/worker/**`
- `npm run test:corpus` — skip-if-absent local multi-snapshot, live `SPT_Data`, and differential `spt-data-diff` mod corpus parity
- `npm run test:host` — isolated VS Code Extension Host E2E matrix (trusted SPT workspace, quiet non-SPT workspace, and genuine Restricted Mode untrusted workspace)
- `npm run test:vsix` — black-box Extension Host smoke test + live bundled MCP stdio check against the installed `.vsix` package
- `npm run install:local` — build, verify, package `out/spt-id-lens-0.1.0.vsix`, and install it into VS Code / VSCodium / Cursor / Antigravity (`F5` also launches the Extension Development Host via `.vscode/launch.json`)

Triaged pre-v1 and post-v1 feature ideas, user perspectives, and disposition notes are tracked in [docs/IDEAS.md](docs/IDEAS.md).

## License

MIT
