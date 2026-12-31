import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type MockStats = {
  isSymbolicLink: () => boolean;
  isDirectory: () => boolean;
  isFile: () => boolean;
  size: number;
};

interface MockDirent {
  name: string;
  isSymbolicLink: () => boolean;
  isDirectory: () => boolean;
  isFile: () => boolean;
}

interface MockFsState {
  symlinkTargets: Map<string, string>;
  unreadableSymlinks: Set<string>;
  realpathOverrides: Map<string, string>;
  existingDirs: Set<string>;
  existingFiles: Set<string>;
  fileSizes: Map<string, number>;
  fileContents: Map<string, string>;
  dirEntries: Map<string, MockDirent[]>;
  statCalls: string[];
  lstatCalls: string[];
  openCalls: string[];
  readFileCalls: string[];
  existsCalls: string[];
  readdirCalls: string[];
  realpathCalls: string[];
}

const mockState: MockFsState = {
  symlinkTargets: new Map(),
  unreadableSymlinks: new Set(),
  realpathOverrides: new Map(),
  existingDirs: new Set(),
  existingFiles: new Set(),
  fileSizes: new Map(),
  fileContents: new Map(),
  dirEntries: new Map(),
  statCalls: [],
  lstatCalls: [],
  openCalls: [],
  readFileCalls: [],
  existsCalls: [],
  readdirCalls: [],
  realpathCalls: [],
};

function normKey(p: string): string {
  const r = resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function makeStats(opts: { symlink?: boolean; dir?: boolean; file?: boolean; size?: number }): MockStats {
  return {
    isSymbolicLink: () => Boolean(opts.symlink),
    isDirectory: () => Boolean(opts.dir),
    isFile: () => Boolean(opts.file),
    size: opts.size ?? 0,
  };
}

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    lstatSync: (p: string) => {
      mockState.lstatCalls.push(p);
      const key = normKey(p);
      if (mockState.symlinkTargets.has(key) || mockState.unreadableSymlinks.has(key)) {
        return makeStats({ symlink: true });
      }
      if (mockState.existingDirs.has(key)) {
        return makeStats({ dir: true });
      }
      if (mockState.existingFiles.has(key)) {
        return makeStats({ file: true, size: mockState.fileSizes.get(key) ?? 0 });
      }
      return actual.lstatSync(p);
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      mockState.openCalls.push(String(args[0]));
      return actual.openSync(...args);
    },
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const target = String(args[0]);
      mockState.readFileCalls.push(target);
      const mockContent = mockState.fileContents.get(normKey(target));
      if (mockContent !== undefined) {
        return mockContent;
      }
      return actual.readFileSync(...args);
    },
    readlinkSync: (p: string) => {
      const key = normKey(p);
      if (mockState.unreadableSymlinks.has(key)) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      const target = mockState.symlinkTargets.get(key);
      if (target !== undefined) {
        return target;
      }
      return actual.readlinkSync(p);
    },
    realpathSync: (p: string) => {
      mockState.realpathCalls.push(p);
      const key = normKey(p);
      const override = mockState.realpathOverrides.get(key);
      if (override !== undefined) {
        return override;
      }
      if (mockState.existingDirs.has(key) || mockState.existingFiles.has(key)) {
        return resolve(p);
      }
      return actual.realpathSync(p);
    },
    statSync: (p: string) => {
      mockState.statCalls.push(p);
      const key = normKey(p);
      if (mockState.existingDirs.has(key)) {
        return makeStats({ dir: true });
      }
      if (mockState.existingFiles.has(key)) {
        return makeStats({ file: true, size: mockState.fileSizes.get(key) ?? 0 });
      }
      return actual.statSync(p);
    },
    existsSync: (p: string) => {
      mockState.existsCalls.push(p);
      const key = normKey(p);
      if (
        mockState.existingDirs.has(key) ||
        mockState.existingFiles.has(key) ||
        mockState.symlinkTargets.has(key)
      ) {
        return true;
      }
      return actual.existsSync(p);
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      const dir = String(args[0]);
      mockState.readdirCalls.push(dir);
      const entries = mockState.dirEntries.get(normKey(dir));
      if (entries !== undefined) {
        return entries;
      }
      return actual.readdirSync(...args);
    },
  };
});

