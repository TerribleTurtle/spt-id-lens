# SP Mod Forge (`sp-mod.com`) Submission Sheet (`v0.1.0`)

Validated against `SP-Tushonka/forge` (`https://sp-mod.com`, Create Mod and Create Mod Version forms) for a single-build `Tools` release.

## 1. Create Mod form fields

| Field | Rule | Value to enter |
| :--- | :--- | :--- |
| Thumbnail | Optional (square PNG, max 2 MB) | Upload `assets/icon.png` (256x256 transparent PNG) |
| Name | Required (max 75 chars) | `SPT ID Lens` |
| Mod GUID | Required for SPT `>=4.0.0` (lowercase reverse-domain, max 255) | `com.terribleturtle.sptidlens` |
| Teaser | Required (max 255 chars; 178 chars) | `Offline VS Code extension and local MCP server for SPT modders. Resolves 24-hex MongoIds with inline labels, hover stats, raw JSON inspection, category browsing, and WTT indexing.` |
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

## 2. Create Mod Version form fields (`0.1.0`, single-build `Tools` release)

| Field | Rule | Value to enter |
| :--- | :--- | :--- |
| Version Number | Required (bare SemVer, max 50 chars) | `0.1.0` |
| Description | Required (Markdown; opening ~250 chars shown in Discord) | Paste Section 4 below verbatim |
| Download Link | Required (direct `.zip`/`.7z`, max 255 chars) | `https://github.com/TerribleTurtle/spt-id-lens/releases/download/v0.1.0/spt-id-lens-0.1.0-forge.zip` |
| SPT Version Constraint | Required (single-minor SemVer range, max 75 chars) | `~5.0.0` |
| VirusTotal Link 1 (URL) | Required (canonical `https://www.virustotal.com/gui/file/<64-hex-sha256>`) | `https://www.virustotal.com/gui/file/<REPLACE_WITH_V0_1_0_FORGE_ZIP_SHA256>` |
| VirusTotal Link 1 (Label) | Optional (max 255 chars) | `spt-id-lens-0.1.0-forge.zip` |
| Fika Compatibility | Dropdown | `Compatibility Unknown` |
| Mod Dependencies | Optional | Leave empty |
| Publish Date | Optional | `Now` |

---

## 3. Forge Description Body (Paste into Create Mod -> Description)

> **Standalone VS Code and VSCodium extension for mod developers. Not a server or client mod.**
> Do not extract into `BepInEx/plugins/` or `SPT_Runtime/user/mods/`. Mod manager install buttons do not apply; install from VS Code Marketplace, Open VSX, or the `.vsix` file inside the Forge download.

{.is-warning}

An offline VS Code extension and local MCP server for SPT 3.11-5.0 modders. Point it at your local `SPT_Data` folder (or a portable `spt-data-diff` `.json.gz` v2 snapshot) to turn 24-hex MongoIds in JSON, JSONC, C#, TypeScript, configs, and server logs into readable names, stats, and raw JSON tabs without hardcoded game databases.

![SPT ID Lens workbench showing Status sidebar, Handbook Category Browser, inline labels, custom .sptids entry, and armor hover card](https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/assets/preview-workbench.png)

![SPT ID Lens Peek Descendants picker listing 196 weapons with one-click bulk insert](https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/assets/preview-descendants.png)

## Overview {.tabset}

### What It Does

