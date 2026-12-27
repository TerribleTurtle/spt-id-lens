# SP Mod Forge (`sp-mod.com`) Listing Package (`v0.1.0`)

Ready-to-paste form metadata and description body for `SPT ID Lens` on SP Mod Forge.

## 1. Forge Mod Form Fields

- **Name:** `SPT ID Lens`
- **Teaser:** `Offline VS Code extension for SPT modders: hover tooltips, inline labels, broken-ID warnings, search, autocomplete, and MongoId generation.`
- **Category:** `Tools`
- **GUID:** `com.terribleturtle.sptidlens`
- **License:** `MIT`
- **Source & Marketplace Links:**
  - **GitHub Source:** `https://github.com/TerribleTurtle/spt-id-lens`
  - **VS Code Marketplace:** `https://marketplace.visualstudio.com/items?itemName=terribleturtle.spt-id-lens`
  - **Open VSX Registry:** `https://open-vsx.org/extension/terribleturtle/spt-id-lens`
- **Thumbnail:** `assets/icon.png`

## 2. Version (`0.1.0`) Form Fields

- **Version (SemVer):** `0.1.0`
- **SPT Version Constraint:** `>=3.11.0 <=5.0.0`
- **Direct Download Link:** `https://github.com/TerribleTurtle/spt-id-lens/releases/download/v0.1.0/spt-id-lens-0.1.0-forge.zip`
- **SHA-256 Checksums:** `https://github.com/TerribleTurtle/spt-id-lens/releases/download/v0.1.0/checksums.txt`
- **VirusTotal Scan Link (replace placeholder after `v0.1.0` release upload):**
  - **URL:** `https://www.virustotal.com/gui/file-analysis/<REPLACE_WITH_V0_1_0_FORGE_ZIP_VIRUSTOTAL_ID>/detection`
  - **Label:** `VirusTotal - Forge zip v0.1.0`

---

## 3. Forge Description Body (Copy Below)

> **Standalone VS Code and VSCodium editor extension for mod developers. Not a server or client mod.**
> Do not extract into `BepInEx/plugins/` or `user/mods/`. Mod manager install buttons do not apply; install through VS Code, VSCodium, or the `.vsix` package inside the manual Forge `.zip` download.

### What it does

Raw 24-character hex MongoIds make SPT mod configs, quests, assortments, loot tables, and C# or TypeScript source files hard to read and easy to mistype. `SPT ID Lens` indexes your local SPT 3.x to 5.0 `SPT_Data` directory (or a portable `< 10 MB` `spt-data-diff` `.json.gz` v2 snapshot) inside a background worker thread so your editor shows what every 24-hex ID actually represents without blocking the UI.

Pair `SPT ID Lens` with `spt-data-diff`: use `SPT ID Lens` inside VS Code or VSCodium while authoring and editing mod files, and use `spt-data-diff` in the terminal or CI to audit full cross-version server diffs.

### Key features

- **Rich hover tooltips and viewport inline labels:** Hover or read inline names next to 24-hex IDs across items, quests, traders, locations, hideout areas and recipes, presets, clothing customizations, trader suits, handbook categories, achievements, slots, prototypes, quest conditions, quest variables, and server config IDs.
- **Quiet broken-ID diagnostics:** Flags unrecognized 24-hex IDs only inside workspaces with a positive SPT mod signal (`sptIdLens.dataSource`, `.sptids*`, `mod.watch.jsonc`, SPT server or BepInEx `.csproj` references, `@spt/*` `package.json` dependencies, or `user/mods/` paths). Suppresses GUIDs, long SHA hashes, comments, lockfiles, build outputs, and mod-declared self-IDs.
- **Comment-safe Quick Fixes:** Add custom mod IDs directly to `.sptids.jsonc` (with custom display names and optional kind/shortName metadata) or add ignored IDs to `mod.watch.jsonc` (`ignoredIds`) without stripping existing JSONC comments.
- **Quick Search, context-gated autocomplete, and MongoId generator:** Search by name, short name, or ID with `@item`, `@quest`, `@trader`, `@location` (`@map`), `@hideout`, `@preset`, `@achievement`, `@suit`, `@customization`, `@handbook`, `@slot`, and `@custom` (`@sptids`) filters; trigger quote autocomplete on SPT JSON keys (`_tpl`, `parentId`, `traderId`, `questId`, `itemTplToClone`, `watchedIds`, `ignoredIds`) and `new MongoId("...")`; and generate valid monotonic 24-hex BSON MongoIds on demand.
- **Fast worker cache and multi-locale support:** Lazy-loads only your active locale (`sptIdLens.locale`, defaulting to `en`) from live `SPT_Data` and caches the compact index on disk keyed by file timestamps and sizes.

### Installation and quickstart

1. **Install the extension (pick one channel):**
   - **VS Code Marketplace:** Search for `terribleturtle.spt-id-lens` (`SPT ID Lens`) in the VS Code Extensions view, or run `code --install-extension terribleturtle.spt-id-lens`.
   - **Open VSX (VSCodium / Cursor):** Search for `terribleturtle.spt-id-lens` in the Extensions view, or run `codium --install-extension terribleturtle.spt-id-lens`.
   - **Offline Forge `.zip` archive:** Download `spt-id-lens-0.1.0-forge.zip`, extract `spt-id-lens-0.1.0.vsix` (`LICENSE` and `README.md` are included alongside it), and run **Extensions: Install from VSIX...** in VS Code or run `code --install-extension spt-id-lens-0.1.0.vsix`.
2. **Connect your SPT data source:**
   - If `sptIdLens.autoDetect` is enabled (default), the extension checks `SPT_DATA_DIR` / workspace `.env`, parent folders, and common local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`).
   - Or run **SPT ID Lens: Select Data Source** from the Command Palette (`Ctrl+Shift+P`) and pick your SPT folder, `SPT_Data` directory, or an `spt-data-diff` `.json.gz` v2 snapshot.

### Uninstallation

Open the Extensions view in VS Code or VSCodium, find **SPT ID Lens**, and click **Uninstall** (or run `code --uninstall-extension terribleturtle.spt-id-lens` / `codium --uninstall-extension terribleturtle.spt-id-lens` in a terminal).

To remove the optional local index cache as well, delete the `terribleturtle.spt-id-lens` folder under your editor's `User/globalStorage/` directory. Uninstalling never alters your SPT installation or mod files.

### Network activity and data safety

`SPT ID Lens` runs **100% offline** with **zero bundled game data**, **zero telemetry**, and **zero outbound network requests**.

- **Read-only on SPT data:** Your SPT installation and `.json.gz` snapshot files are opened strictly read-only.
- **Explicit workspace edits only:** The extension writes to your mod workspace only when you explicitly invoke an insert command or a Quick Fix on `.sptids.jsonc` or `mod.watch.jsonc` (plus its compact cache inside VS Code `globalStorage`).
- **Verifiable builds:** Compiled with readable `esbuild` output (`minifyIdentifiers: false`) in public GitHub Actions workflows with GitHub build provenance attestations, SHA-256 `checksums.txt`, VirusTotal scan verification, and MIT source code linked above.
