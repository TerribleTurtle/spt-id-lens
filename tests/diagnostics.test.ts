import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTempDirTracker } from './helpers.js';
import { CompactIndex, formatHoverMarkdown } from '../src/core/compactIndex.js';
import {
  appendUniqueEntityLocation,
  collectWorkspaceSelfIds,
  discoverScannableWorkspaceFiles,
  evaluateFileDiagnostics,
  evaluateSptIdsShadowDiagnostics,
  hasWorkspaceScanInputsChanged,
  scanWorkspaceFoldersForDiagnostics,
  scanWorkspaceForDiagnostics,
  UNKNOWN_ID_DIAGNOSTIC_CODE,
  VANILLA_SHADOW_DIAGNOSTIC_CODE,
} from '../src/core/diagnosticsEngine.js';
import { isSkippedRelativeDir, walkWorkspaceFiles } from '../src/core/fsSecurity.js';
import { detectDataSource, resolveSptDataPaths } from '../src/core/paths.js';
import {
  hasSkippedDirectorySegment,
  isGeneratedSptDataDiffArtifact,
  scanMongoIdOccurrences,
  shouldSkipPathForDiagnostics,
  stripCommentsPreservingPositions,
} from '../src/core/scanner.js';
import { extractCodeSelfIds, extractJsonSelfIds } from '../src/core/selfIds.js';
import { loadFromSptData } from '../src/core/sptLoader.js';
import { loadWorkspaceSptIds, parseSptIdsText } from '../src/core/sptidsLoader.js';
import type { EntityLocation } from '../src/core/types.js';
import { loadWorkspaceWatchProfiles } from '../src/core/watchProfile.js';
import { detectSptWorkspaceSignal } from '../src/core/workspaceSignal.js';

const FIXTURE_SPT50 = resolve(process.cwd(), 'tests', 'fixtures', 'spt50');
const makeTempDir = createTempDirTracker();

function loadFixtureIndex(): CompactIndex {
  const source = detectDataSource(FIXTURE_SPT50);
  const resolved = resolveSptDataPaths(FIXTURE_SPT50);
  if (!resolved) {
    throw new Error('Fixture SPT50 failed to resolve');
  }
  return new CompactIndex(loadFromSptData(source, resolved, 'en'));
}