- Inline labels and log readability: shows `/* ShortName */` labels next to recognized 24-hex IDs across JSON, JSONC, C#, TypeScript, and config files, plus `[Name]` labels in `.log`, `.txt`, `.md`, and untitled log pastes without raising warnings on log files.
- Rich hover cards and raw JSON viewer: hover any ID for item ballistics, weapon and armor stats, medical/food/key/mag/mod values, quest chains, or hideout recipes. Use `Ctrl+Click`, `F12`, or `Alt+F12` to open read-only `spt-id-lens://` raw JSON tabs for vanilla IDs or jump straight to custom `.sptids*` and mod declarations.
- Category browser and bulk insert: explore Template Nodes, Handbook Categories (including uncategorized items), and Entity Kinds in the Browser sidebar with live filtering, counts, 200-item paging, and one-click Descendant Peek or bulk insert.
- Custom mod and WTT indexing: opt in per trusted workspace to index external `.sptids*` files or installed `user/mods/` (including WTT-CommonLib `db/*` layouts), or export a comment-safe `.sptids.jsonc` file from a mod folder.
- Quiet unknown-ID checks and authoring tools: flags unrecognized 24-hex IDs only in SPT mod workspaces (never unrelated repos, bare `BepInEx`, or `user/profiles`), runs off-thread workspace scans, offers comment-safe Quick Fixes, Quick Search with kind/parent filters, quote autocomplete, Copy Selection with Resolved Names, and monotonic MongoId generation.
- Local MCP server: bundles a local stdio MCP server with 8 read-only lookup, search, raw JSON, descendant, workspace scan, and annotation tools plus one-click config copy so AI coding assistants read your real SPT database offline.

Pairs well with `spt-data-diff`: use SPT ID Lens inside VS Code while writing mod files, and use `spt-data-diff` in the terminal or CI to audit full cross-version server diffs.

### Install & Setup

Install from whichever channel you prefer:

1. VS Code Marketplace: search for `terribleturtle.spt-id-lens` (`SPT ID Lens`) in Extensions, or run `code --install-extension terribleturtle.spt-id-lens`.
2. Open VSX (VSCodium / Cursor): search for `terribleturtle.spt-id-lens`, or run `codium --install-extension terribleturtle.spt-id-lens`.
3. Manual Forge zip: download the archive from the Versions tab, extract the `.vsix` file, and run Extensions -> Install from VSIX in VS Code (or `code --install-extension <file>.vsix`).

Auto-detection checks `SPT_DATA_DIR`, trusted workspace `.env` and parent folders, and common local install paths (`<Drive>:\SPT*`, `<Drive>:\Games\SPT*`). You can also open the Command Palette (`Ctrl+Shift+P`) and run `SPT ID Lens: Select Data Source` to pick an SPT root folder (containing `SPT_Runtime/`), an `SPT_Data` folder, or an `spt-data-diff` `.json.gz` v2 snapshot.

To uninstall, remove SPT ID Lens from the Extensions view (or run `code --uninstall-extension terribleturtle.spt-id-lens`). You can optionally delete the `terribleturtle.spt-id-lens` cache folder under VS Code `User/globalStorage/`. Uninstalling never touches your SPT install or mod files.

### Info & Safety

Runs offline with no bundled game data, no telemetry, and no outbound network requests. Your SPT installation, installed mods, and snapshots are opened read-only. In VS Code Restricted Mode, workspace data source paths, external ID files, and installed `user/mods/` indexing stay disabled until you trust the workspace.

Releases are built in public GitHub Actions workflows with readable bundles, SHA-256 `checksums.txt`, and build provenance attestations.

AI writes the code; I handle the design, testing, and maintenance.

Independent community tool, not affiliated with or endorsed by the SPT or BepInEx teams.

{.endtabset}

---

## 4. Version Notes for `0.1.0` (Paste into Create Mod Version -> Description)

```markdown
Initial release of SPT ID Lens, an offline VS Code extension and local MCP server for 24-hex SPT MongoIds. Reads directly from your local SPT_Data folder or an spt-data-diff v2 snapshot with zero bundled game data.

- Inline labels, hover stats, and raw JSON: view item, weapon, armor, quest, and hideout stats on hover, inline names in code and `.log` files, and `Ctrl+Click` raw JSON tabs.
- Category browser and search: browse Template Nodes, Handbook Categories, and Entity Kinds in the sidebar, peek descendants, bulk-insert IDs, or generate fresh 24-hex MongoIds.
- Custom mod and WTT support: opt in per trusted workspace to index `.sptids*` files or installed `user/mods/` (including WTT `db/*` layouts), export `.sptids.jsonc`, and scan for unknown IDs.
- Local MCP server: includes 8 read-only offline tools with one-click config copy.

Install in VS Code or VSCodium via Marketplace, Open VSX, or the `.vsix` inside this zip. Do not extract into `BepInEx/plugins/` or `SPT_Runtime/user/mods/`.
```
