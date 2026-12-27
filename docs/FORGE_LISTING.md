# SP Mod Forge (`sp-mod.com`) Listing Package (`v0.1.0`)

Ready-to-paste form metadata and description body for `SPT ID Lens` on SP Mod Forge.

## 1. Forge Mod Form Fields

- **Name:** `SPT ID Lens`
- **Teaser:** `Offline VS Code extension for SPT modders: hover tooltips, Go-to-Definition/Peek, raw JSON viewer, inline labels, workspace broken-ID scan, search, autocomplete, and MongoId generation.`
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

- **Rich hover tooltips, Go-to-Definition / Peek, Raw SPT JSON viewer, and viewport inline labels:** Hover, `Ctrl+Click` / `F12` jump, `Alt+F12` Peek, or read inline names next to 24-hex IDs across items, quests, traders, locations, hideout areas and recipes, presets, clothing customizations, trader suits, handbook categories, achievements, slots, prototypes, quest conditions, quest variables, and server config IDs. Vanilla IDs open or peek read-only `spt-id-lens://entity/<kind>/<id>.jsonc` virtual JSONC tabs (even recursively inside virtual tabs), while custom `.sptids*` and workspace self-IDs jump straight to their exact file and line. Scoped hover action links (`Inspect Raw JSON` | `Copy ID` | `Inspect Parent`) extract full live `SPT_Data` JSON or pruned snapshot entries off-thread by entity kind with hover and inline labels active inside virtual tabs.
- **Plain-text log labels and Copy Selection with Resolved Names:** Renders viewport `[Name]` labels inside `.log`, `.txt`, `.md`, and untitled log pastes without triggering diagnostics on log or note files, and copies selected snippets with resolved names via **Copy Selection with Resolved Names** (`/* Name */` in code and JSONC; `[Name]` in logs and plain text).
- **Quiet broken-ID diagnostics and full Workspace Scan:** Flags unrecognized 24-hex IDs only inside workspaces with a positive workspace-scoped SPT signal (workspace/folder `sptIdLens.dataSource`, `.sptids*`, `mod.watch.jsonc`, SPT `.csproj` markers, `@spt/*` `package.json` dependencies, `user/mods/` paths, or SPT-verified `BepInEx/config` and `BepInEx/plugins/{spt,sptushonka}` folders — never bare `BepInEx` or `user/profiles`). Suppresses GUIDs, long SHA hashes, comments, lockfiles, build outputs, and mod-declared self-IDs collected off-thread. Run **Scan Workspace for Unknown IDs** (or click **Scan Workspace** in the Status Sidebar) to scan the full mod workspace off-thread while skipping SPT runtime/log/profile/cache directories and keeping results in the Problems panel across closed tabs.
- **Comment-safe Quick Fixes, `.sptids` shadow warnings, and Refactor Code Actions:** Add custom mod IDs to the nearest `.sptids.jsonc` (with custom display names and optional `kind`/`shortName`/`description` metadata) or add ignored IDs to `mod.watch.jsonc` (`ignoredIds`) without stripping JSONC comments, receive `sptIdLens.vanillaShadow` warnings when a `.sptids*` key duplicates a vanilla catalog ID, annotate recognized IDs with trailing `// Name` inline comments in comment-capable languages (never strict `.json`), and add recognized IDs or parent nodes to `watchedIds` / `watchedParents` when a `mod.watch.jsonc` profile is loaded.
- **Quick Search bulk insert, SPT 4/5 autocomplete, and MongoId generator:** Search by name, short name, or ID with `@item`, `@quest`, `@trader`, `@location` (`@map`), `@hideout`, `@preset`, `@achievement`, `@suit`, `@customization`, `@handbook`, `@slot`, `@parent:<node>`, and `@custom` (`@sptids`) filters; use Quick Search item buttons to insert `"<id>", // Name` or all transitive non-`Node` descendants of a category node while keeping single-Enter bare ID insert; trigger quote autocomplete on SPT 4/5 JSON keys (`_tpl`, `parentId`, `handbookParentId`, `cloneId`, `barter_scheme`, `traderId`, `questId`, `itemTplToClone`, `watchedIds`, `ignoredIds`) and C# `MongoId` constructors, casts, `Parse`, collections, table indexers, and `.Contains(...)` calls; and generate valid monotonic 24-hex BSON MongoIds on demand.
- **Fast worker cache and multi-locale support:** Lazy-loads only your active locale (`sptIdLens.locale`, defaulting to `en`, scoped per workspace/folder) from live `SPT_Data` and caches the compact index on disk keyed by file timestamps and sizes.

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
- **Explicit workspace edits only:** The extension writes to your mod workspace only when you explicitly invoke an insert command, Quick Fix, or Refactor Code Action on `.sptids.jsonc`, `mod.watch.jsonc`, or an open editor (plus its compact cache inside VS Code `globalStorage`).
- **Verifiable builds:** Compiled with readable `esbuild` output (`minifyIdentifiers: false`) in public GitHub Actions workflows with GitHub build provenance attestations, SHA-256 `checksums.txt`, VirusTotal scan verification, and MIT source code linked above.
