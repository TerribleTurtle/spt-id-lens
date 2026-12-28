# SP Mod Forge (`sp-mod.com`) Listing Package (`v0.1.0`)

Ready-to-paste form metadata and description body for `SPT ID Lens` on SP Mod Forge.

## 1. Forge Mod Form Fields

- **Name:** `SPT ID Lens`
- **Teaser:** `Offline VS Code workbench & bundled MCP server for SPT modders: rich hover stats, Go-to-Definition/Peek, raw JSON viewer, category browser, WTT mod indexing, workspace scan, and MongoId generation.`
- **Category:** `Tools`
- **GUID:** `com.terribleturtle.sptidlens`
- **License:** `MIT`
- **Source & Marketplace Links:**
  - **GitHub Source:** `https://github.com/TerribleTurtle/spt-id-lens`
  - **VS Code Marketplace:** `https://marketplace.visualstudio.com/items?itemName=terribleturtle.spt-id-lens`
  - **Open VSX Registry:** `https://open-vsx.org/extension/terribleturtle/spt-id-lens`
- **Thumbnail:** `assets/icon.png`
- **Preview Screenshots:**
  - `assets/preview-workbench.png` — Status sidebar, Handbook Category Browser, inline labels, custom `.sptids` entry, and rich armor hover card
  - `assets/preview-descendants.png` — Peek Descendants picker listing all 196 weapons with one-click bulk insert

## 2. Version (`0.1.0`) Form Fields

- **Version (SemVer):** `0.1.0`
- **SPT Version Constraint:** `>=3.11.0 <6.0.0`
- **Direct Download Link:** `https://github.com/TerribleTurtle/spt-id-lens/releases/download/v0.1.0/spt-id-lens-0.1.0-forge.zip`
- **SHA-256 Checksums:** `https://github.com/TerribleTurtle/spt-id-lens/releases/download/v0.1.0/checksums.txt`
- **VirusTotal Scan Link (replace placeholder after `v0.1.0` release upload):**
  - **URL:** `https://www.virustotal.com/gui/file-analysis/<REPLACE_WITH_V0_1_0_FORGE_ZIP_VIRUSTOTAL_ID>/detection`
  - **Label:** `VirusTotal - Forge zip v0.1.0`

---

## 3. Forge Description Body (Copy Below)

> **Standalone VS Code and VSCodium editor extension for mod developers. Not a server or client mod.**
> Do not extract into `BepInEx/plugins/` or `user/mods/`. Mod manager install buttons do not apply; install through VS Code, VSCodium, or the `.vsix` package inside the manual Forge `.zip` download.

### Preview

![SPT ID Lens workbench showing Status sidebar, Handbook Category Browser, inline labels, custom .sptids entry, and rich armor hover card](https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/assets/preview-workbench.png)

![SPT ID Lens Peek Descendants picker listing 196 weapons with one-click bulk insert](https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/assets/preview-descendants.png)

### What it does

Raw 24-character hex MongoIds make SPT mod configs, quests, assortments, loot tables, and C# or TypeScript files hard to read and easy to mistype. `SPT ID Lens` indexes your local SPT 3.11–5.x `SPT_Data` folder (or a portable `spt-data-diff` `.json.gz` v2 snapshot) in a background worker thread so your editor shows what every 24-hex ID represents without blocking the UI.

Pair `SPT ID Lens` with `spt-data-diff`: use `SPT ID Lens` inside VS Code or VSCodium while authoring mod files, and use `spt-data-diff` in the terminal or CI to audit full cross-version server diffs.

### Key features

