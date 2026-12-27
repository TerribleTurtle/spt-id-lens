import { describe, expect, it } from 'vitest';
import { isRecord, parseJsoncText } from '../src/core/json.js';
import { parseSptIdsText, upsertSptIdsEntry } from '../src/core/sptidsLoader.js';
import {
  addIgnoredIdToWatchProfile,
  parseWatchProfileText,
  WATCH_PROFILE_V2_SCHEMA_URI,
} from '../src/core/watchProfile.js';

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
});
