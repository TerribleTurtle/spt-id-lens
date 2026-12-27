# SPT ID Lens

Offline VS Code workbench and bundled MCP server providing rich hover cards, Go-to-Definition and inline Peek, raw SPT JSON inspection, interactive category browsing, inline labels, quiet diagnostics, trust-gated multi-mod indexing, workspace scans, comment-safe Quick Fixes and Refactor Actions, quick search/insert, context-gated autocomplete, copy-with-names, and MongoId generation for 24-hex SPT IDs.

## Highlights

- **100% Offline, Zero Bundled Game Data:** Reads directly from your local SPT installation (`SPT_Data`) or a portable `spt-data-diff` `.json.gz` v2 snapshot.
- **Non-Blocking Worker Indexing & Disk Cache:** Parses SPT JSON/JSONC, `.json.gz` snapshots, workspace self-IDs, and opt-in external mod sources inside a Node `worker_threads` worker and caches the compact index in VS Code global storage keyed by file mtimes and sizes.
- **Rich Offline Hover Cards (Live & Snapshot Parity):** Shows category-specific stats on hover identically across live `SPT_Data` and v2 snapshots — ammo damage/penetration/pellet count/velocity/caliber, weapon caliber/ergo/fire rate/recoil, hard-plate and soft-armor classes (including multi-plate carriers and helmets), medical/food/key/container/mag/mod stats, quest trader/prereqs/objectives/rewards, and hideout area max levels and recipe craft time/output — plus scoped hover links (`Inspect Raw JSON` | `Copy ID` | `Inspect Parent` | `Peek Descendants`).
- **Go-to-Definition / Peek, Raw SPT JSON Viewer, Log Labels & Copy with Names:** Use `Ctrl+Click` / `F12` Go-to-Definition and `Alt+F12` inline Peek to open read-only `spt-id-lens://entity/<kind>/<id>.jsonc` raw JSON for vanilla IDs (even recursively inside virtual tabs) or jump directly to exact file/line/column declarations for `.sptids*` keys, trusted external mod IDs, and workspace C#/TS/JSON self-IDs. Renders `[Name]` inline labels in `.log`, `.txt`, `.md`, and untitled log pastes, and copies snippets with resolved names via **Copy Selection with Resolved Names** (`/* Name */` in code/JSONC, `[Name]` in logs/plain text).
- **Interactive Category / Hierarchy Browser & Descendant Peek:** Browse Template Nodes, Handbook Categories (including an `Uncategorized Items` bucket), and Entity Kinds in the `SPT ID Lens: Browser` sidebar view with live filtering, cycle-safe counts, pagination (`> 200` items), and inline Inspect, Insert, Copy, and Bulk-Insert Descendants actions, or run **Peek Descendants** from hovers and the Command Palette.
- **Trust-Gated Multi-Mod Indexing & Export `.sptids.jsonc`:** Opt in per workspace to `sptIdLens.extraIdFiles` (external `.sptids*` files or mod folders) and `sptIdLens.indexInstalledMods` (installed `user/mods/` including WTT-CommonLib `db/*` schemas across SPT 3.x–5.0) — strictly gated on VS Code Workspace Trust (`capabilities.untrustedWorkspaces: "limited"`) with UNC/device/symlink rejection — or run **Export `.sptids.jsonc` from Mod** to generate/merge a comment-safe `.sptids.jsonc` for any mod folder.
- **Quiet Outside SPT & Workspace Scan:** Diagnostics activate only in workspaces with a positive workspace-scoped SPT signal (workspace/folder `sptIdLens.dataSource`, `.sptids*`, `mod.watch.jsonc`, SPT `.csproj`, `@spt/*` `package.json`, `user/mods/`, or SPT-verified `BepInEx/config` / `BepInEx/plugins/{spt,sptushonka}` — never bare `BepInEx` or `user/profiles`). Run **Scan Workspace for Unknown IDs** to scan all mod files off-thread and keep results in the Problems panel across closed tabs.
- **Comment-Safe Quick Fixes & Refactor Actions:** Add unrecognized IDs to the nearest `.sptids.jsonc` or `mod.watch.jsonc` (`ignoredIds`), get `.sptids` vanilla-shadow warnings (`sptIdLens.vanillaShadow`) when a custom entry duplicates a vanilla ID, annotate recognized IDs with trailing `// Name` inline comments in comment-capable languages (never strict `.json`), and add recognized IDs or parent nodes to `watchedIds` / `watchedParents` when a `mod.watch.jsonc` profile is present.
- **Quick Search, Context-Gated Autocomplete & MongoId Generator:** Search and insert IDs with `@item`, `@quest`, `@trader`, `@location` (`@map`), `@hideout`, `@preset`, `@achievement`, `@suit`, `@customization`, `@handbook`, `@slot`, `@parent:<node>`, and `@custom` (`@sptids`) filters; use Quick Search item buttons to insert `"<id>", // Name` or all transitive descendants; trigger quote autocomplete on SPT 4/5 JSON keys and C# `MongoId` expressions; and generate fresh 24-hex MongoIds.
- **Bundled Offline MCP Server for AI Coding Agents:** Includes a zero-dependency NDJSON stdio MCP server (`dist/mcp-server.js`) exposing 8 read-only offline tools (`spt_lookup_id`, `spt_search_entities`, `spt_get_raw_entity`, `spt_list_descendants`, `spt_scan_workspace`, `spt_generate_mongoid`, `spt_annotate_text`, `spt_get_index_summary`) plus **Copy MCP Server Config** to wire it into Claude Desktop, Cursor, Antigravity, or VS Code MCP clients in one click.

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

