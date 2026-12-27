import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isRecord, parseJsoncText } from '../src/core/json.js';
import {
  parseSptIdsText,
  resolveTargetSptIdsFile,
  upsertSptIdsEntry,
} from '../src/core/sptidsLoader.js';
import {
  addIgnoredIdToWatchProfile,
  addWatchedTargetToWatchProfile,
  loadWorkspaceWatchProfiles,
  parseWatchProfileText,
  resolveTargetWatchProfileFile,
  WATCH_PROFILE_V2_SCHEMA_URI,
} from '../src/core/watchProfile.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Comment-safe mod.watch.jsonc & .sptids.jsonc edits', () => {
  it('preserves comments and watch-profile.v2.schema.json structure when adding ignoredIds', () => {
    const initial = [
      '{',
      '  // Header comment that MUST be preserved',
      `  "$schema": "${WATCH_PROFILE_V2_SCHEMA_URI}",`,
      '  "schemaVersion": 2,',
      '  "scanDirs": ["."],',
      '  // Keep this comment above ignoredIds',
      '  "ignoredIds": [',
      '    // Existing entry comment',
      '    "aaaaaaaaaaaaaaaaaaaaaaaa"',
      '  ],',
      '  "watchedIds": []',
      '}',
      '',
    ].join('\n');

    const res1 = addIgnoredIdToWatchProfile(initial, 'BBBBBBBBBBBBBBBBBBBBBBBB');
    expect(res1.alreadyPresent).toBe(false);
    expect(res1.updatedText).toContain('// Header comment that MUST be preserved');
    expect(res1.updatedText).toContain('// Keep this comment above ignoredIds');
    expect(res1.updatedText).toContain('// Existing entry comment');

    const parsed = parseWatchProfileText(res1.updatedText);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.ignoredIds.has('aaaaaaaaaaaaaaaaaaaaaaaa')).toBe(true);
    expect(parsed.ignoredIds.has('bbbbbbbbbbbbbbbbbbbbbbbb')).toBe(true);

    // Verify all root keys conform to watch-profile.v2.schema.json additionalProperties: false
    const allowedKeys = new Set([
      '$schema',
      'schemaVersion',
      'scanDirs',
      'excludeDirs',
      'watchedParents',
      'watchedIds',
      'ignoredIds',
      'watchedProps',
      'watchedConfigs',
    ]);
    const rawObj = parseJsoncText(res1.updatedText, 'mod.watch.jsonc');
    expect(isRecord(rawObj)).toBe(true);
    if (isRecord(rawObj)) {
      for (const k of Object.keys(rawObj)) {
        expect(allowedKeys.has(k)).toBe(true);
      }
    }

    // Re-adding same ID is a no-op
    const res2 = addIgnoredIdToWatchProfile(res1.updatedText, 'bbbbbbbbbbbbbbbbbbbbbbbb');
    expect(res2.alreadyPresent).toBe(true);
    expect(res2.updatedText).toBe(res1.updatedText);
  });

  it('creates valid watch-profile v2 when mod.watch.jsonc does not yet exist', () => {
    const { updatedText, alreadyPresent } = addIgnoredIdToWatchProfile(
      null,
      '1234567890abcdef12345678'
    );
    expect(alreadyPresent).toBe(false);
    const parsed = parseWatchProfileText(updatedText);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.scanDirs).toEqual(['.']);
    expect(parsed.ignoredIds.has('1234567890abcdef12345678')).toBe(true);
  });

  it('preserves comments in .sptids.jsonc and supports both string and object entries', () => {
    const existing = [
      '{',
      '  // Custom IDs for my mod',
      '  "schemaVersion": 1,',
      '  "111111111111111111111111": {',
      '    "name": "Tactical Mug",',
      '    "shortName": "Mug",',
      '    "kind": "item",',
      '    "description": "Keeps coffee hot in raid."',
      '  }',
      '}',
      '',
    ].join('\n');

    const updated = upsertSptIdsEntry(existing, '222222222222222222222222', 'Custom Keycard');
    expect(updated).toContain('// Custom IDs for my mod');

    const map = parseSptIdsText(updated);
    expect(map.get('111111111111111111111111')?.name).toBe('Tactical Mug');
    expect(map.get('111111111111111111111111')?.shortName).toBe('Mug');
    expect(map.get('111111111111111111111111')?.kind).toBe('item');
    expect(map.get('222222222222222222222222')?.name).toBe('Custom Keycard');
    expect(map.get('222222222222222222222222')?.source).toBe('sptids');

    // Fresh file creation omits remote $schema (VS Code validates via bundled jsonValidation)
    const fresh = upsertSptIdsEntry(null, '333333333333333333333333', 'Fresh Entity');
    expect(fresh).not.toContain('"$schema"');
    const freshObj = parseJsoncText(fresh, '.sptids.jsonc');
    expect(isRecord(freshObj)).toBe(true);
    if (isRecord(freshObj)) {
      expect(freshObj['$schema']).toBeUndefined();
      expect(freshObj['schemaVersion']).toBe(1);
    }
    const freshMap = parseSptIdsText(fresh);
    expect(freshMap.get('333333333333333333333333')?.name).toBe('Fresh Entity');

    // Truncated .sptids.jsonc must fail strict JSONC parsing rather than returning partial data
    expect(() =>
      parseSptIdsText('{ "333333333333333333333333": "Truncated')
    ).toThrow(/Failed to parse JSONC/);
  });

  it('routes Quick Fix target paths to the nearest nested .sptids* and mod.watch.jsonc', () => {
    const ws = makeTempDir('spt-qf-route-');
    const serverDir = join(ws, 'Server');
    const serverSrcDir = join(serverDir, 'src');
    const clientDir = join(ws, 'Client');
    const deepDir = join(ws, 'a', 'b', 'c');
    mkdirSync(serverSrcDir, { recursive: true });
    mkdirSync(clientDir, { recursive: true });
    mkdirSync(deepDir, { recursive: true });

    const serverMod = join(serverSrcDir, 'mod.ts');
    const clientMod = join(clientDir, 'Plugin.cs');
    const deepMod = join(deepDir, 'deep.ts');
    const rootSptIds = join(ws, '.sptids.jsonc');
    const serverSptIds = join(serverDir, '.sptids.jsonc');
    const deepSptIds = join(deepDir, '.sptids.jsonc');
    const rootWatch = join(ws, 'mod.watch.jsonc');
    const serverWatch = join(serverDir, 'mod.watch.jsonc');
    const deepWatch = join(deepDir, 'mod.watch.jsonc');

    // 1. No configs exist yet -> defaults to workspace root
    expect(resolveTargetSptIdsFile(ws, serverMod, [])).toBe(rootSptIds);
    expect(resolveTargetWatchProfileFile(ws, serverMod, [])).toBe(rootWatch);

    // 2. Only nested Server/ configs exist -> routes both Server/src/mod.ts and sole-loaded Client/Plugin.cs there
    writeFileSync(serverSptIds, '{"schemaVersion": 1}\n', 'utf8');
    writeFileSync(serverWatch, '{"schemaVersion": 2}\n', 'utf8');
    expect(resolveTargetSptIdsFile(ws, serverMod, [serverSptIds])).toBe(serverSptIds);
    expect(resolveTargetSptIdsFile(ws, clientMod, [serverSptIds])).toBe(serverSptIds);
    expect(resolveTargetWatchProfileFile(ws, serverMod, [serverWatch])).toBe(serverWatch);
    expect(resolveTargetWatchProfileFile(ws, clientMod, [serverWatch])).toBe(serverWatch);

    // 3. Both root and Server/ configs exist -> Server/src prefers nearest Server/, Client/ falls back to root
    writeFileSync(rootSptIds, '{"schemaVersion": 1}\n', 'utf8');
    writeFileSync(rootWatch, '{"schemaVersion": 2}\n', 'utf8');
    expect(resolveTargetSptIdsFile(ws, serverMod, [serverSptIds, rootSptIds])).toBe(serverSptIds);
    expect(resolveTargetSptIdsFile(ws, clientMod, [serverSptIds, rootSptIds])).toBe(rootSptIds);
    expect(resolveTargetWatchProfileFile(ws, serverMod, [serverWatch, rootWatch])).toBe(
      serverWatch
    );
    expect(resolveTargetWatchProfileFile(ws, clientMod, [serverWatch, rootWatch])).toBe(rootWatch);

    // 4. Depth-3 unloaded config is ignored in favor of root (maxDepth = 2 discovery parity)
    writeFileSync(deepSptIds, '{"schemaVersion": 1}\n', 'utf8');
    writeFileSync(deepWatch, '{"schemaVersion": 2}\n', 'utf8');
    expect(resolveTargetSptIdsFile(ws, deepMod, [serverSptIds, rootSptIds])).toBe(rootSptIds);
    expect(resolveTargetWatchProfileFile(ws, deepMod, [serverWatch, rootWatch])).toBe(rootWatch);
  });

  it('parses watchedParents and comment-safely adds watchedIds / watchedParents to mod.watch.jsonc', () => {
    const initial = [
      '{',
      '  // Preserve top watch comment',
      `  "$schema": "${WATCH_PROFILE_V2_SCHEMA_URI}",`,
      '  "schemaVersion": 2,',
      '  "scanDirs": ["."],',
      '  "watchedParents": [',
      '    "KeyMechanical",',
      '    "100000000000000000000001"',
      '  ],',
      '  "watchedIds": [',
      '    "100000000000000000000002"',
      '  ]',
      '}',
      '',
    ].join('\n');

    const parsed = parseWatchProfileText(initial);
    expect(parsed.watchedParents.has('KeyMechanical')).toBe(true);
    expect(parsed.watchedParents.has('100000000000000000000001')).toBe(true);
    expect(parsed.watchedIds.has('100000000000000000000002')).toBe(true);

    // Add new watchedId
    const addedId = addWatchedTargetToWatchProfile(
      initial,
      'watchedIds',
      '100000000000000000000009'
    );
    expect(addedId.alreadyPresent).toBe(false);
    expect(addedId.updatedText).toContain('// Preserve top watch comment');
    expect(parseWatchProfileText(addedId.updatedText).watchedIds.has('100000000000000000000009')).toBe(
      true
    );

    // Duplicate watchedId is a no-op (case-insensitive)
    const dupId = addWatchedTargetToWatchProfile(
      addedId.updatedText,
      'watchedIds',
      '100000000000000000000002'
    );
    expect(dupId.alreadyPresent).toBe(true);
    expect(dupId.updatedText).toBe(addedId.updatedText);

    // Add new watchedParent (24-hex node ID)
    const addedParent = addWatchedTargetToWatchProfile(
      addedId.updatedText,
      'watchedParents',
      '200000000000000000000001'
    );
    expect(addedParent.alreadyPresent).toBe(false);
    expect(addedParent.updatedText).toContain('// Preserve top watch comment');
    expect(
      parseWatchProfileText(addedParent.updatedText).watchedParents.has('200000000000000000000001')
    ).toBe(true);

    // Duplicate watchedParent (both ID and template _name) is a no-op
    expect(
      addWatchedTargetToWatchProfile(
        addedParent.updatedText,
        'watchedParents',
        '100000000000000000000001'
      ).alreadyPresent
    ).toBe(true);
    expect(
      addWatchedTargetToWatchProfile(addedParent.updatedText, 'watchedParents', 'keymechanical')
        .alreadyPresent
    ).toBe(true);

    // Fresh file creation for watchedParents
    const freshParent = addWatchedTargetToWatchProfile(
      null,
      'watchedParents',
      '100000000000000000000001'
    );
    expect(freshParent.alreadyPresent).toBe(false);
    const freshParsed = parseWatchProfileText(freshParent.updatedText);
    expect(freshParsed.schemaVersion).toBe(2);
    expect(freshParsed.watchedParents.has('100000000000000000000001')).toBe(true);

    // Workspace loader aggregates watchedParents across folders
    const ws = makeTempDir('spt-wp-parents-');
    writeFileSync(join(ws, 'mod.watch.jsonc'), addedParent.updatedText, 'utf8');
    const loaded = loadWorkspaceWatchProfiles([ws]);
    expect(loaded.watchedParents.has('100000000000000000000001')).toBe(true);
    expect(loaded.watchedParents.has('200000000000000000000001')).toBe(true);
    expect(loaded.watchedParents.has('KeyMechanical')).toBe(true);
  });

  it('rejects symlinked, directory, hidden-dir, and skipped-dir config targets in Quick Fix resolution', () => {
    const outer = makeTempDir('spt-wp-symlink-outer-');
    const ws = join(outer, 'workspace');
    const outsideFile = join(outer, 'outside-secret.json');
    mkdirSync(ws, { recursive: true });
    writeFileSync(outsideFile, '{"secret": true}\n', 'utf8');

    // Skipped dir & hidden dir configs must never be targeted
    const skippedDir = join(ws, 'SPT_Data');
    const hiddenDir = join(ws, '.hidden');
    mkdirSync(skippedDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });
    writeFileSync(join(skippedDir, '.sptids.jsonc'), '{"schemaVersion": 1}\n', 'utf8');
    writeFileSync(join(hiddenDir, 'mod.watch.jsonc'), '{"schemaVersion": 2}\n', 'utf8');
    expect(resolveTargetSptIdsFile(ws, join(skippedDir, 'test.json'), [])).toBe(
      join(ws, '.sptids.jsonc')
    );
    expect(resolveTargetWatchProfileFile(ws, join(hiddenDir, 'test.json'), [])).toBe(
      join(ws, 'mod.watch.jsonc')
    );

    // Directory matching a config filename must not be treated as a regular config file
    const dirCollision = join(ws, 'nested');
    mkdirSync(join(dirCollision, '.sptids'), { recursive: true });
    expect(resolveTargetSptIdsFile(ws, join(dirCollision, 'mod.ts'), [])).toBe(
      join(ws, '.sptids.jsonc')
    );

    // Symlink pointing outside workspace must be ignored
    const symlinkTarget = join(ws, '.sptids');
    let symlinkCreated = false;
    try {
      symlinkSync(outsideFile, symlinkTarget, 'file');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows environments may deny file symlinks
    }
    if (symlinkCreated) {
      expect(resolveTargetSptIdsFile(ws, join(ws, 'mod.ts'), [symlinkTarget])).toBe(
        join(ws, '.sptids.jsonc')
      );
    }
  });
});
