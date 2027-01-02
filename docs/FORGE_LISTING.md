# SP Mod Forge (`sp-mod.com`) Submission Sheet (`v1.3.2`)

Validated against `SP-Tushonka/forge` (`https://sp-mod.com`, Create Mod and Create Mod Version forms) for a single-build `Tools` release.

## 1. Create Mod form fields

| Field | Rule | Value to enter |
| :--- | :--- | :--- |
| Thumbnail | Optional (square PNG, max 2 MB) | Upload `assets/icon.png` (256x256 transparent PNG) |
| Name | Required (max 75 chars) | `SPT ID Lens` |
| Mod GUID | Required for SPT `>=4.0.0` (lowercase reverse-domain, max 255) | `com.terribleturtle.sptidlens` |
| Teaser | Required (max 255 chars; 206 chars) | `SPT 3.11-5.0 inline ID names, hover stats, raw JSON, and category browser in VS Code, read offline from your local SPT install or snapshots, with unknown-ID checks, WTT mod indexing, and a local MCP server.` |
| Description | Required (Markdown) | Paste Section 3 below verbatim |
| License | Required | `MIT License` |
| Category | Required | `Tools` |
| Invite collaborators | Optional | Leave empty |
| Source Code Link 1 (URL / Label) | Required | `https://github.com/TerribleTurtle/spt-id-lens` / `GitHub Repository` |
| Source Code Link 2 (URL / Label) | Optional | `https://marketplace.visualstudio.com/items?itemName=terribleturtle.spt-id-lens` / `VS Code Marketplace` |
| Publish Date | Optional | `Now` |
| General Disclosure | Checkboxes | Contains Ads: `No`, Show Cheat Warning: `No` |
| Comments | Checkbox | Disable Comments: `No` |
| Issues | Checkbox | Enable Issues: `No` (issues tracked on GitHub) |
| Add-ons / Mod Lists | Checkboxes | Disable Add-ons: `Yes`, Disable Mod Lists: `Yes` |
| Notifications | Checkbox | Subscribe to Comment Notifications: `Yes` (optional) |

## 2. Create Mod Version form fields (`1.3.2`, single-build `Tools` release)

| Field | Rule | Value to enter |
| :--- | :--- | :--- |
| Version Number | Required (bare SemVer, max 50 chars) | `1.3.2` |
| Description | Required (Markdown; opening ~250 chars shown in Discord) | Paste Section 4 below verbatim |
| Download Link | Required (direct `.zip`/`.7z`, max 255 chars) | `https://github.com/TerribleTurtle/spt-id-lens/releases/download/v1.3.2/spt-id-lens-1.3.2-forge.zip` |
| SPT Version Constraint | Required (single-minor SemVer range, max 75 chars) | `~5.0.0` |
| VirusTotal Link 1 (URL) | Required (canonical `https://www.virustotal.com/gui/file/<64-hex-sha256>`) | Update from published `v1.3.2` GitHub Release asset SHA-256: `https://www.virustotal.com/gui/file/<64-hex-sha256>` |
| VirusTotal Link 1 (Label) | Optional (max 255 chars) | `spt-id-lens-1.3.2-forge.zip` |
| Fika Compatibility | Dropdown | `Compatibility Unknown` |
| Mod Dependencies | Optional | Leave empty |
| Publish Date | Optional | `Now` |

---

## 3. Forge Description Body (Paste into Create Mod -> Description)

> **Standalone VS Code and VSCodium extension for mod developers. Not a server or client mod.**
> Do not extract into `BepInEx/plugins/` or `SPT_Runtime/user/mods/`. Mod manager install buttons do not apply; install from VS Code Marketplace or install the `.vsix` file inside the Forge download.

{.is-warning}

An offline VS Code extension and local MCP server for SPT 3.11-5.0 modders. Point it at your local `SPT_Data` folder (or a portable `spt-data-diff` `.json.gz` v2 snapshot) to turn 24-hex MongoIds in JSON, JSONC, C#, TypeScript, configs, and server logs into readable names, stats, and raw JSON tabs without hardcoded game databases.

![SPT ID Lens workbench showing the Status sidebar, Handbook Category Browser, inline labels, custom .sptids entry, unknown-ID warning, and armor hover card](https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/assets/preview-workbench.png)

*Inline ID labels, custom `.sptids` entries, unknown-ID warnings, offline hover stats, and the Handbook Category Browser.*

## Overview {.tabset}

### What It Does

- Inline labels and log readability: shows `/* ShortName */` labels next to recognized 24-hex IDs in JSON, JSONC, C#, TypeScript, and config files, plus `[Name]` labels in `.log`, `.txt`, `.md`, and untitled log pastes without raising warnings on logs.
- Rich hover stats and raw JSON viewer: hover any ID for ballistics, flea blacklist and stack sizes, weapon and armor zones, stim buffs, grenades, scopes, containers, quests, hideout crafts, Scav Case yields, maps, traders, suits, customizations, or presets. Press `Ctrl+Click`, `F12`, or `Alt+F12` to open read-only `spt-id-lens://` raw JSON tabs or jump to custom declarations.

![Split editor with loadout.jsonc beside a read-only virtual raw SPT JSON tab showing recursive inline ammo labels](https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/assets/preview-raw-json.png)

*Read-only `spt-id-lens://` raw JSON tabs open side by side with recursive inline labels inside nested item and ammo filters.*

- Category browser, search, and bulk insert: browse Handbook Categories, Template Nodes (including custom items with a `parentId`), and Entity Kinds with `@item`/`@quest`/`@custom`/`@parent:` filters, match counts, clickable inspection, bulk insert, and Peek Descendants.

