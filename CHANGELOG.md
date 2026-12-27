# Changelog

## [0.1.0] - Unreleased

### Added
- Non-blocking `worker_threads` indexer supporting live `SPT_Data` (SPT 3.x–5.0 layouts, UTF-8 BOM + JSONC, 1-locale lazy loading, all 16 catalog domains + `achievements.json`) and native `.json.gz` v2 snapshots with gzip magic validation and 256 MB inflation cap.
- Content-addressed disk cache in `globalStorageUri` keyed by source file mtimes and sizes.
- Zero-data onboarding with auto-detection, native `viewsWelcome` panel, Status Sidebar, and Status Bar indicator.
- Rich hover tooltips (with `Snapshot (English display names)` badge in snapshot mode) and debounced viewport-capped inline labels.
- Quiet-outside-SPT diagnostics with false-positive guards (GUID/SHA boundary checks, comment stripping, `*.d.ts`/vendor/lockfile/`spt-data-diff` artifact exclusion, `ModDeclaredIds` self-ID suppression, and > 2,000-char minified line skipping).
- Comment-safe Quick Fixes for `.sptids.jsonc` and `mod.watch.jsonc` (`watch-profile.v2.schema.json` compliant via `jsonc-parser`).
- Quick Search & Insert (`@item`, `@quest`, `@trader`, `@location`, `@custom` filters), context-gated quote autocomplete (top 50 ranked matches with `isIncomplete: true`), and monotonic BSON MongoId generator.

### Fixed
- Fail `parseJsoncText` on any JSONC syntax or truncation error so malformed files never produce partial cached indexes.
- Keep non-English snapshot locale warnings outside the cached English snapshot index payload so warnings are never duplicated or leaked across locale switches.
- Omit the remote `$schema` URL when creating fresh `.sptids.jsonc` files so VS Code validates offline via the bundled schema without HTTP 404 warnings.
- Match both `kind: 'custom'` and object-typed `.sptids` (`source: 'sptids'`) entries with `@custom` and `@sptids` search filters.
- Expand comment-stripping parity for C# `@$"..."`/`$@"..."`/`"""..."""` strings, JS/TS regex literals, `.cfg`/`.ini`/`.yml`/`.yaml` apostrophes, TOML multiline strings, and XML `<![CDATA[...]]>`.
- Cache comment-stripped document lines per version for viewport inline labels, gate autocomplete before collecting combined entities with cached entity reuse, and expand comment/string-stripped array lookback to 250 lines.
- Gate workspace SPT signals strictly on workspace/folder-scoped `sptIdLens.dataSource` and real SPT `.csproj` markers (never Global `dataSource` or bare `BepInEx`), and skip `SPT_Data`, `Aki_Data`, `SPT_Runtime`, `BepInEx/{core,cache,patchers}`, and `user/{logs,profiles,cache}` consistently.
- Move workspace self-ID collection into the background worker with debounced refresh on mod file saves and `sptIdLens.reloadDatabase`.
- Route Quick Fixes to the nearest nested `.sptids*` or `mod.watch.jsonc` and honor `workspaceFolderValue -> workspaceValue -> Global` scopes when updating `sptIdLens.inlineLabels.enabled`, `sptIdLens.locale`, and `sptIdLens.dataSource`.
