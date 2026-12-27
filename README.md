# SPT ID Lens

Offline VS Code extension providing hover tooltips, Go-to-Definition and inline Peek, raw SPT JSON inspection, inline labels, quiet diagnostics, workspace scans, comment-safe Quick Fixes and Refactor Actions, quick search/insert, context-gated autocomplete, copy-with-names, and MongoId generation for 24-hex SPT IDs.

## Highlights

- **100% Offline, Zero Bundled Game Data:** Reads directly from your local SPT installation (`SPT_Data`) or a portable `spt-data-diff` `.json.gz` v2 snapshot.
- **Non-Blocking Worker Indexing & Disk Cache:** Parses SPT JSON/JSONC and `.json.gz` snapshots inside a Node `worker_threads` worker and caches the compact index in VS Code global storage keyed by file mtimes and sizes.
- **Hover Tooltips, Go-to-Definition / Peek, Raw SPT JSON Viewer, Log Labels & Copy with Names:** Resolves items, quests, traders, locations, hideout areas/recipes, presets, customizations, suits, handbook categories, achievements, slots, prototypes, quest conditions/variables, and config IDs — with `Ctrl+Click` / `F12` Go-to-Definition and `Alt+F12` inline Peek (opening read-only `spt-id-lens://entity/<kind>/<id>.jsonc` raw JSON for vanilla IDs even recursively inside virtual tabs, and jumping to exact file/line/column declarations for `.sptids*` keys and workspace C#/TS/JSON self-IDs), scoped hover action links (`Inspect Raw JSON` | `Copy ID` | `Inspect Parent`) extracted off-thread by entity kind (full live `SPT_Data` JSON or pruned snapshot entry with header banner, complete with hover and inline labels inside the virtual tab), plain-text inline labels in `.log`, `.txt`, `.md`, and untitled log pastes (`[Name]`), plus **Copy Selection with Resolved Names** (`/* Name */` in code/JSONC, `[Name]` in logs/plain text).
- **Quiet Outside SPT & Workspace Scan:** Diagnostics activate only in workspaces with a positive workspace-scoped SPT signal (workspace/folder `sptIdLens.dataSource`, `.sptids*`, `mod.watch.jsonc`, SPT `.csproj`, `@spt/*` `package.json`, `user/mods/`, or SPT-verified `BepInEx/config` / `BepInEx/plugins/{spt,sptushonka}` — never bare `BepInEx` or `user/profiles`). Run **Scan Workspace for Unknown IDs** (or click **Scan Workspace** in the Status Sidebar) to scan all mod files off-thread and keep results in the Problems panel across closed tabs.
- **Comment-Safe Quick Fixes & Refactor Actions:** Add unrecognized IDs to the nearest `.sptids.jsonc` or `mod.watch.jsonc` (`ignoredIds`), get `.sptids` vanilla-shadow warnings (`sptIdLens.vanillaShadow`) when a custom entry duplicates a vanilla ID, annotate recognized IDs with trailing `// Name` inline comments in comment-capable languages (`.cs`, `.ts`, `.js`, `.jsonc` — never strict `.json`), and add recognized IDs or parent nodes to `watchedIds` / `watchedParents` when a `mod.watch.jsonc` profile is present.
- **Quick Search, Context-Gated Autocomplete & MongoId Generator:** Search and insert IDs with `@item`, `@quest`, `@trader`, `@location` (`@map`), `@hideout`, `@preset`, `@achievement`, `@suit`, `@customization`, `@handbook`, `@slot`, `@parent:<node>`, and `@custom` (`@sptids`) filters; use Quick Search item buttons to insert `"<id>", // Name` or all transitive non-`Node` descendants of a category node while keeping single-Enter bare ID insertion; trigger quote autocomplete on SPT 4/5 JSON keys (`parentId`, `handbookParentId`, `cloneId`, `barter_scheme`) and C# `MongoId` constructors, collections, table indexers, and `.Contains(...)` calls (plus `Ctrl+Space` anywhere); and generate fresh 24-hex MongoIds.
- **Status Sidebar & Status Bar:** Inspect the active data source, locale, indexed entity breakdown, custom `.sptids` count, and diagnostics state from the Activity Bar view or status bar indicator.

## Settings

| Setting | Default | Scope | Description |
| :--- | :--- | :--- | :--- |
| `sptIdLens.dataSource` | `""` | Resource | Path to an SPT installation folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` snapshot. |
| `sptIdLens.locale` | `"en"` | Resource | Active locale code for live `SPT_Data` display names (snapshots always use English display names). |
| `sptIdLens.autoDetect` | `true` | Window | Auto-discover a local SPT installation when `sptIdLens.dataSource` is empty. |
| `sptIdLens.inlineLabels.enabled` | `true` | Resource | Render inline entity name labels next to recognized 24-hex IDs in the active viewport. |
| `sptIdLens.diagnostics.enabled` | `true` | Resource | Highlight unrecognized 24-hex IDs in SPT mod workspaces. |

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

## Custom IDs (`.sptids.jsonc`)

Create `.sptids`, `.sptids.json`, or `.sptids.jsonc` in your workspace root or a nested mod subfolder (up to depth 2; Quick Fixes route to the nearest nested config) to label custom mod IDs and suppress unknown-ID warnings (validated offline automatically via the extension's bundled schema):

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

Precedence: **vanilla SPT database** -> **`.sptids`** (provides labels and suppresses warnings) -> **`mod.watch.jsonc` `ignoredIds`** (suppresses warnings only).

## Data Sources & Auto-Detection

When `sptIdLens.dataSource` is empty and `sptIdLens.autoDetect` is enabled, SPT ID Lens checks in order:

1. `SPT_DATA_DIR` environment variable or workspace `.env`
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
- `npm run test:coverage` — V8 coverage report for `src/core/**` and `src/worker/**`
- `npm run test:corpus` — skip-if-absent local multi-snapshot, live `SPT_Data`, and differential `spt-data-diff` mod corpus parity
- `npm run test:host` — isolated VS Code Extension Host E2E matrix (with built-in `vscode.json-language-features` enabled)
- `npm run test:vsix` — black-box Extension Host smoke test against the installed `.vsix` package
- `npm run install:local` — build, verify, package, and install the `.vsix` into your local VS Code (`F5` also launches the Extension Development Host via `.vscode/launch.json`)

Triaged pre-v1 and post-v1 feature ideas, user perspectives, and disposition notes are tracked in [docs/IDEAS.md](docs/IDEAS.md).

## License

MIT