- **Rich offline hover cards, Go-to-Definition / Peek & Raw SPT JSON viewer:** Hover, `Ctrl+Click` / `F12` jump, `Alt+F12` Peek, or view inline `/* ShortName */` labels next to 24-hex IDs across items, quests, traders, locations, hideout areas/recipes, presets, clothing customizations, trader suits, handbook categories, achievements, slots, prototypes, quest conditions/variables, and config IDs. Hover cards show ammo ballistics, weapon stats, hard-plate and soft-armor classes, medical/food/key/mag/mod stats, quest prereqs/objectives/rewards, and hideout stages/crafts identically on live `SPT_Data` and v2 snapshots. Vanilla IDs open read-only `spt-id-lens://` JSONC tabs (including recursive jumps inside raw JSON tabs), while `.sptids*`, external mod IDs, and workspace self-IDs jump to their exact file and line.
- **Interactive Category / Hierarchy Browser & Descendant Peek:** Browse Template Nodes, Handbook Categories (including `Uncategorized Items`), and Entity Kinds in the **Browser** sidebar view with live filtering, item counts, 200-item pagination, and one-click Inspect, Insert, Copy, and Bulk-Insert Descendants actions.
- **Trust-gated multi-mod indexing & Export `.sptids.jsonc`:** Opt in per trusted workspace to index external `.sptids*` files (`sptIdLens.extraIdFiles`) or installed `user/mods/` (`sptIdLens.indexInstalledMods`, including WTT-CommonLib `db/*` layouts), or run **Export `.sptids.jsonc` from Mod** to generate or merge custom ID definitions without stripping JSONC comments.
- **Bundled offline MCP server for AI coding agents:** Ships with a zero-dependency local stdio MCP server (`dist/mcp-server.js`, 8 read-only tools for lookup, search, raw JSON inspection, descendant listing, workspace scanning, MongoId generation, text annotation, and index summary) plus one-click **Copy MCP Server Config** so AI assistants resolve real SPT IDs offline instead of guessing them.
- **Plain-text log labels & Copy Selection with Resolved Names:** Renders `[Name]` viewport labels in `.log`, `.txt`, `.md`, and untitled log pastes without emitting diagnostics on log files, and copies excerpts with resolved names (`/* Name */` in code/JSONC; `[Name]` in logs/plain text).
- **Quiet unknown-ID diagnostics & full Workspace Scan:** Flags unrecognized 24-hex IDs only in workspaces with a positive SPT signal (never bare `BepInEx` or `user/profiles`), while skipping GUIDs, SHA hashes, comments, lockfiles, build outputs, and mod-declared self-IDs. Run **Scan Workspace for Unknown IDs** to scan your whole mod off-thread and keep results in the Problems panel across closed tabs.
- **Comment-safe Quick Fixes, Refactor Actions, Search & Autocomplete:** Add custom IDs to `.sptids.jsonc`, add ignored or watched IDs/nodes to `mod.watch.jsonc`, catch `.sptids` keys shadowing vanilla IDs, annotate IDs with trailing `// Name` comments (comment-capable files only), search with `@item`/`@quest`/`@trader`/`@parent:<node>`/`@custom` filters, trigger quote autocomplete on SPT 4/5 JSON keys and C# `MongoId` expressions, and generate monotonic 24-hex MongoIds.
- **Fast disk cache & multi-locale support:** Lazy-loads only your active locale (`sptIdLens.locale`, defaulting to `en`) from live `SPT_Data` and caches the compact index on disk keyed by file timestamps and sizes.

### Installation and quickstart

1. **Install the extension (pick one channel):**
   - **VS Code Marketplace:** Search for `terribleturtle.spt-id-lens` (`SPT ID Lens`) in the Extensions view, or run `code --install-extension terribleturtle.spt-id-lens`.
   - **Open VSX (VSCodium / Cursor):** Search for `terribleturtle.spt-id-lens` in the Extensions view, or run `codium --install-extension terribleturtle.spt-id-lens`.
   - **Offline Forge `.zip` archive:** Download `spt-id-lens-0.1.0-forge.zip`, extract `spt-id-lens-0.1.0.vsix` (`LICENSE` and `README.md` are included alongside it), and run **Extensions: Install from VSIX...** in VS Code or run `code --install-extension spt-id-lens-0.1.0.vsix`.
2. **Connect your SPT data source:**
   - With `sptIdLens.autoDetect` enabled (default), SPT ID Lens checks `SPT_DATA_DIR`, workspace `.env`, parent folders, and common local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`). In VS Code Restricted Mode (untrusted workspaces), workspace `.env` and parent-folder probing are skipped; user-level `SPT_DATA_DIR`, drive auto-detect, and User/Global `sptIdLens.dataSource` still work.
   - Or run **SPT ID Lens: Select Data Source** from the Command Palette (`Ctrl+Shift+P`) to pick an SPT folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` v2 snapshot.

### Uninstallation

Open the Extensions view in VS Code or VSCodium, find **SPT ID Lens**, and click **Uninstall** (or run `code --uninstall-extension terribleturtle.spt-id-lens` / `codium --uninstall-extension terribleturtle.spt-id-lens`).

To remove the optional local index cache as well, delete the `terribleturtle.spt-id-lens` folder under your editor's `User/globalStorage/` directory. Uninstalling never alters your SPT installation or mod files.

### Network activity and data safety

`SPT ID Lens` runs **100% offline** with **zero bundled game data**, **zero telemetry**, and **zero outbound network requests**.

- **Read-only on SPT data & Workspace Trust safe:** Your SPT installation, installed mods, and `.json.gz` snapshots are opened strictly read-only. In Restricted Mode, workspace-configured `dataSource`, workspace `.env` / parent-folder auto-detect, `extraIdFiles`, and `user/mods/` indexing stay disabled until you trust the workspace (while user-level `SPT_DATA_DIR`, local drive auto-detect, and User/Global `dataSource` continue working). The bundled MCP server runs strictly over local stdio with startup-locked paths.
- **Explicit workspace edits only:** The extension writes to your mod workspace only when you explicitly invoke an insert command, Quick Fix, or Refactor Code Action on `.sptids.jsonc`, `mod.watch.jsonc`, or an open editor (plus its compact cache inside VS Code `globalStorage`).
- **Verifiable builds:** Compiled with readable `esbuild` output (`minifyIdentifiers: false`) in public GitHub Actions workflows with GitHub build provenance attestations, SHA-256 `checksums.txt`, VirusTotal scan verification, and MIT source code linked above.
