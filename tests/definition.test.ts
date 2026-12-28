import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDefinitionTargets } from '../src/core/definitionEngine.js';
import { collectWorkspaceSelfIdData } from '../src/core/diagnosticsEngine.js';
import {
  extractCodeSelfIdLocations,
  extractJsonSelfIdLocations,
  extractSelfIdLocationsFromFile,
} from '../src/core/selfIds.js';
import { loadWorkspaceSptIds } from '../src/core/sptidsLoader.js';
import type { CompactEntity, EntityLocation } from '../src/core/types.js';
import { handleWorkerRequest } from '../src/worker/indexer.worker.js';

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

describe('Phase 1: Declaration location tracking & Go-to-Definition engine', () => {
  it('extracts exact line/column locations from JSON/JSONC self-IDs (identity keys and template markers)', () => {
    const idA = '690000000000000000000001';
    const idB = '690000000000000000000002';
    const idIgnored = '690000000000000000000003';
    const jsonc = [
      '{',
      '  // Comment mentioning 690000000000000000000099 should be ignored',
      `  "newId": "${idA}",`,
      `  "${idB}": {`,
      '    "itemTplToClone": "5447a9cd4bdc2dbd208b4567",',
      `    "otherRef": "${idIgnored}"`,
      '  }',
      '}',
    ].join('\n');

    const locs = extractJsonSelfIdLocations(jsonc);
    expect(locs).toHaveLength(2);

    const locA = locs.find((l) => l.id === idA);
    expect(locA).toBeDefined();
    expect(locA?.line).toBe(2);
    expect(jsonc.split('\n')[locA!.line]!.slice(locA!.startCol, locA!.endCol)).toBe(idA);

    const locB = locs.find((l) => l.id === idB);
    expect(locB).toBeDefined();
    expect(locB?.line).toBe(3);
    expect(jsonc.split('\n')[locB!.line]!.slice(locB!.startCol, locB!.endCol)).toBe(idB);
  });

  it('returns empty JSON self-ID locations on malformed JSONC (strict C-03 parity)', () => {
    const broken = '{"_id": "690000000000000000000001",';
    expect(extractJsonSelfIdLocations(broken)).toEqual([]);
  });

  it('handles UTF-8 BOM on line 0 in both JSON and C# self-ID location extraction', () => {
    const idA = '690000000000000000000011';
    const jsonSingleLine = `\uFEFF{"_id": "${idA}"}`;
    const jsonLocs = extractJsonSelfIdLocations(jsonSingleLine);
    expect(jsonLocs).toHaveLength(1);
    expect(jsonLocs[0]?.line).toBe(0);
    // VS Code strips UTF-8 BOM on open, so offsets match the BOM-stripped line 0
    expect(jsonSingleLine.slice(1).slice(jsonLocs[0]!.startCol, jsonLocs[0]!.endCol)).toBe(idA);

    const csSingleLine = `\uFEFFpublic string NewId = "${idA}";`;
    const csLocs = extractCodeSelfIdLocations(csSingleLine, '.cs');
    expect(csLocs).toHaveLength(1);
    expect(csLocs[0]?.line).toBe(0);
    expect(csSingleLine.slice(1).slice(csLocs[0]!.startCol, csLocs[0]!.endCol)).toBe(idA);
  });

  it('extracts exact line/column locations from C#/TS self-IDs even after comments and oversized lines', () => {
    const idCs = '6900000000000000000000aa';
    const idTs = '6900000000000000000000bb';
    const hugeComment = `// ${'x'.repeat(2500)}`;
    const cs = [
      hugeComment,
      'public class Registrar {',
      `    public static readonly MongoId ItemId = new MongoId("5447a9cd4bdc2dbd208b4567");`,
      `    public string NewId { get; set; } = new MongoId("${idCs}");`,
      '    // NewId = "6900000000000000000000ff";',
      '}',
    ].join('\n');

    const csLocs = extractCodeSelfIdLocations(cs, '.cs');
    expect(csLocs).toHaveLength(1);
    expect(csLocs[0]?.id).toBe(idCs);
    expect(csLocs[0]?.line).toBe(3);
    expect(cs.split('\n')[3]!.slice(csLocs[0]!.startCol, csLocs[0]!.endCol)).toBe(idCs);

    const ts = `export const cfg = {\n  customId: '${idTs}',\n};\n`;
    const tsLocs = extractSelfIdLocationsFromFile('mod.ts', ts);
    expect(tsLocs).toHaveLength(1);
    expect(tsLocs[0]?.filePath).toBe('mod.ts');
    expect(tsLocs[0]?.line).toBe(1);
    expect(ts.split('\n')[1]!.slice(tsLocs[0]!.startCol, tsLocs[0]!.endCol)).toBe(idTs);
  });

  it('tracks winning file/line/column locations in loadWorkspaceSptIds across nested & root .sptids', () => {
    const root = makeTempDir('spt-id-lens-sptids-loc-');
    const sub = join(root, 'submod');
    mkdirSync(sub, { recursive: true });

    const idShared = '690000000000000000000101';
    const idNestedOnly = '690000000000000000000102';
    const nestedPath = join(sub, '.sptids.jsonc');
    const rootPath = join(root, '.sptids.jsonc');

    writeFileSync(
      nestedPath,
      `{\n  "schemaVersion": 1,\n  "${idShared}": "Nested Name",\n  "${idNestedOnly}": "Nested Only"\n}\n`,
      'utf8'
    );
    writeFileSync(
      rootPath,
      `{\n  "schemaVersion": 1,\n  // override\n  "${idShared}": "Root Override"\n}\n`,
      'utf8'
    );

    const loaded = loadWorkspaceSptIds([root]);
    expect(loaded.locations.get(idShared)).toEqual({
      filePath: rootPath,
      line: 3,
      startCol: 3,
      endCol: 27,
    });
    expect(loaded.locations.get(idNestedOnly)).toEqual({
      filePath: nestedPath,
      line: 3,
      startCol: 3,
      endCol: 27,
    });
  });

  it('tracks exact Go-to-Definition locations inside legacy nested-locale and suffix .sptids files with locale priority', () => {
    const root = makeTempDir('spt-id-lens-legacy-sptids-loc-');
    const idNested = '690000000000000000000111';
    const idSuffix = '690000000000000000000112';
    const idOuter = '690000000000000000000113';

    const localeOuterPath = join(root, '.sptids');
    const localeOuterText = [
      '{',
      '  "en": {',
      `    "${idNested}": { "Name": "English Rifle", "ShortName": "ER" },`,
      `    "${idSuffix} ShortName": "ES",`,
      `    "${idSuffix} Name": "English Suffix"`,
      '  },',
      '  "fr": {',
      `    "${idNested}": { "Name": "Fusil FR", "ShortName": "FF" }`,
      '  }',
      '}',
      '',
    ].join('\n');
    writeFileSync(localeOuterPath, localeOuterText, 'utf8');

    const loadedFr = loadWorkspaceSptIds([root], undefined, 'fr');
    expect(loadedFr.entities.get(idNested)?.name).toBe('Fusil FR');
    expect(loadedFr.entities.get(idSuffix)?.name).toBe('English Suffix');
    expect(loadedFr.entities.get(idSuffix)?.shortName).toBe('ES');
    // Preferred locale 'fr' location wins for idNested; fallback 'en' Name key (line 4, not ShortName line 3) wins for idSuffix
    expect(loadedFr.locations.get(idNested)).toEqual({
      filePath: localeOuterPath,
      line: 7,
      startCol: 5,
      endCol: 29,
    });
    expect(loadedFr.locations.get(idSuffix)).toEqual({
      filePath: localeOuterPath,
      line: 4,
      startCol: 5,
      endCol: 29,
    });

    // ID-outer per-ID locale map format (DrakiaXYZ 2.0.0 / Refringe 1.2.0)
    const root2 = makeTempDir('spt-id-lens-legacy-id-outer-');
    const idOuterPath = join(root2, '.sptids');
    writeFileSync(
      idOuterPath,
      [
        '{',
        `  "${idOuter}": {`,
        '    "en": { "Name": "Custom AR", "ShortName": "CAR", "Type": "Item", "Parent": "AssaultRifle", "ParentID": "5447b5f14bdc2d61278b4567" },',
        '    "de": { "Name": "Eigenes Gewehr", "ShortName": "EG" }',
        '  }',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );
    const loadedDe = loadWorkspaceSptIds([root2], undefined, 'de');
    expect(loadedDe.entities.get(idOuter)).toMatchObject({
      id: idOuter,
      name: 'Eigenes Gewehr',
      shortName: 'EG',
    });
    expect(loadedDe.locations.get(idOuter)).toEqual({
      filePath: idOuterPath,
      line: 1,
      startCol: 3,
      endCol: 27,
    });
    const loadedFallback = loadWorkspaceSptIds([root2], undefined, 'jp');
    expect(loadedFallback.entities.get(idOuter)).toMatchObject({
      id: idOuter,
      kind: 'item',
      name: 'Custom AR',
      shortName: 'CAR',
      parentName: 'AssaultRifle',
      parentId: '5447b5f14bdc2d61278b4567',
    });
  });

  it('collects workspace self-ID locations in diagnosticsEngine and worker RPC', async () => {
    const root = makeTempDir('spt-id-lens-worker-selfloc-');
    const srcDir = join(root, 'src');
    mkdirSync(srcDir, { recursive: true });

    const idA = '690000000000000000000201';
    const csPath = join(srcDir, 'Registrar.cs');
    writeFileSync(
      csPath,
      `public class R {\n  public string NewId = "${idA}";\n}\n`,
      'utf8'
    );

    const direct = collectWorkspaceSelfIdData(root);
    expect(direct.selfIds.has(idA)).toBe(true);
    expect(direct.locations.get(idA)).toEqual([
      { filePath: csPath, line: 1, startCol: 25, endCol: 49 },
    ]);

    const workerResp = await handleWorkerRequest({
      type: 'collectSelfIds',
      requestId: 7,
      workspaceFolders: [root],
    });
    expect(workerResp.type).toBe('selfIds');
    if (workerResp.type === 'selfIds') {
      expect(workerResp.selfIds).toContain(idA);
      expect(workerResp.selfIdLocations[idA]).toEqual([
        { filePath: csPath, line: 1, startCol: 25, endCol: 49 },
      ]);
    }
  });

  it('resolves definition targets for vanilla, shadowed .sptids, custom .sptids, and self-IDs', () => {
    const vanillaItem: CompactEntity = {
      id: '5447a9cd4bdc2dbd208b4567',
      kind: 'item',
      name: 'Colt M4A1',
      source: 'vanilla',
    };
    const sptidsLoc: EntityLocation = {
      filePath: 'C:/mod/.sptids.jsonc',
      line: 4,
      startCol: 3,
      endCol: 27,
    };
    const selfLoc: EntityLocation = {
      filePath: 'C:/mod/src/Registrar.cs',
      line: 10,
      startCol: 14,
      endCol: 38,
    };

    // 1. Pure vanilla ID -> virtual spt-id-lens:// URI only
    const tVanilla = resolveDefinitionTargets({
      id: vanillaItem.id,
      vanillaEntity: vanillaItem,
    });
    expect(tVanilla).toEqual([
      {
        kind: 'virtual',
        uriString: `spt-id-lens://entity/item/${vanillaItem.id}.jsonc`,
        entityKind: 'item',
        id: vanillaItem.id,
      },
    ]);

    // 2. Vanilla ID shadowed in .sptids -> clicking inside .sptids jumps cleanly to vanilla virtual URI
    const tShadowFromSptids = resolveDefinitionTargets({
      id: vanillaItem.id,
      vanillaEntity: vanillaItem,
      customEntityLocation: sptidsLoc,
      currentFilePath:
        process.platform === 'win32' ? 'c:\\mod\\.sptids.jsonc' : 'C:/mod/.sptids.jsonc',
      currentLine: 4,
      currentCol: 10,
    });
    expect(tShadowFromSptids).toHaveLength(1);
    expect(tShadowFromSptids[0]?.kind).toBe('virtual');

    // 3. Vanilla ID shadowed in .sptids -> clicking from another file shows both vanilla + .sptids
    const tShadowFromCode = resolveDefinitionTargets({
      id: vanillaItem.id,
      vanillaEntity: vanillaItem,
      customEntityLocation: sptidsLoc,
      currentFilePath: 'C:/mod/src/Other.cs',
      currentLine: 1,
      currentCol: 5,
    });
    expect(tShadowFromCode).toHaveLength(2);
    expect(tShadowFromCode[0]?.kind).toBe('virtual');
    expect(tShadowFromCode[1]?.kind).toBe('file');

    // 4. Custom ID declared in both .sptids and C# -> clicking from .sptids jumps to C# declaration
    const tCustomFromSptids = resolveDefinitionTargets({
      id: '690000000000000000000301',
      customEntityLocation: sptidsLoc,
      selfIdLocations: [selfLoc],
      currentFilePath: 'C:/mod/.sptids.jsonc',
      currentLine: 4,
      currentCol: 5,
    });
    expect(tCustomFromSptids).toEqual([
      { kind: 'file', location: selfLoc, source: 'selfId' },
    ]);

    // 5. Custom ID declared only in C# -> clicking anywhere jumps to C# declaration
    const tSelfOnly = resolveDefinitionTargets({
      id: '690000000000000000000301',
      selfIdLocations: [selfLoc],
      currentFilePath: 'C:/mod/config.jsonc',
      currentLine: 2,
      currentCol: 8,
    });
    expect(tSelfOnly).toEqual([
      { kind: 'file', location: selfLoc, source: 'selfId' },
    ]);

    // 6. Unknown ID -> empty targets
    expect(resolveDefinitionTargets({ id: 'ffffffffffffffffffffffff' })).toEqual([]);

    // 7. Inside spt-id-lens:// virtual doc -> filters out self-referential virtual URI
    const selfVirtualUri = `spt-id-lens://entity/item/${vanillaItem.id}.jsonc`;
    expect(
      resolveDefinitionTargets({
        id: vanillaItem.id,
        vanillaEntity: vanillaItem,
        currentUriString: selfVirtualUri,
      })
    ).toEqual([]);

    expect(
      resolveDefinitionTargets({
        id: vanillaItem.id,
        vanillaEntity: vanillaItem,
        customEntityLocation: sptidsLoc,
        currentUriString: selfVirtualUri,
      })
    ).toEqual([{ kind: 'file', location: sptidsLoc, source: 'sptids' }]);
  });
});