- **SPT ID Lens: Select Data Source** (`sptIdLens.selectDataSource`)
- **SPT ID Lens: Select Locale** (`sptIdLens.selectLocale`)
- **SPT ID Lens: Reload Database** (`sptIdLens.reloadDatabase`)
- **SPT ID Lens: Toggle Inline Labels** (`sptIdLens.toggleInlineLabels`)
- **SPT ID Lens: Search & Insert ID** (`sptIdLens.quickSearch`)
- **SPT ID Lens: Generate MongoId** (`sptIdLens.generateMongoId`)
- **SPT ID Lens: Copy Selection with Resolved Names** (`sptIdLens.copySelectionWithNames`)
- **SPT ID Lens: Scan Workspace for Unknown IDs** (`sptIdLens.scanWorkspace`)
- **SPT ID Lens: Open Raw SPT JSON** (`sptIdLens.openRawJson`)
- **SPT ID Lens: Export .sptids.jsonc from Mod** (`sptIdLens.exportSptIdsFromMod`)
- **SPT ID Lens: Browse Categories** (`sptIdLens.browseCategories`)
- **SPT ID Lens: Peek Descendants** (`sptIdLens.peekDescendants`)
- **SPT ID Lens: Copy MCP Server Config** (`sptIdLens.copyMcpConfig`)

The **Browser** sidebar view also provides view-title and inline item actions for switching modes, filtering, inserting/copying IDs, and bulk-inserting descendants.

## Offline MCP Server (AI Coding Agents)

Run **SPT ID Lens: Copy MCP Server Config** (or click **Copy MCP Server Config** in the Status Sidebar) to copy a ready-to-paste `mcpServers` JSON snippet pointing directly to the bundled `dist/mcp-server.js` with your active `--data-source`, `--locale`, and trusted `--workspace` folder(s).

You can also run it directly from Node (`node dist/mcp-server.js` or `spt-id-lens-mcp`):

```bash
node dist/mcp-server.js --data-source "D:\SPT\SPT_Runtime\SPT_Data" --workspace "C:\dev\my-spt-mod"
```

- **Transport & Safety:** Official newline-delimited JSON-RPC 2.0 (NDJSON) over `stdin`/`stdout` (diagnostic logs strictly on `stderr`, `4 MB` max line cap). `--data-source` and `--cache-dir` are locked at startup (never overridable by tool arguments), UNC/device paths are rejected, and `spt_scan_workspace` is strictly confined to startup `--workspace` directory roots.
- **8 Read-Only Offline Tools:** `spt_lookup_id`, `spt_search_entities`, `spt_get_raw_entity`, `spt_list_descendants`, `spt_scan_workspace`, `spt_generate_mongoid`, `spt_annotate_text`, and `spt_get_index_summary`.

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
2. Parent directories of open workspace folders
3. Shallow local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`)

Supported sources:
- **Live `SPT_Data` (SPT 3.x–5.0):** Supports all available locales via lazy single-locale loading and indexes all 16 catalog domains plus `achievements.json` and `mainQuestNotes.json`.
- **Portable `spt-data-diff` `.json.gz` v2 snapshots:** Works offline without a full SPT install (English display names only; schema v1 snapshots are rejected with upgrade guidance).

## Development & Roadmap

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
- `npm run install:local` — build, verify, package, and install the `.vsix` into your local VS Code (`F5` also launches the Extension Development Host via `.vscode/launch.json`)

Triaged pre-v1 and post-v1 feature ideas, user perspectives, and disposition notes are tracked in [docs/IDEAS.md](docs/IDEAS.md).

## License

MIT
