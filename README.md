# SPT ID Lens

Offline VS Code extension providing hover tooltips, inline labels, quiet diagnostics, Quick Fixes, quick search/insert, context-gated autocomplete, and MongoId generation for 24-hex SPT IDs.

## Highlights

- **100% Offline, Zero Bundled Game Data:** Reads directly from your local SPT installation (`SPT_Data`) or a portable `spt-data-diff` `.json.gz` v2 snapshot.
- **Non-Blocking Worker Indexing & Disk Cache:** Parses SPT JSON/JSONC and `.json.gz` snapshots inside a Node `worker_threads` worker and caches the compact index in VS Code global storage keyed by file mtimes and sizes.
- **Hover Tooltips & Viewport Inline Labels:** Resolves items, quests, traders, locations, hideout areas/recipes, presets, customizations, suits, handbook categories, achievements, slots, prototypes, quest conditions/variables, and config IDs.
- **Quiet Outside SPT:** Diagnostics activate only in workspaces with a positive SPT signal (`sptIdLens.dataSource`, `.sptids*`, `mod.watch.jsonc`, SPT/BepInEx `.csproj`, `@spt/*` `package.json`, or `user/mods/`).
- **Comment-Safe Quick Fixes:** Add unrecognized IDs directly to `.sptids.jsonc` or `mod.watch.jsonc` (`ignoredIds`) while preserving JSONC comments and schema compliance.
- **Quick Search, Context-Gated Autocomplete & MongoId Generator:** Search and insert IDs with `@item` / `@quest` / `@trader` / `@location` / `@custom` filters, trigger quote autocomplete on SPT JSON keys (plus `Ctrl+Space` anywhere), and generate fresh 24-hex MongoIds.

## Settings

| Setting | Default | Description |
| :--- | :--- | :--- |
| `sptIdLens.dataSource` | `""` | Path to an SPT installation folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` snapshot. |
| `sptIdLens.locale` | `"en"` | Active locale code for live `SPT_Data` display names (snapshots always use English display names). |
| `sptIdLens.autoDetect` | `true` | Auto-discover a local SPT installation when `sptIdLens.dataSource` is empty. |
| `sptIdLens.inlineLabels.enabled` | `true` | Render inline entity name labels next to recognized 24-hex IDs in the active viewport. |
| `sptIdLens.diagnostics.enabled` | `true` | Highlight unrecognized 24-hex IDs in SPT mod workspaces. |

## Commands

- **SPT ID Lens: Select Data Source** (`sptIdLens.selectDataSource`)
- **SPT ID Lens: Select Locale** (`sptIdLens.selectLocale`)
- **SPT ID Lens: Reload Database** (`sptIdLens.reloadDatabase`)
- **SPT ID Lens: Toggle Inline Labels** (`sptIdLens.toggleInlineLabels`)
- **SPT ID Lens: Search & Insert ID** (`sptIdLens.quickSearch`)
- **SPT ID Lens: Generate MongoId** (`sptIdLens.generateMongoId`)

## Custom IDs (`.sptids.jsonc`)

Create `.sptids`, `.sptids.json`, or `.sptids.jsonc` in your workspace root to label custom mod IDs and suppress unknown-ID warnings:

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/schemas/sptids.v1.schema.json",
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

## License

MIT
