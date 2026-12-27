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