describe('Quiet-outside-SPT workspace signal', () => {
  it('stays completely quiet on non-SPT MongoDB workspace', () => {
    const dir = makeTempDir('non-spt-mongo-');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'shop-api', dependencies: { mongodb: '^6.0.0' } }),
      'utf8'
    );
    writeFileSync(
      join(dir, 'seed.json'),
      JSON.stringify({ userId: 'deadbeefdeadbeefdeadbeef' }),
      'utf8'
    );

    const signal = detectSptWorkspaceSignal({ workspaceFolders: [dir] });
    expect(signal.isSptWorkspace).toBe(false);

    const index = loadFixtureIndex();
    const diags = evaluateFileDiagnostics({
      filePath: join(dir, 'seed.json'),
      text: '{"userId": "deadbeefdeadbeefdeadbeef"}',
      isSptWorkspace: signal.isSptWorkspace,
      index,
    });
    expect(diags).toEqual([]);
  });

  it('activates on positive SPT workspace signals', () => {
    const csprojDir = makeTempDir('spt-csproj-');
    writeFileSync(
      join(csprojDir, 'MyMod.csproj'),
      '<Project><ItemGroup><PackageReference Include="SPTarkov.Server.Core" Version="5.0.0" /></ItemGroup></Project>',
      'utf8'
    );
    expect(detectSptWorkspaceSignal({ workspaceFolders: [csprojDir] }).isSptWorkspace).toBe(true);

    const pkgDir = makeTempDir('spt-pkg-');
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ devDependencies: { '@spt/types': '1.0.0' } }),
      'utf8'
    );
    expect(detectSptWorkspaceSignal({ workspaceFolders: [pkgDir] }).isSptWorkspace).toBe(true);

    const userModsDir = join(makeTempDir('spt-um-'), 'user', 'mods', 'cool-mod');
    mkdirSync(userModsDir, { recursive: true });
    expect(detectSptWorkspaceSignal({ workspaceFolders: [userModsDir] }).isSptWorkspace).toBe(true);

    expect(
      detectSptWorkspaceSignal({
        workspaceFolders: [],
        configuredDataSource: FIXTURE_SPT50,
      }).isSptWorkspace
    ).toBe(true);
  });

  it('rejects bare BepInEx .csproj files and accepts real SPT .csproj markers', () => {
    const bareBepInExDir = makeTempDir('non-spt-bepinex-');
    writeFileSync(
      join(bareBepInExDir, 'ValheimMod.csproj'),
      '<Project><ItemGroup><PackageReference Include="BepInEx.Core" Version="5.4.21" /><Reference Include="BepInEx" /></ItemGroup></Project>',
      'utf8'
    );
    const bareSignal = detectSptWorkspaceSignal({ workspaceFolders: [bareBepInExDir] });
    expect(bareSignal.isSptWorkspace).toBe(false);
    expect(bareSignal.reasons).toEqual([]);

    const sptMarkers = [
      '<PackageReference Include="SPTarkov.Server.Core" Version="4.0.0" />',
      '<PackageReference Include="SPTushonka.Server.Core" Version="5.0.0" />',
      '<Reference Include="spt-common" />',
      '<Reference Include="spt-reflection" />',
      '<Reference Include="spt-singleplayer" />',
      '<Reference Include="spt-custom" />',
      '<Reference Include="spt-core" />',
      '<Reference Include="spt-debugging" />',
      '<Reference Include="aki-common" />',
      '<Reference Include="aki-reflection" />',
      '<Reference Include="aki-singleplayer" />',
      '<Reference Include="aki-custom" />',
      '<PropertyGroup><SPTModType>Server</SPTModType></PropertyGroup>',
      '<PropertyGroup><SPTPath>C:\\SPT</SPTPath></PropertyGroup>',
    ];

    for (const [idx, marker] of sptMarkers.entries()) {
      const dir = makeTempDir(`spt-marker-${idx}-`);
      writeFileSync(join(dir, 'Mod.csproj'), `<Project>${marker}</Project>`, 'utf8');
      const res = detectSptWorkspaceSignal({ workspaceFolders: [dir] });
      expect(res.isSptWorkspace, `expected SPT marker to match: ${marker}`).toBe(true);
    }
  });

  it('skips SPT runtime, BepInEx runtime, and user log/profile/cache directories consistently', () => {
    const gameRoot = makeTempDir('spt-game-root-');
    const skippedFiles = [
      join(gameRoot, 'SPT_Data', 'database', 'templates', 'items.json'),
      join(gameRoot, 'Aki_Data', 'Server', 'database', 'items.json'),
      join(gameRoot, 'SPT_Runtime', 'SPT_Data', 'database', 'items.json'),
      join(gameRoot, 'EscapeFromTarkov_Data', 'StreamingAssets', 'config.json'),
      join(gameRoot, 'BepInEx', 'core', 'config.json'),
      join(gameRoot, 'BepInEx', 'cache', 'cached.json'),
      join(gameRoot, 'BepInEx', 'patchers', 'patch.json'),
      join(gameRoot, 'user', 'logs', 'server.json'),
      join(gameRoot, 'user', 'profiles', 'profile1.json'),
      join(gameRoot, 'user', 'cache', 'bundles.json'),
    ];
    for (const [idx, filePath] of skippedFiles.entries()) {
      mkdirSync(join(filePath, '..'), { recursive: true });
      const hex = String(idx + 1).padStart(2, '0');
      writeFileSync(
        filePath,
        JSON.stringify({ _id: `eeeeeeeeeeee0000000000${hex}` }),
        'utf8'
      );
      expect(
        shouldSkipPathForDiagnostics(filePath, gameRoot),
        `expected shouldSkipPathForDiagnostics to skip ${filePath}`
      ).toBe(true);
    }

    // Place stray .sptids / mod.watch.jsonc / .csproj inside skipped runtime dirs
    writeFileSync(
      join(gameRoot, 'SPT_Data', '.sptids.jsonc'),
      JSON.stringify({ eeeeeeeeeeee0000000000aa: 'Should Be Skipped' }),
      'utf8'
    );
    writeFileSync(
      join(gameRoot, 'user', 'profiles', 'mod.watch.jsonc'),
      JSON.stringify({ schemaVersion: 2, ignoredIds: ['eeeeeeeeeeee0000000000bb'] }),
      'utf8'
    );
    writeFileSync(
      join(gameRoot, 'BepInEx', 'core', 'Fake.csproj'),
      '<Project><Reference Include="SPTarkov.Server.Core" /></Project>',
      'utf8'
    );

    // Real mod files under user/mods and mod-owned core/cache dirs MUST NOT be skipped
    const realModFile = join(gameRoot, 'user', 'mods', 'my-mod', 'core', 'cache', 'item.json');
    mkdirSync(join(realModFile, '..'), { recursive: true });
    writeFileSync(
      realModFile,
      JSON.stringify({ _id: 'eeeeeeeeeeee0000000000ff' }),
      'utf8'
    );
    expect(shouldSkipPathForDiagnostics(realModFile, gameRoot)).toBe(false);

    // Also verify workspaceRoot = gameRoot/BepInEx skips core/ via parent root basename
    expect(
      shouldSkipPathForDiagnostics(
        join(gameRoot, 'BepInEx', 'core', 'config.json'),
        join(gameRoot, 'BepInEx')
      )
    ).toBe(true);

    const discovered = discoverScannableWorkspaceFiles(gameRoot);
    expect(discovered).toEqual([realModFile]);

    const selfIds = collectWorkspaceSelfIds(gameRoot);
    expect(selfIds.has('eeeeeeeeeeee0000000000ff')).toBe(true);
    expect(selfIds.size).toBe(1);

    expect(loadWorkspaceSptIds([gameRoot]).filesLoaded).toEqual([]);
    expect(loadWorkspaceWatchProfiles([gameRoot]).filesLoaded).toEqual([]);
    expect(detectSptWorkspaceSignal({ workspaceFolders: [gameRoot] }).isSptWorkspace).toBe(false);
  });

  it('recognizes SPT-verified BepInEx config/plugin folders while rejecting bare BepInEx and user/profiles', () => {
    // 1. SPT install with BepInEx/plugins/spt, BepInEx/config, SPT_Data, and user/profiles
    const sptRoot = makeTempDir('spt-bepinex-');
    const sptPluginsDir = join(sptRoot, 'BepInEx', 'plugins', 'spt');
    const sptConfigDir = join(sptRoot, 'BepInEx', 'config');
    const sptProfilesDir = join(sptRoot, 'user', 'profiles');
    mkdirSync(sptPluginsDir, { recursive: true });
    mkdirSync(sptConfigDir, { recursive: true });
    mkdirSync(join(sptRoot, 'SPT_Data', 'database'), { recursive: true });
    mkdirSync(sptProfilesDir, { recursive: true });

    expect(detectSptWorkspaceSignal({ workspaceFolders: [sptPluginsDir] }).isSptWorkspace).toBe(true);
    expect(
      detectSptWorkspaceSignal({ workspaceFolders: [join(sptRoot, 'BepInEx', 'plugins')] }).isSptWorkspace
    ).toBe(true);
    expect(detectSptWorkspaceSignal({ workspaceFolders: [sptConfigDir] }).isSptWorkspace).toBe(true);
    expect(
      detectSptWorkspaceSignal({ workspaceFolders: [join(sptRoot, 'BepInEx')] }).isSptWorkspace
    ).toBe(true);

    // user/profiles MUST NEVER trigger SPT diagnostic signals even inside a full SPT install
    expect(detectSptWorkspaceSignal({ workspaceFolders: [sptProfilesDir] }).isSptWorkspace).toBe(false);

    // 2. SPT 5.0 SPTushonka plugins folder + SPT_Runtime/SPT_Data sibling check
    const spt5Root = makeTempDir('spt5-bepinex-');
    const sptushonkaDir = join(spt5Root, 'BepInEx', 'plugins', 'sptushonka');
    const spt5ConfigDir = join(spt5Root, 'BepInEx', 'config');
    mkdirSync(sptushonkaDir, { recursive: true });
    mkdirSync(spt5ConfigDir, { recursive: true });
    expect(detectSptWorkspaceSignal({ workspaceFolders: [sptushonkaDir] }).isSptWorkspace).toBe(true);
    expect(detectSptWorkspaceSignal({ workspaceFolders: [spt5ConfigDir] }).isSptWorkspace).toBe(true);

    // 3. SPT BepInEx/config verified via sibling SPT_Runtime/SPT_Data without plugins/spt
    const runtimeOnlyRoot = makeTempDir('spt-runtime-cfg-');
    const runtimeCfgDir = join(runtimeOnlyRoot, 'BepInEx', 'config', 'nested');
    mkdirSync(runtimeCfgDir, { recursive: true });
    mkdirSync(join(runtimeOnlyRoot, 'SPT_Runtime', 'SPT_Data', 'database'), { recursive: true });
    expect(detectSptWorkspaceSignal({ workspaceFolders: [runtimeCfgDir] }).isSptWorkspace).toBe(true);

    // 4. Non-SPT Unity BepInEx game (Valheim / RoR2 / Lethal Company) MUST stay completely quiet
    const unityRoot = makeTempDir('non-spt-unity-bepinex-');
    const unityConfigDir = join(unityRoot, 'BepInEx', 'config');
    const unityPluginsDir = join(unityRoot, 'BepInEx', 'plugins');
    mkdirSync(unityConfigDir, { recursive: true });
    mkdirSync(unityPluginsDir, { recursive: true });
    writeFileSync(join(unityPluginsDir, 'ValheimPlus.dll'), '', 'utf8');
    writeFileSync(join(unityConfigDir, 'valheim_plus.cfg'), '[General]\nenabled = true\n', 'utf8');

    expect(detectSptWorkspaceSignal({ workspaceFolders: [unityRoot] }).isSptWorkspace).toBe(false);
    expect(
      detectSptWorkspaceSignal({ workspaceFolders: [join(unityRoot, 'BepInEx')] }).isSptWorkspace
    ).toBe(false);
    expect(detectSptWorkspaceSignal({ workspaceFolders: [unityConfigDir] }).isSptWorkspace).toBe(false);
    expect(detectSptWorkspaceSignal({ workspaceFolders: [unityPluginsDir] }).isSptWorkspace).toBe(false);

    // 5. Log/plain-text files never produce diagnostics even in an SPT workspace
    const index = loadFixtureIndex();
    for (const ext of ['.log', '.txt', '.md']) {
      const diags = evaluateFileDiagnostics({
        filePath: join(sptConfigDir, `server${ext}`),
        workspaceRoot: sptConfigDir,
        text: 'Unknown ID deadbeefdeadbeefdeadbeef in log output',
        isSptWorkspace: true,
        index,
      });
      expect(diags, `expected 0 diagnostics for ${ext}`).toEqual([]);
    }
  });
});

