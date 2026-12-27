# SPT ID Lens

Offline VS Code extension providing hover tooltips, inline labels, quiet diagnostics, Quick Fixes, quick search/insert, context-gated autocomplete, and MongoId generation for 24-hex SPT IDs.

- **100% Offline, Zero Bundled Game Data:** Reads directly from your local SPT `SPT_Data` installation or an `spt-data-diff` `.json.gz` snapshot.
- **Non-Blocking Indexing:** Runs all JSON/JSONC and gzip parsing inside a Node `worker_threads` worker with disk caching.
- **Quiet Outside SPT:** Diagnostics activate only in workspaces with a positive SPT signal.

## Quick Start

1. Open an SPT mod workspace (or run **SPT ID Lens: Select Data Source**).
2. Point `sptIdLens.dataSource` to your local SPT installation folder, `SPT_Data` directory, or `spt-data-diff` `.json.gz` snapshot (or let `sptIdLens.autoDetect` discover it).
3. Hover any 24-hex ID, use **SPT ID Lens: Search & Insert ID**, or define custom IDs in `.sptids.jsonc`.

## License

MIT