import {
  hasUncOrDeviceTarget,
  isRegularNonSymlinkFileInsideRoot,
  isSafeExternalDirectory,
  isSafeExternalFile,
  readUtf8FileCapped,
  resolveNearestWorkspaceConfigFile,
  walkWorkspaceFiles,
} from '../src/core/fsSecurity.js';
import { indexExternalIdSources } from '../src/core/modIndexer.js';
import { detectDataSource, resolveSptDataPaths } from '../src/core/paths.js';
import { resolveTargetSptIdsFile } from '../src/core/sptidsLoader.js';
import { resolveTargetWatchProfileFile } from '../src/core/watchProfile.js';
import { detectSptWorkspaceSignal } from '../src/core/workspaceSignal.js';
import { createSptMcpTools } from '../src/mcp/tools.js';

describe('Symlink-to-UNC & reparse-point blocking before fs traversal', () => {
  const fakeRoot = resolve(process.cwd(), '__virtual_symlink_unc_root__');

  beforeEach(() => {
    mockState.symlinkTargets.clear();
    mockState.unreadableSymlinks.clear();
    mockState.realpathOverrides.clear();
    mockState.existingDirs.clear();
    mockState.existingFiles.clear();
    mockState.fileSizes.clear();
    mockState.fileContents.clear();
    mockState.dirEntries.clear();
    mockState.statCalls.length = 0;
    mockState.lstatCalls.length = 0;
    mockState.openCalls.length = 0;
    mockState.readFileCalls.length = 0;
    mockState.existsCalls.length = 0;
    mockState.readdirCalls.length = 0;
    mockState.realpathCalls.length = 0;
    mockState.existingDirs.add(normKey(fakeRoot));
  });

  it('blocks direct and nested symlinks targeting UNC or NT device paths via lstatSync/readlinkSync before statSync/existsSync', () => {
    const directLink = join(fakeRoot, 'unc-link');
    mockState.symlinkTargets.set(normKey(directLink), '\\\\evil-server.invalid\\share\\SPT_Data');

    expect(hasUncOrDeviceTarget(directLink)).toBe(true);
    expect(hasUncOrDeviceTarget(join(directLink, 'database'))).toBe(true);
    expect(resolveSptDataPaths(directLink)).toBeNull();
    expect(() => detectDataSource(directLink)).toThrow(/UNC/i);
    expect(detectSptWorkspaceSignal({ workspaceFolders: [directLink] })).toEqual({
      isSptWorkspace: false,
      reasons: [],
    });
    expect(walkWorkspaceFiles(directLink, { matchFile: () => true })).toEqual([]);
    expect(() => createSptMcpTools({ dataSource: directLink })).toThrow(/UNC/i);

    // Must never call statSync/existsSync/readdirSync on the symlinked UNC target
    expect(mockState.statCalls).toEqual([]);
    expect(mockState.existsCalls).toEqual([]);
    expect(mockState.readdirCalls).toEqual([]);
  });

  it('blocks \\\\?\\UNC and \\??\\UNC symlink targets and nested SPT_Data/database UNC symlinks', () => {
    const ntLink = join(fakeRoot, 'nt-unc-link');
    mockState.symlinkTargets.set(normKey(ntLink), '\\??\\UNC\\evil-server.invalid\\share');
    expect(hasUncOrDeviceTarget(ntLink)).toBe(true);
    expect(() => detectDataSource(ntLink)).toThrow(/UNC/i);

    const localInstall = join(fakeRoot, 'local-spt');
    const sptData = join(localInstall, 'SPT_Data');
    const uncDbLink = join(sptData, 'database');
    mockState.existingDirs.add(normKey(localInstall));
    mockState.existingDirs.add(normKey(sptData));
    mockState.symlinkTargets.set(normKey(uncDbLink), '\\\\?\\UNC\\evil-server.invalid\\share\\db');

    expect(resolveSptDataPaths(localInstall)).toBeNull();
    expect(mockState.statCalls.some((p) => normKey(p) === normKey(uncDbLink))).toBe(false);
  });

  it('blocks paths whose realpathSync resolves to a UNC target even when lstatSync reports a directory', () => {
    const mappedDir = join(fakeRoot, 'mapped-reparse-dir');
    mockState.existingDirs.add(normKey(mappedDir));
    mockState.realpathOverrides.set(
      normKey(mappedDir),
      '\\\\?\\UNC\\evil-server.invalid\\share\\SPT_Data'
    );

    expect(hasUncOrDeviceTarget(mappedDir)).toBe(true);
    expect(resolveSptDataPaths(mappedDir)).toBeNull();
    expect(() => detectDataSource(mappedDir)).toThrow(/UNC/i);
    expect(walkWorkspaceFiles(mappedDir, { matchFile: () => true })).toEqual([]);
    expect(mockState.statCalls).toEqual([]);
    expect(mockState.existsCalls).toEqual([]);
  });

  it('fails closed before realpathSync on >16-hop symlink chains and unreadable symlinks', () => {
    // 17-hop local chain terminating in a UNC symlink (hop 17 exceeds MAX_SYMLINK_HOPS = 16)
    for (let i = 0; i < 17; i++) {
      const linkPath = join(fakeRoot, `hop_${i}`);
      const nextTarget =
        i < 16 ? join(fakeRoot, `hop_${i + 1}`) : '\\\\evil-server.invalid\\share\\SPT_Data';
      mockState.symlinkTargets.set(normKey(linkPath), nextTarget);
    }

    const startLink = join(fakeRoot, 'hop_0');
    expect(hasUncOrDeviceTarget(startLink)).toBe(true);
    expect(() => detectDataSource(startLink)).toThrow(/UNC/i);
    expect(mockState.realpathCalls).toEqual([]);
    expect(mockState.statCalls).toEqual([]);

    // Confirmed symlink whose readlinkSync throws must also fail closed before realpathSync
    const unreadable = join(fakeRoot, 'unreadable-reparse');
    mockState.unreadableSymlinks.add(normKey(unreadable));
    expect(hasUncOrDeviceTarget(unreadable)).toBe(true);
    expect(mockState.realpathCalls).toEqual([]);
  });

  it('enforces realpath containment by default in walkWorkspaceFiles even when readdirSync reports a non-symlink directory', () => {
    const wsRoot = join(fakeRoot, 'ws');
    const escapedDir = join(wsRoot, 'reparse_mount');
    const insideFile = join(wsRoot, 'inside.jsonc');
    const escapedFile = join(escapedDir, 'outside.jsonc');
    const outsideRealDir = resolve(fakeRoot, '..', '__outside_real_target__');

    mockState.existingDirs.add(normKey(wsRoot));
    mockState.existingDirs.add(normKey(escapedDir));
    mockState.realpathOverrides.set(normKey(wsRoot), wsRoot);
    mockState.realpathOverrides.set(normKey(insideFile), insideFile);
    mockState.realpathOverrides.set(normKey(escapedDir), outsideRealDir);
    mockState.realpathOverrides.set(normKey(escapedFile), join(outsideRealDir, 'outside.jsonc'));

    mockState.dirEntries.set(normKey(wsRoot), [
      {
        name: 'inside.jsonc',
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      },
      {
        name: 'reparse_mount',
        isSymbolicLink: () => false,
        isDirectory: () => true,
        isFile: () => false,
      },
    ]);
    mockState.dirEntries.set(normKey(escapedDir), [
      {
        name: 'outside.jsonc',
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      },
    ]);

    // Default enforceContainment (omitted -> true) MUST exclude the escaped mount
    const contained = walkWorkspaceFiles(wsRoot, { matchFile: () => true }).map((e) => e.filePath);
    expect(contained).toEqual([insideFile]);

    // Explicit enforceContainment: false descends into it (proving the default is actively discriminating)
    const uncontained = walkWorkspaceFiles(wsRoot, {
      enforceContainment: false,
      matchFile: () => true,
    }).map((e) => e.filePath);
    expect(uncontained).toEqual([insideFile, escapedFile]);
  });

  it('blocks intermediate symlink-to-UNC paths before lstatSync/readFileSync in external file, dir, root, capped-read, and extraIdFiles guards', () => {
    const uncLink = join(fakeRoot, 'unc-parent');
    mockState.symlinkTargets.set(normKey(uncLink), '\\\\evil-server.invalid\\share');

    const childFile = join(uncLink, 'ids.sptids.jsonc');
    const childDir = join(uncLink, 'user', 'mods');
    const childWatch = join(uncLink, 'mod.watch.jsonc');
    const childDotEnv = join(uncLink, '.env');

    expect(isSafeExternalFile(childFile)).toBe(false);
    expect(isSafeExternalDirectory(childDir)).toBe(false);
    expect(isRegularNonSymlinkFileInsideRoot(childWatch, fakeRoot)).toBe(false);
    expect(readUtf8FileCapped(childDotEnv, 1024)).toBeNull();

    const externalResult = indexExternalIdSources({
      extraIdFiles: [childFile],
      workspaceFolders: [fakeRoot],
    });
    expect(externalResult.entities.size).toBe(0);
    expect(externalResult.warnings.some((w) => /Blocked extraIdFiles UNC\/device path/i.test(w))).toBe(
      true
    );

    // Must stop at unc-parent via top-down lstatSync/readlinkSync and NEVER lstatSync/readFileSync any child path beneath it
    const normalizedLstats = mockState.lstatCalls.map((p) => normKey(p));
    for (const forbidden of [childFile, childDir, childWatch, childDotEnv]) {
      expect(normalizedLstats).not.toContain(normKey(forbidden));
    }
    expect(mockState.readFileCalls).toEqual([]);
    expect(mockState.statCalls).toEqual([]);
  });

  it('rejects symlinked and root-escaping config files in resolveNearestWorkspaceConfigFile, resolveTargetSptIdsFile, and resolveTargetWatchProfileFile', () => {
    const wsRoot = join(fakeRoot, 'cfg-ws');
    const subDir = join(wsRoot, 'Server');
    const docPath = join(subDir, 'mod.ts');
    const outsideDir = resolve(fakeRoot, '..', '__outside_cfg_target__');

    mockState.existingDirs.add(normKey(wsRoot));
    mockState.existingDirs.add(normKey(subDir));
    mockState.existingDirs.add(normKey(outsideDir));

    // 1. Symlinked nested .sptids.jsonc is rejected even when present in loadedFiles;
    // falls back to real non-symlink workspace root .sptids.jsonc.
    const symlinkSubSptIds = join(subDir, '.sptids.jsonc');
    const realRootSptIds = join(wsRoot, '.sptids.jsonc');
    mockState.symlinkTargets.set(normKey(symlinkSubSptIds), join(outsideDir, 'evil.sptids.jsonc'));
    mockState.existingFiles.add(normKey(realRootSptIds));
    mockState.fileContents.set(
      normKey(realRootSptIds),
      JSON.stringify({ schemaVersion: 1, aaaaaaaaaaaa000000000001: 'Root Safe' })
    );

    expect(
      resolveNearestWorkspaceConfigFile({
        workspaceFolder: wsRoot,
        filenames: ['.sptids', '.sptids.json', '.sptids.jsonc'],
        defaultFilename: '.sptids.jsonc',
        documentPath: docPath,
        loadedFiles: [symlinkSubSptIds],
      })
    ).toBe(realRootSptIds);
    expect(resolveTargetSptIdsFile(wsRoot, docPath, [symlinkSubSptIds])).toBe(realRootSptIds);

    // 2. When root .sptids is ALSO a symlink (or realpath escapes wsRoot),
    // resolveTargetSptIdsFile rejects both and returns default <wsRoot>/.sptids.jsonc.
    const symlinkRootLegacySptIds = join(wsRoot, '.sptids');
    mockState.symlinkTargets.set(normKey(symlinkRootLegacySptIds), join(outsideDir, '.sptids'));
    mockState.existingFiles.delete(normKey(realRootSptIds));
    expect(
      resolveTargetSptIdsFile(wsRoot, docPath, [symlinkSubSptIds, symlinkRootLegacySptIds])
    ).toBe(join(wsRoot, '.sptids.jsonc'));

    // 3. Realpath-escaping file (non-symlink lstatSync, but realpathSync outside wsRoot) is rejected.
    const escapedWatch = join(subDir, 'mod.watch.jsonc');
    mockState.existingFiles.add(normKey(escapedWatch));
    mockState.realpathOverrides.set(normKey(escapedWatch), join(outsideDir, 'mod.watch.jsonc'));
    expect(
      resolveTargetWatchProfileFile(wsRoot, docPath, [escapedWatch])
    ).toBe(join(wsRoot, 'mod.watch.jsonc'));

    // 4. Symlinked sole loaded Server/mod.watch.jsonc is rejected even without documentPath;
    // falls back to default <wsRoot>/mod.watch.jsonc.
    mockState.existingFiles.delete(normKey(escapedWatch));
    mockState.realpathOverrides.delete(normKey(escapedWatch));
    mockState.symlinkTargets.set(normKey(escapedWatch), join(outsideDir, 'mod.watch.jsonc'));
    expect(resolveTargetWatchProfileFile(wsRoot, undefined, [escapedWatch])).toBe(
      join(wsRoot, 'mod.watch.jsonc')
    );

    // 5. Real non-symlink sole loaded Server/mod.watch.jsonc inside wsRoot IS selected.
    mockState.symlinkTargets.delete(normKey(escapedWatch));
    mockState.existingFiles.add(normKey(escapedWatch));
    expect(resolveTargetWatchProfileFile(wsRoot, undefined, [escapedWatch])).toBe(escapedWatch);
  });

  it('skips symlink, UNC/reparse-point, and root-escaping .json.gz children before openSync/statSync and blocks > 64 MB children before openSync in detectDataSource', () => {
    const snapDir = join(fakeRoot, 'snap-folder');
    mockState.existingDirs.add(normKey(snapDir));
    mockState.realpathOverrides.set(normKey(snapDir), snapDir);

    // 1. Direct child symlink targeting UNC -> skipped before openSync or statSync on child
    const uncSymlinkChild = join(snapDir, 'evil-link.json.gz');
    mockState.symlinkTargets.set(normKey(uncSymlinkChild), '\\\\evil-server.invalid\\share\\snap.json.gz');
    mockState.dirEntries.set(normKey(snapDir), [
      {
        name: 'evil-link.json.gz',
        isSymbolicLink: () => true,
        isDirectory: () => false,
        isFile: () => false,
      },
    ]);
    expect(() => detectDataSource(snapDir)).toThrow(/Could not locate an SPT database/i);
    expect(mockState.openCalls).toEqual([]);
    expect(mockState.statCalls.some((p) => normKey(p) === normKey(uncSymlinkChild))).toBe(false);

    // 2. Reparse-point child (readdir says isFile, realpath resolves to UNC) -> blocked before openSync/statSync
    mockState.statCalls.length = 0;
    mockState.openCalls.length = 0;
    const reparseUncChild = join(snapDir, 'reparse-unc.json.gz');
    mockState.existingFiles.add(normKey(reparseUncChild));
    mockState.realpathOverrides.set(
      normKey(reparseUncChild),
      '\\\\?\\UNC\\evil-server.invalid\\share\\snap.json.gz'
    );
    mockState.dirEntries.set(normKey(snapDir), [
      {
        name: 'reparse-unc.json.gz',
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      },
    ]);
    expect(() => detectDataSource(snapDir)).toThrow(/Could not locate an SPT database/i);
    expect(mockState.openCalls).toEqual([]);
    expect(mockState.statCalls.some((p) => normKey(p) === normKey(reparseUncChild))).toBe(false);

    // 3. Root-escaping child (realpath outside snapDir) -> skipped before openSync/statSync
    mockState.statCalls.length = 0;
    mockState.openCalls.length = 0;
    const escapedChild = join(snapDir, 'escaped.json.gz');
    const outsideTarget = resolve(fakeRoot, '..', '__outside_snap__.json.gz');
    mockState.existingFiles.add(normKey(escapedChild));
    mockState.realpathOverrides.set(normKey(escapedChild), outsideTarget);
    mockState.dirEntries.set(normKey(snapDir), [
      {
        name: 'escaped.json.gz',
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      },
    ]);
    expect(() => detectDataSource(snapDir)).toThrow(/Could not locate an SPT database/i);
    expect(mockState.openCalls).toEqual([]);
    expect(mockState.statCalls.some((p) => normKey(p) === normKey(escapedChild))).toBe(false);

    // 4. Oversized (> 64 MB compressed) contained child -> rejected before openSync
    mockState.statCalls.length = 0;
    mockState.openCalls.length = 0;
    const hugeChild = join(snapDir, 'huge.json.gz');
    mockState.existingFiles.add(normKey(hugeChild));
    mockState.fileSizes.set(normKey(hugeChild), 64 * 1024 * 1024 + 1);
    mockState.realpathOverrides.set(normKey(hugeChild), hugeChild);
    mockState.dirEntries.set(normKey(snapDir), [
      {
        name: 'huge.json.gz',
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => true,
      },
    ]);
    expect(() => detectDataSource(snapDir)).toThrow(/64 MB/i);
    expect(mockState.openCalls).toEqual([]);
  });
});