describe('False-positive guards, self-IDs, and precedence', () => {
  it('ignores 32-hex GUIDs, comments, *.d.ts, vendor/build dirs, lockfiles, and spt-data-diff artifacts', () => {
    const index = loadFixtureIndex();

    expect(shouldSkipPathForDiagnostics('C:/mod/types/api.d.ts')).toBe(true);
    expect(shouldSkipPathForDiagnostics('C:/mod/node_modules/pkg/index.js')).toBe(true);
    expect(shouldSkipPathForDiagnostics('C:/mod/bin/Debug/mod.json')).toBe(true);
    expect(shouldSkipPathForDiagnostics('C:/mod/obj/project.assets.json')).toBe(true);
    expect(shouldSkipPathForDiagnostics('C:/mod/package-lock.json')).toBe(true);
    expect(shouldSkipPathForDiagnostics('C:/mod/packages.lock.json')).toBe(true);

    // spt-data-diff artifacts
    const sarif = JSON.stringify({
      version: '2.1.0',
      runs: [{ tool: { driver: { name: 'spt-data-diff' } }, results: [] }],
    });
    expect(isGeneratedSptDataDiffArtifact('C:/mod/report.sarif', sarif)).toBe(true);

    const diffReport = JSON.stringify({
      schemaVersion: 2,
      parentFilters: [],
      unresolvedParentFilters: [],
      items: {},
    });
    expect(isGeneratedSptDataDiffArtifact('C:/mod/diff.json', diffReport)).toBe(true);

    const watchJson = JSON.stringify({
      schemaVersion: 2,
      watchedIds: ['deadbeefdeadbeefdeadbeef'],
    });
    expect(isGeneratedSptDataDiffArtifact('C:/mod/custom.watch.json', watchJson)).toBe(true);

    const snapJson = JSON.stringify({
      schemaVersion: 2,
      locales: {},
      items: {},
      economy: {},
    });
    expect(isGeneratedSptDataDiffArtifact('C:/mod/snap.json', snapJson)).toBe(true);

    // GUIDs, SHA hashes, comments, and all vanilla domains produce 0 diagnostics
    const code = [
      '// deadbeefdeadbeefdeadbeef in line comment',
      '/* cafebabecafebabecafebabe in block comment */',
      'const guid = "deadbeefdeadbeefdeadbeef12345678";',
      'const sha1 = "deadbeefdeadbeefdeadbeef1234567890abcdef";',
      'const slot = "100000000000000000000003";',
      'const proto = "100000000000000000000004";',
      'const cond = "400000000000000000000005";',
      'const ach = "420000000000000000000001";',
      'const urlWithId = "http://localhost/100000000000000000000002";',
    ].join('\n');

    const diags = evaluateFileDiagnostics({
      filePath: 'C:/mod/src/mod.ts',
      text: code,
      isSptWorkspace: true,
      index,
    });
    expect(diags).toEqual([]);
  });

  it('suppresses ModDeclaredIds in JSON and C#/TS code unless explicitly watched', () => {
    const index = loadFixtureIndex();

    const jsonText = JSON.stringify({
      aaaaaaaaaaaa000000000001: {
        itemTplToClone: '100000000000000000000002',
        newId: 'aaaaaaaaaaaa000000000002',
      },
      extra: {
        _id: 'aaaaaaaaaaaa000000000003',
        ref: 'aaaaaaaaaaaa000000000002',
        broken: 'ffffffffffff000000000099',
      },
    });
    const jsonSelf = extractJsonSelfIds(jsonText);
    expect(jsonSelf.has('aaaaaaaaaaaa000000000001')).toBe(true);
    expect(jsonSelf.has('aaaaaaaaaaaa000000000002')).toBe(true);
    expect(jsonSelf.has('aaaaaaaaaaaa000000000003')).toBe(true);
    expect(jsonSelf.has('ffffffffffff000000000099')).toBe(false);

    const csText = [
      'public class CustomItem {',
      '  public string NewId { get; set; } = "bbbbbbbbbbbb000000000001";',
      '  public MongoId CustomId = new MongoId("bbbbbbbbbbbb000000000002");',
      '  private readonly MongoId _id = new("bbbbbbbbbbbb000000000003");',
      '  public void Check(string newId) {',
      '    if (newId == "ffffffffffff000000000088") return;',
      '    Create(newId: "bbbbbbbbbbbb000000000004");',
      '  }',
      '}',
    ].join('\n');
    const codeSelf = extractCodeSelfIds(csText, '.cs');
    expect(codeSelf.has('bbbbbbbbbbbb000000000001')).toBe(true);
    expect(codeSelf.has('bbbbbbbbbbbb000000000002')).toBe(true);
    expect(codeSelf.has('bbbbbbbbbbbb000000000003')).toBe(true);
    expect(codeSelf.has('bbbbbbbbbbbb000000000004')).toBe(true);
    expect(codeSelf.has('ffffffffffff000000000088')).toBe(false);

    const diags = evaluateFileDiagnostics({
      filePath: 'C:/mod/CustomItem.cs',
      text: csText,
      isSptWorkspace: true,
      index,
    });
    expect(diags).toHaveLength(1);
    expect(diags[0]?.id).toBe('ffffffffffff000000000088');
    expect(diags[0]?.code).toBe(UNKNOWN_ID_DIAGNOSTIC_CODE);

    // Explicit watchedIds overrides self-ID suppression
    const watchedDiags = evaluateFileDiagnostics({
      filePath: 'C:/mod/CustomItem.cs',
      text: csText,
      isSptWorkspace: true,
      index,
      watchedIds: new Set(['bbbbbbbbbbbb000000000001']),
    });
    expect(watchedDiags.map((d) => d.id)).toContain('bbbbbbbbbbbb000000000001');
  });

  it('strips comments accurately across C# raw/verbatim-interpolated strings, JS/TS regexes, CFG/YAML apostrophes, TOML multiline strings, and XML CDATA', () => {
    // 1. C# @$"...", $@"...", and """...""" raw strings
    const csCode = [
      'var a = @$"http://host/100000000000000000000002"; // ffffffffffff000000000001',
      'var b = $@"/* 100000000000000000000003 */"; /* ffffffffffff000000000002 */',
      'var c = """',
      '  // 100000000000000000000004',
      '"""; // ffffffffffff000000000003',
      'public MongoId NewId = @$"bbbbbbbbbbbb000000000005";',
      'public MongoId CustomId = $@"bbbbbbbbbbbb000000000006";',
      'public string _id = """bbbbbbbbbbbb000000000007""";',
    ].join('\n');
    const csIds = scanMongoIdOccurrences(csCode, '.cs').map((o) => o.id);
    expect(csIds).toContain('100000000000000000000002');
    expect(csIds).toContain('100000000000000000000003');
    expect(csIds).toContain('100000000000000000000004');
    expect(csIds).not.toContain('ffffffffffff000000000001');
    expect(csIds).not.toContain('ffffffffffff000000000002');
    expect(csIds).not.toContain('ffffffffffff000000000003');
    const csSelf = extractCodeSelfIds(csCode, '.cs');
    expect(csSelf.has('bbbbbbbbbbbb000000000005')).toBe(true);
    expect(csSelf.has('bbbbbbbbbbbb000000000006')).toBe(true);
    expect(csSelf.has('bbbbbbbbbbbb000000000007')).toBe(true);

    // 2. JS/TS regex literals vs division
    const tsCode = [
      'const re1 = /\\//g; const a = "100000000000000000000002";',
      'const re2 = /`/g; const b = "100000000000000000000003";',
      'const re3 = /["\'`/*]/g; // ffffffffffff000000000004',
      'const ratio = total / count / 2; // ffffffffffff000000000005',
      'const emoji = "🔫"; // ffffffffffff000000000006',
    ].join('\n');
    const tsStripped = stripCommentsPreservingPositions(tsCode, '.ts');
    expect(tsStripped.length).toBe(tsCode.length);
    const tsIds = scanMongoIdOccurrences(tsCode, '.ts').map((o) => o.id);
    expect(tsIds).toEqual(['100000000000000000000002', '100000000000000000000003']);

    // 3. Non-string apostrophes in .cfg / .ini / .yml / .yaml
    for (const ext of ['.cfg', '.ini', '.yml', '.yaml']) {
      const text = [
        "Player's Key # ffffffffffff000000000007",
        'label = "Keep # 100000000000000000000002" # ffffffffffff000000000008',
        'emoji = "🔫" # ffffffffffff000000000009',
      ].join('\n');
      const stripped = stripCommentsPreservingPositions(text, ext);
      expect(stripped.length).toBe(text.length);
      const ids = scanMongoIdOccurrences(text, ext).map((o) => o.id);
      expect(ids, `failed apostrophe handling for ${ext}`).toEqual(['100000000000000000000002']);
    }

    // 4. TOML multiline basic and literal strings
    const tomlText = [
      'multi_basic = """',
      '  # 100000000000000000000002',
      '""" # ffffffffffff00000000000a',
      "multi_lit = '''",
      '  # 100000000000000000000003',
      "''' # ffffffffffff00000000000b",
    ].join('\n');
    expect(stripCommentsPreservingPositions(tomlText, '.toml').length).toBe(tomlText.length);
    expect(scanMongoIdOccurrences(tomlText, '.toml').map((o) => o.id)).toEqual([
      '100000000000000000000002',
      '100000000000000000000003',
    ]);

    // 5. XML CDATA preservation + comment stripping + UTF-16 length invariance
    const xmlText =
      '<root>🔫<![CDATA[ <!-- 100000000000000000000002 --> ]]><!-- ffffffffffff00000000000c --></root>';
    const xmlStripped = stripCommentsPreservingPositions(xmlText, '.xml');
    expect(xmlStripped.length).toBe(xmlText.length);
    expect(scanMongoIdOccurrences(xmlText, '.xml').map((o) => o.id)).toEqual([
      '100000000000000000000002',
    ]);
  });

  it('enforces vanilla -> .sptids -> ignoredIds precedence and skips 5 MB minified line cleanly', () => {
    const index = loadFixtureIndex();
    const customEntities = parseSptIdsText(
      JSON.stringify({
        cccccccccccc000000000001: 'My Custom Sight',
      })
    );
    const ignoredIds = new Set(['cccccccccccc000000000002']);

    const code = [
      'const a = "cccccccccccc000000000001";', // suppressed by .sptids
      'const b = "cccccccccccc000000000002";', // suppressed by ignoredIds
      'const c = "cccccccccccc000000000003";', // unknown -> warning
    ].join('\n');

    const diags = evaluateFileDiagnostics({
      filePath: 'C:/mod/index.ts',
      text: code,
      isSptWorkspace: true,
      index,
      customEntities,
      ignoredIds,
    });
    expect(diags).toHaveLength(1);
    expect(diags[0]?.id).toBe('cccccccccccc000000000003');

    // 5 MB single-line minified JS skips cleanly and quickly
    const minified5Mb = `var x="${'deadbeefdeadbeefdeadbeef '.repeat(210_000)}";`;
    expect(minified5Mb.length).toBeGreaterThan(5_000_000);
    const t0 = performance.now();
    const minDiags = evaluateFileDiagnostics({
      filePath: 'C:/mod/bundle.js',
      text: minified5Mb,
      isSptWorkspace: true,
      index,
    });
    const elapsed = performance.now() - t0;
    expect(minDiags).toEqual([]);
    expect(elapsed).toBeLessThan(250);
  });

  it('scans workspaces under .worktrees/build ancestors and loads nested Server/.sptids and mod.watch.jsonc', () => {
    const index = loadFixtureIndex();
    const base = makeTempDir('spt-nested-');
    const wsRoot = join(base, '.worktrees', 'build', 'my-mod');
    const serverDir = join(wsRoot, 'Server');
    mkdirSync(serverDir, { recursive: true });

    writeFileSync(
      join(serverDir, '.sptids.jsonc'),
      JSON.stringify({ schemaVersion: 1, dddddddddddd000000000001: 'Nested Custom' }),
      'utf8'
    );
    writeFileSync(
      join(serverDir, 'mod.watch.jsonc'),
      JSON.stringify({ schemaVersion: 2, ignoredIds: ['dddddddddddd000000000002'] }),
      'utf8'
    );
    writeFileSync(
      join(serverDir, 'mod.ts'),
      [
        'const a = "dddddddddddd000000000001";', // suppressed by nested .sptids
        'const b = "dddddddddddd000000000002";', // suppressed by nested mod.watch.jsonc
        'const c = "dddddddddddd000000000003";', // unknown -> MUST report warning even under .worktrees/build!
      ].join('\n'),
      'utf8'
    );

    expect(detectSptWorkspaceSignal({ workspaceFolders: [wsRoot] }).isSptWorkspace).toBe(true);
    const scan = scanWorkspaceForDiagnostics(wsRoot, index);
    // Server/mod.ts + Server/.sptids.jsonc (shadow-checked)
    expect(scan.filesScanned).toBe(2);
    expect(scan.totalDiagnostics).toBe(1);
    expect(scan.results[0]?.diagnostics[0]?.id).toBe('dddddddddddd000000000003');
  });

  it('deduplicates entity locations and enforces the 20-location cap in appendUniqueEntityLocation', () => {
    const locations: EntityLocation[] = [];
    appendUniqueEntityLocation(locations, {
      filePath: 'C:/mod/src/a.ts',
      line: 4,
      startCol: 10,
      endCol: 34,
    });
    // Exact duplicate must be ignored
    appendUniqueEntityLocation(locations, {
      filePath: 'C:/mod/src/a.ts',
      line: 4,
      startCol: 10,
      endCol: 34,
    });
    expect(locations).toHaveLength(1);

    // On Windows, case-only filePath differences at the same line/col must deduplicate
    if (process.platform === 'win32') {
      appendUniqueEntityLocation(locations, {
        filePath: 'c:/MOD/SRC/A.TS',
        line: 4,
        startCol: 10,
        endCol: 34,
      });
      expect(locations).toHaveLength(1);
    }

    // Distinct lines/cols are appended up to the default cap of 20
    for (let i = 0; i < 30; i++) {
      appendUniqueEntityLocation(locations, {
        filePath: 'C:/mod/src/b.ts',
        line: i,
        startCol: 2,
        endCol: 26,
      });
    }
    expect(locations).toHaveLength(20);
    expect(locations[19]?.line).toBe(18);

    // Explicit tighter cap is honored
    const smallCap: EntityLocation[] = [];
    for (let i = 0; i < 5; i++) {
      appendUniqueEntityLocation(
        smallCap,
        { filePath: 'C:/mod/src/c.ts', line: i, startCol: 0, endCol: 24 },
        2
      );
    }
    expect(smallCap).toHaveLength(2);
  });

  it('includes test directories only when includeTests is true', () => {
    const index = loadFixtureIndex();
    const ws = makeTempDir('spt-include-tests-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests'), { recursive: true });
    mkdirSync(join(ws, 'unitTests'), { recursive: true });

    const srcFile = join(ws, 'src', 'mod.ts');
    const testFile1 = join(ws, 'tests', 'fixture.ts');
    const testFile2 = join(ws, 'unitTests', 'spec.ts');

    writeFileSync(srcFile, 'const a = "eeeeeeeeeeee000000000001";\n', 'utf8');
    writeFileSync(testFile1, 'const b = "eeeeeeeeeeee000000000002";\n', 'utf8');
    writeFileSync(testFile2, 'const c = "eeeeeeeeeeee000000000003";\n', 'utf8');

    expect(discoverScannableWorkspaceFiles(ws)).toEqual([srcFile]);
    const defaultScan = scanWorkspaceForDiagnostics(ws, index);
    expect(defaultScan.filesScanned).toBe(1);
    expect(defaultScan.totalDiagnostics).toBe(1);
    expect(defaultScan.results[0]?.diagnostics[0]?.id).toBe('eeeeeeeeeeee000000000001');

    const withTestsFiles = discoverScannableWorkspaceFiles(ws, { includeTests: true });
    expect(withTestsFiles).toHaveLength(3);
    expect(withTestsFiles).toContain(testFile1);
    expect(withTestsFiles).toContain(testFile2);

    const withTestsScan = scanWorkspaceForDiagnostics(ws, index, { includeTests: true });
    expect(withTestsScan.filesScanned).toBe(3);
    expect(withTestsScan.totalDiagnostics).toBe(3);
    const diagIds = withTestsScan.results.flatMap((r) => r.diagnostics.map((d) => d.id)).sort();
    expect(diagIds).toEqual([
      'eeeeeeeeeeee000000000001',
      'eeeeeeeeeeee000000000002',
      'eeeeeeeeeeee000000000003',
    ]);
  });

  it('honors dirty openFileOverrides for .sptids.jsonc and mod.watch.jsonc during workspace scans', () => {
    const index = loadFixtureIndex();
    const ws = makeTempDir('spt-dirty-overrides-');
    const sptIdsPath = join(ws, '.sptids.jsonc');
    const watchPath = join(ws, 'mod.watch.jsonc');
    const modPath = join(ws, 'mod.ts');

    // On disk, neither .sptids.jsonc nor mod.watch.jsonc suppresses any of the three IDs
    writeFileSync(sptIdsPath, JSON.stringify({ schemaVersion: 1 }, null, 2), 'utf8');
    writeFileSync(watchPath, JSON.stringify({ schemaVersion: 2, ignoredIds: [] }, null, 2), 'utf8');
    writeFileSync(
      modPath,
      [
        'const customInDirtySptIds = "eeeeeeeeeeee000000000011";',
        'const ignoredInDirtyWatch = "eeeeeeeeeeee000000000012";',
        'const stillUnknown = "eeeeeeeeeeee000000000013";',
      ].join('\n'),
      'utf8'
    );

    const diskScan = scanWorkspaceForDiagnostics(ws, index);
    expect(diskScan.totalDiagnostics).toBe(3);

    const openFileOverrides = new Map<string, string>([
      [
        sptIdsPath,
        JSON.stringify(
          {
            schemaVersion: 1,
            eeeeeeeeeeee000000000011: 'Dirty Unsaved Custom',
            '100000000000000000000002': 'Dirty Vanilla Shadow',
          },
          null,
          2
        ),
      ],
      [
        watchPath,
        JSON.stringify(
          {
            schemaVersion: 2,
            ignoredIds: ['eeeeeeeeeeee000000000012'],
          },
          null,
          2
        ),
      ],
    ]);

    const dirtyScan = scanWorkspaceForDiagnostics(ws, index, { openFileOverrides });
    const byFile = new Map(dirtyScan.results.map((r) => [r.filePath, r.diagnostics]));

    // mod.ts should only report stillUnknown (IDs 11 and 12 suppressed by dirty buffers)
    expect(byFile.get(modPath)?.map((d) => d.id)).toEqual(['eeeeeeeeeeee000000000013']);
    // Dirty .sptids.jsonc buffer should emit vanillaShadow for 100000000000000000000002
    expect(byFile.get(sptIdsPath)).toHaveLength(1);
    expect(byFile.get(sptIdsPath)?.[0]?.code).toBe(VANILLA_SHADOW_DIAGNOSTIC_CODE);
    expect(byFile.get(sptIdsPath)?.[0]?.id).toBe('100000000000000000000002');
    expect(dirtyScan.totalDiagnostics).toBe(2);
  });

  it('deduplicates overlapping folders and reports exact cross-folder truncatedByFileCap boundaries', () => {
    const index = loadFixtureIndex();
    const folderA = makeTempDir('spt-multi-a-');
    const folderB = makeTempDir('spt-multi-b-');
    const nestedInA = join(folderA, 'sub');
    mkdirSync(nestedInA, { recursive: true });

    writeFileSync(join(folderA, 'a1.jsonc'), JSON.stringify({ ref: 'eeeeeeeeeeee000000000021' }));
    writeFileSync(join(nestedInA, 'a2.jsonc'), JSON.stringify({ ref: 'eeeeeeeeeeee000000000022' }));
    writeFileSync(join(folderB, 'b1.jsonc'), JSON.stringify({ ref: 'eeeeeeeeeeee000000000023' }));
    writeFileSync(join(folderB, 'b2.jsonc'), JSON.stringify({ ref: 'eeeeeeeeeeee000000000024' }));

    // Overlapping roots [folderA, nestedInA, folderA, folderB] deduplicate cleanly to 4 unique files
    const fullMulti = scanWorkspaceFoldersForDiagnostics([folderA, nestedInA, folderA, folderB], index);
    expect(fullMulti.filesScanned).toBe(4);
    expect(fullMulti.totalDiagnostics).toBe(4);
    expect(fullMulti.truncatedByFileCap).toBe(false);

    // Exact cap filled by folderA (2 files) while folderB has unvisited files => truncatedByFileCap: true
    const boundaryCapped = scanWorkspaceFoldersForDiagnostics([folderA, folderB], index, {
      maxFiles: 2,
    });
    expect(boundaryCapped.filesScanned).toBe(2);
    expect(boundaryCapped.truncatedByFileCap).toBe(true);

    // Cap hits mid-way through folderB (3 of 4 files) => truncatedByFileCap: true
    const midFolderCapped = scanWorkspaceFoldersForDiagnostics([folderA, folderB], index, {
      maxFiles: 3,
    });
    expect(midFolderCapped.filesScanned).toBe(3);
    expect(midFolderCapped.truncatedByFileCap).toBe(true);

    // Exact cap matching total unique files across folders => truncatedByFileCap: false
    const exactFit = scanWorkspaceFoldersForDiagnostics([folderA, folderB], index, {
      maxFiles: 4,
    });
    expect(exactFit.filesScanned).toBe(4);
    expect(exactFit.truncatedByFileCap).toBe(false);

    // Cap filled by folderA when second folder is a duplicate with NO unvisited files => truncatedByFileCap: false
    const dupOnlyAfterCap = scanWorkspaceFoldersForDiagnostics([folderA, folderA], index, {
      maxFiles: 2,
    });
    expect(dupOnlyAfterCap.filesScanned).toBe(2);
    expect(dupOnlyAfterCap.truncatedByFileCap).toBe(false);
  });

  it('emits sptIdLens.vanillaShadow warnings in .sptids* files when an entry shadows a vanilla catalog ID', () => {
    const index = loadFixtureIndex();
    const sptIdsText = [
      '{',
      '  // 100000000000000000000002 in comment must NOT trigger',
      '  "schemaVersion": 1,',
      '  "100000000000000000000002": "Accidental Vanilla Shadow",',
      '  "cccccccccccc000000000001": {',
      '    "name": "Valid Custom Item",',
      '    "description": "Cloned from 100000000000000000000002"',
      '  },',
      '  "100000000000000000000003": "Shadows Vanilla Slot"',
      '}',
      '',
    ].join('\n');

    const diags = evaluateFileDiagnostics({
      filePath: 'C:/mod/.sptids.jsonc',
      workspaceRoot: 'C:/mod',
      text: sptIdsText,
      isSptWorkspace: true,
      index,
    });
    expect(diags).toHaveLength(2);
    expect(diags[0]?.code).toBe(VANILLA_SHADOW_DIAGNOSTIC_CODE);
    expect(diags[0]?.id).toBe('100000000000000000000002');
    expect(diags[0]?.line).toBe(3);
    expect(diags[0]?.startCol).toBe(3);
    expect(diags[0]?.endCol).toBe(27);
    expect(diags[0]?.message).toContain('Test Carbines Mk1');

    expect(diags[1]?.code).toBe(VANILLA_SHADOW_DIAGNOSTIC_CODE);
    expect(diags[1]?.id).toBe('100000000000000000000003');
    expect(diags[1]?.line).toBe(8);

    // Non-SPT workspace or skipped runtime dir stays quiet
    expect(
      evaluateSptIdsShadowDiagnostics({
        filePath: 'C:/mod/.sptids.jsonc',
        workspaceRoot: 'C:/mod',
        text: sptIdsText,
        isSptWorkspace: false,
        index,
      })
    ).toEqual([]);
    expect(
      evaluateFileDiagnostics({
        filePath: 'C:/game/SPT_Data/.sptids.jsonc',
        workspaceRoot: 'C:/game',
        text: sptIdsText,
        isSptWorkspace: true,
        index,
      })
    ).toEqual([]);
  });

  it('preserves BepInEx .cfg mid-line semicolon ID lists and rejects non-declaration self-ID expressions', () => {
    const cfgText = [
      '; ffffffffffff000000000001 line-start comment must be stripped',
      '  ; ffffffffffff000000000002 indented semicolon comment must be stripped',
      'ItemIds = 100000000000000000000002;100000000000000000000003',
    ].join('\n');
    const cfgIds = scanMongoIdOccurrences(cfgText, '.cfg').map((o) => o.id);
    expect(cfgIds).toEqual(['100000000000000000000002', '100000000000000000000003']);

    // Self-ID regex must not swallow concatenation or ternary branches via whitespace backtracking
    const tsCode = [
      'const realDecl = { newId: "cccccccccccc000000000011" };',
      'const concatExpr = newId = "cccccccccccc000000000012" + suffix;',
      'const ternaryExpr = flag ? _id : "cccccccccccc000000000013";',
      `const hugeLine = "${'x'.repeat(2_500)}"; newId = "cccccccccccc000000000014";`,
    ].join('\n');
    const selfIds = extractCodeSelfIds(tsCode, '.ts');
    expect(selfIds.has('cccccccccccc000000000011')).toBe(true);
    expect(selfIds.has('cccccccccccc000000000012')).toBe(false);
    expect(selfIds.has('cccccccccccc000000000013')).toBe(false);
    expect(selfIds.has('cccccccccccc000000000014')).toBe(false);
  });

  it('rejects Object.prototype property names as .sptids kind values without crashing hover rendering', () => {
    const parsed = parseSptIdsText(
      JSON.stringify({
        schemaVersion: 1,
        cccccccccccc000000000021: { name: 'Proto Constructor', kind: 'constructor' },
        cccccccccccc000000000022: { name: 'Proto ToString', kind: 'toString' },
        cccccccccccc000000000023: { name: 'Proto HasOwn', kind: 'hasOwnProperty' },
        cccccccccccc000000000024: { name: 'Valid Item Kind', kind: 'item' },
      })
    );

    const ctorEntity = parsed.get('cccccccccccc000000000021');
    expect(ctorEntity?.kind).toBe('custom');
    expect(ctorEntity?.meta?.['Category']).toBe('constructor');
    expect(() => formatHoverMarkdown(ctorEntity!)).not.toThrow();
    expect(formatHoverMarkdown(ctorEntity!)).toContain('Custom (.sptids)');

    const toStringEntity = parsed.get('cccccccccccc000000000022');
    expect(toStringEntity?.kind).toBe('custom');
    expect(toStringEntity?.meta?.['Category']).toBe('toString');
    expect(() => formatHoverMarkdown(toStringEntity!)).not.toThrow();

    const hasOwnEntity = parsed.get('cccccccccccc000000000023');
    expect(hasOwnEntity?.kind).toBe('custom');
    expect(hasOwnEntity?.meta?.['Category']).toBe('hasOwnProperty');
    expect(() => formatHoverMarkdown(hasOwnEntity!)).not.toThrow();

    expect(parsed.get('cccccccccccc000000000024')?.kind).toBe('item');
  });

  it('emits sptIdLens.vanillaShadow warnings inside legacy nested-locale and suffix .sptids files and suppresses unknown IDs', () => {
    const index = loadFixtureIndex();
    const legacyText = [
      '{',
      '  "en": {',
      '    "100000000000000000000002": { "Name": "Shadowed Rifle" },',
      '    "100000000000000000000003 Name": "Shadowed Slot",',
      '    "cccccccccccc000000000031 Name": "Legacy Custom",',
      '    "cccccccccccc000000000031 ShortName": "LC"',
      '  },',
      '  "fr": {',
      '    "cccccccccccc000000000031 Name": "Personnalise FR"',
      '  }',
      '}',
      '',
    ].join('\n');

    const shadowDiags = evaluateFileDiagnostics({
      filePath: 'C:/mod/.sptids',
      workspaceRoot: 'C:/mod',
      text: legacyText,
      isSptWorkspace: true,
      index,
    });
    expect(shadowDiags).toHaveLength(2);
    expect(shadowDiags[0]?.code).toBe(VANILLA_SHADOW_DIAGNOSTIC_CODE);
    expect(shadowDiags[0]?.id).toBe('100000000000000000000002');
    expect(shadowDiags[0]?.line).toBe(2);
    expect(shadowDiags[0]?.startCol).toBe(5);
    expect(shadowDiags[0]?.endCol).toBe(29);
    expect(shadowDiags[1]?.code).toBe(VANILLA_SHADOW_DIAGNOSTIC_CODE);
    expect(shadowDiags[1]?.id).toBe('100000000000000000000003');
    expect(shadowDiags[1]?.line).toBe(3);
    expect(shadowDiags[1]?.startCol).toBe(5);
    expect(shadowDiags[1]?.endCol).toBe(29);

    // Locale fallback: preferred 'fr' -> 'en' -> first locale
    const parsedFr = parseSptIdsText(legacyText, '.sptids', 'fr');
    expect(parsedFr.get('cccccccccccc000000000031')?.name).toBe('Personnalise FR');
    const parsedFirstOnly = parseSptIdsText(
      JSON.stringify({
        de: { 'cccccccccccc000000000032': { Name: 'Nur Deutsch' } },
      }),
      '.sptids',
      'jp'
    );
    expect(parsedFirstOnly.get('cccccccccccc000000000032')?.name).toBe('Nur Deutsch');

    // Legacy custom ID suppresses unknown-ID diagnostics cleanly
    const codeDiags = evaluateFileDiagnostics({
      filePath: 'C:/mod/src/mod.ts',
      workspaceRoot: 'C:/mod',
      text: 'const id = "cccccccccccc000000000031";',
      isSptWorkspace: true,
      index,
      customEntities: parsedFr,
    });
    expect(codeDiags).toEqual([]);
  });

  it('discovers .sptids* files in full workspace scans for vanillaShadow without scanning them as code or self-IDs', () => {
    const index = loadFixtureIndex();
    const ws = makeTempDir('spt-full-scan-shadow-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'SPT_Data'), { recursive: true });

    const sptIdsJsonc = join(ws, '.sptids.jsonc');
    writeFileSync(
      sptIdsJsonc,
      JSON.stringify(
        {
          schemaVersion: 1,
          '100000000000000000000002': 'Accidental Vanilla Rifle Shadow',
          cccccccccccc000000000091: {
            name: 'Valid Custom Entry',
            description: 'Must not trigger unknown-ID diagnostics',
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const legacySptIds = join(ws, 'src', '.sptids');
    writeFileSync(
      legacySptIds,
      JSON.stringify({
        en: {
          '100000000000000000000003': { Name: 'Accidental Vanilla Slot Shadow' },
        },
      }),
      'utf8'
    );

    // Skipped runtime dir .sptids* must still be ignored
    writeFileSync(
      join(ws, 'SPT_Data', '.sptids.jsonc'),
      JSON.stringify({ schemaVersion: 1, '100000000000000000000002': 'Ignored Runtime Shadow' }),
      'utf8'
    );

    const modFile = join(ws, 'src', 'mod.ts');
    writeFileSync(modFile, 'export const custom = "cccccccccccc000000000091";\n', 'utf8');

    const discovered = discoverScannableWorkspaceFiles(ws);
    expect(discovered).toContain(sptIdsJsonc);
    expect(discovered).toContain(legacySptIds);
    expect(discovered).toContain(modFile);
    expect(discovered.some((f) => f.includes('SPT_Data'))).toBe(false);

    // collectWorkspaceSelfIds must never treat .sptids* files as self-ID declarations
    const selfIds = collectWorkspaceSelfIds(ws);
    expect(selfIds.size).toBe(0);

    const scan = scanWorkspaceForDiagnostics(ws, index);
    expect(scan.totalDiagnostics).toBe(2);
    const byFile = new Map(scan.results.map((r) => [r.filePath, r.diagnostics]));
    const jsoncDiags = byFile.get(sptIdsJsonc);
    expect(jsoncDiags).toHaveLength(1);
    expect(jsoncDiags?.[0]?.code).toBe(VANILLA_SHADOW_DIAGNOSTIC_CODE);
    expect(jsoncDiags?.[0]?.id).toBe('100000000000000000000002');
    expect(jsoncDiags?.[0]?.message).toContain('Test Carbines Mk1');

    const legacyDiags = byFile.get(legacySptIds);
    expect(legacyDiags).toHaveLength(1);
    expect(legacyDiags?.[0]?.code).toBe(VANILLA_SHADOW_DIAGNOSTIC_CODE);
    expect(legacyDiags?.[0]?.id).toBe('100000000000000000000003');
    expect(byFile.has(modFile)).toBe(false);
  });

  it('distinguishes non-selfId scan input changes from routine self-ID save refreshes', () => {
    const indexA = loadFixtureIndex();
    const indexB = loadFixtureIndex();
    const base = {
      index: indexA,
      customEntities: new Map(),
      ignoredIds: new Set<string>(),
      watchedIds: new Set<string>(),
      watchedParents: new Set<string>(),
      locale: 'en',
      enabledFoldersKey: 'c:/mod',
    };

    // Identical references (routine file save -> refreshSelfIds only) => no full workspace rescan
    expect(hasWorkspaceScanInputsChanged(base, { ...base })).toBe(false);
    // Missing baseline => requires rescan
    expect(hasWorkspaceScanInputsChanged(null, base)).toBe(true);
    // Any actual index/config/external-mod/watch-profile change => requires rescan
    expect(hasWorkspaceScanInputsChanged(base, { ...base, index: indexB })).toBe(true);
    expect(hasWorkspaceScanInputsChanged(base, { ...base, customEntities: new Map() })).toBe(true);
    expect(hasWorkspaceScanInputsChanged(base, { ...base, ignoredIds: new Set() })).toBe(true);
    expect(hasWorkspaceScanInputsChanged(base, { ...base, watchedIds: new Set() })).toBe(true);
    expect(hasWorkspaceScanInputsChanged(base, { ...base, watchedParents: new Set() })).toBe(true);
    expect(hasWorkspaceScanInputsChanged(base, { ...base, locale: 'fr' })).toBe(true);
    expect(hasWorkspaceScanInputsChanged(base, { ...base, enabledFoldersKey: 'c:/mod|c:/mod2' })).toBe(
      true
    );
  });

  it('accepts a ReadonlySet<string> for customEntities in evaluateFileDiagnostics', () => {
    const index = loadFixtureIndex();
    const knownCustomId = '696100000000000000000001';
    const unknownId = '696100000000000000000002';
    const diags = evaluateFileDiagnostics({
      filePath: 'c:/mod/items.jsonc',
      text: `{"a": "${knownCustomId}", "b": "${unknownId}"}`,
      isSptWorkspace: true,
      index,
      customEntities: new Set<string>([knownCustomId]),
    });

    expect(diags).toHaveLength(1);
    expect(diags[0]?.code).toBe(UNKNOWN_ID_DIAGNOSTIC_CODE);
    expect(diags[0]?.id).toBe(unknownId);
  });

  it('guards nested runtime dir lookup against Object.prototype property names', () => {
    for (const protoKey of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(() => isSkippedRelativeDir('core', protoKey)).not.toThrow();
      expect(isSkippedRelativeDir('core', protoKey)).toBe(false);
      expect(isSkippedRelativeDir('logs', protoKey)).toBe(false);
      expect(hasSkippedDirectorySegment(`C:/ws/${protoKey}/core/mod.ts`, 'C:/ws')).toBe(false);
    }
    expect(isSkippedRelativeDir('core', 'BepInEx')).toBe(true);
    expect(isSkippedRelativeDir('logs', 'user')).toBe(true);
  });

  it('gates UNC/device paths unconditionally in detectSptWorkspaceSignal and walkWorkspaceFiles and defaults enforceContainment to true', () => {
    const uncFolders = [
      '\\\\evil-server.invalid\\share\\user\\mods\\foo',
      '//evil-server.invalid/share/BepInEx/plugins/spt',
      '\\\\?\\UNC\\evil-server.invalid\\share\\user\\mods\\foo',
      '\\??\\UNC\\evil-server.invalid\\share\\user\\mods\\foo',
      '\\\\.\\pipe\\spt',
    ];

    expect(detectSptWorkspaceSignal({ workspaceFolders: uncFolders })).toEqual({
      isSptWorkspace: false,
      reasons: [],
    });
    expect(
      detectSptWorkspaceSignal({
        workspaceFolders: [],
        configuredDataSource: '\\\\evil-server.invalid\\share\\SPT_Data',
      })
    ).toEqual({
      isSptWorkspace: false,
      reasons: [],
    });

    for (const badRoot of uncFolders) {
      expect(
        walkWorkspaceFiles(badRoot, {
          enforceContainment: false,
          matchFile: () => true,
        })
      ).toEqual([]);
      expect(loadWorkspaceSptIds([badRoot]).filesLoaded).toEqual([]);
      expect(loadWorkspaceWatchProfiles([badRoot]).filesLoaded).toEqual([]);
      expect(discoverScannableWorkspaceFiles(badRoot)).toEqual([]);
    }

    // Default enforceContainment: true blocks directory junction/symlink escape outside rootDir
    const outer = makeTempDir('spt-walk-contain-');
    const ws = join(outer, 'workspace');
    const outsideDir = join(outer, 'outside');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const insideFile = join(ws, 'mod.jsonc');
    const outsideFile = join(outsideDir, 'secret.jsonc');
    writeFileSync(insideFile, '{"ok": true}\n', 'utf8');
    writeFileSync(outsideFile, '{"secret": true}\n', 'utf8');

    const linkDir = join(ws, 'escaped');
    let linked = false;
    try {
      symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch {
      // Skip symlink creation if OS denies it
    }
    if (linked) {
      const walked = walkWorkspaceFiles(ws, { matchFile: () => true }).map((e) => e.filePath);
      expect(walked).toEqual([insideFile]);
    }
  });
});