![SPT ID Lens Search and Insert ID picker showing matching items, quests, and presets with offline stats and quick-inspect buttons](https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/assets/preview-search.png)

*Quick Search filters items, quests, and presets offline with stat previews and one-click raw JSON inspection.*

- Custom IDs and installed mods: reads `.sptids*` files (up to 10 MB per file, including nested-locale layouts) without modifying legacy `.sptids` files, indexes opt-in `extraIdFiles` or installed `user/mods/` (including WTT mods and custom traders) from the Status sidebar, and exports portable `.sptids.jsonc` files from single mods or all installed `user/mods/` with automatic `parentId` links and scan-cap warnings.
- Quiet unknown-ID checks and authoring tools: flags unrecognized 24-hex IDs only in SPT workspaces (keeping the Status Bar and editor menu hidden elsewhere), runs background workspace scans, and adds Quick Fixes, quote autocomplete, Copy Selection with Resolved Names, and MongoId generation.
- Local MCP server: bundles a local stdio MCP server with 8 read-only lookup, search, raw JSON, descendant, scan, and annotation tools plus one-click config copy (including `.vscode/mcp.json`).

Works alongside [spt-data-diff](https://sp-mod.com/mod/3568/spt-data-diff) for cross-version diffs and portable `.json.gz` snapshots, and [SPT Preset Exporter](https://spt-presets.terribleturtles.dev) for exporting profile weapon builds to `ItemPresets` and WTT-CommonLib JSON.

### Install & Setup

Install from whichever channel you prefer:

1. VS Code Marketplace: search for `terribleturtle.spt-id-lens` (`SPT ID Lens`) in Extensions, or run `code --install-extension terribleturtle.spt-id-lens`.
2. Manual VSIX (VSCodium, Cursor, or offline VS Code): download the archive from the Versions tab on Forge (or grab the `.vsix` directly from GitHub Releases), extract the `.vsix` file, and run Extensions -> Install from VSIX (or `code --install-extension <file>.vsix` / `codium --install-extension <file>.vsix`).

Auto-detection checks `SPT_DATA_DIR`, trusted workspace `.env`, a unique parent SPT install enclosing your open folder, and common local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`, `~/SPT*`, `~/Games/SPT*`, and `~/Desktop/SPT*`). You can also open the Command Palette (`Ctrl+Shift+P`) and run `SPT ID Lens: Select Data Source` to pick a detected install (saved as your User default, with a per-workspace option), browse for your SPT root folder (containing `SPT_Runtime/`) or `SPT_Data` folder, or load a portable `spt-data-diff` `.json.gz` v2 snapshot.

Editing a single standalone `config.json` or compiled mod folder (no `.csproj`, `package.json`, `.sptids*`, or `SPT_Data` inside)? Click the **SPT ID Lens** magnifying-glass icon in the left Activity Bar once to activate it; the extension stays quiet in unrelated repos until you do.

Modding on a second PC or laptop without a full SPT install? Generate a portable v2 snapshot once from any SPT install:

```bash
spt-data-diff snapshot <SPT_Data> <out.json.gz>
```

Then run `SPT ID Lens: Select Data Source` -> `Browse for .json.gz snapshot...` and pick the **`.json.gz` file itself** (not `sptIdLens.extraIdFiles`, which is only for custom `.sptids*` or mod folders). Pointing `sptIdLens.dataSource` at a folder containing a single `.json.gz` snapshot also resolves automatically with a non-blocking tip recommending the direct file path.

To uninstall, remove SPT ID Lens from the Extensions view (or run `code --uninstall-extension terribleturtle.spt-id-lens`). You can optionally delete the `terribleturtle.spt-id-lens` cache folder under VS Code `User/globalStorage/`. Uninstalling never touches your SPT install or mod files.

### Info & Safety

Runs offline with no bundled game data, no telemetry, and no outbound network requests. Your SPT installation, installed mods, and snapshots are opened read-only. In VS Code Restricted Mode, workspace data source paths, external ID files, and installed `user/mods/` indexing stay disabled until you trust the workspace.

Releases are built in public GitHub Actions workflows with readable bundles, SHA-256 `checksums.txt`, and build provenance attestations.

AI writes the code; I handle the design, testing, and maintenance.

Independent community tool, not affiliated with or endorsed by the SPT or BepInEx teams.

{.endtabset}

---

## 4. Version Notes for `1.3.2` (Paste into Create Mod Version -> Description)

```markdown
More accurate Flea blacklist hover badges from SPT's Ragfair config, plus smoother offline snapshot setup and 10 MB custom ID files for large modpacks.

- Ragfair config Flea bans: hover cards now honor SPT's `configs/ragfair.json` custom item bans, category bans, and damaged ammo pack rules on live `SPT_Data` and v2 snapshots, auto-refreshing local caches.
- Larger custom ID files: raised the `.sptids*` read, export, Quick Fix, and editor buffer limit from 2 MB to 10 MB so large modpack exports load cleanly, with explicit skip warnings in Output if a file exceeds the cap.
- Single-snapshot folder fallback: pointing your data source at a folder holding one `.json.gz` v2 snapshot now loads automatically and logs a direct-file tip, while rejecting multi-snapshot folders, symlinks, and oversized files.
- Smarter browse recovery: folder and snapshot browse dialogs now reopen in your configured path (or its parent folder) when safe, skipping network shares, symlinks, and untrusted workspace paths.
- Clearer setup guidance: tightened setting hints and docs for `.json.gz` snapshots, custom ID files, and activating the sidebar on standalone config files.

Install in VS Code via Marketplace, or install the `.vsix` inside this Forge zip (also on GitHub Releases) for VSCodium, Cursor, or offline setups. Do not extract into `BepInEx/plugins/` or `SPT_Runtime/user/mods/`.
```
