import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

const MAX_VSIX_BYTES = 500 * 1024; // 500 KB budget

function parseArgs(argv) {
  let vsixPath = '';
  let outPath = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--vsix') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing file path after --vsix');
      }
      vsixPath = resolve(next);
      i += 1;
    } else if (arg === '--out') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing file path after --out');
      }
      outPath = resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}. Supported flags: --vsix <path> --out <path>`);
    }
  }

  return { vsixPath, outPath };
}

function toDosDateTime(date) {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = Math.floor(date.getUTCSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosDate, dosTime };
}

/**
 * Builds a standard PKZIP 2.0 archive with flat root entries using Node built-in zlib only.
 */
function buildZipBuffer(entries, timestamp = new Date()) {
  const { dosDate, dosTime } = toDosDateTime(timestamp);
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    if (!entry.name || entry.name.includes('/') || entry.name.includes('\\')) {
      throw new Error(`Forge zip entries must be flat root filenames, got: ${entry.name}`);
    }
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = entry.data;
    const rawSize = rawBuf.length;
    const entryCrc = crc32(rawBuf) >>> 0;
    const deflated = deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawSize;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawBuf;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(entryCrc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra field length

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory file header signature
    centralHeader.writeUInt16LE(0x0314, 4); // Unix creator + PKZIP 2.0 spec
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract (2.0)
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(entryCrc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawSize, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38); // External file attributes (-rw-r--r--)
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    localChunks.push(localHeader, nameBuf, payload);
    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(entries.length, 8); // Entries on this disk
  eocd.writeUInt16LE(entries.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16); // Central directory start offset
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localChunks, centralDirBuf, eocd]);
}

/**
 * Parses and verifies every entry in the written PKZIP archive against expected names and payloads.
 */
function verifyZipArchive(zipBuf, expectedEntries) {
  if (zipBuf.length < 22) {
    throw new Error('Archive buffer too small to contain EOCD record');
  }
  const eocdOffset = zipBuf.length - 22;
  if (zipBuf.readUInt32LE(eocdOffset) !== 0x06054b50) {
    throw new Error('Invalid EOCD signature in generated Forge zip');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  if (totalEntries !== expectedEntries.length) {
    throw new Error(`Expected ${expectedEntries.length} zip entries, got ${totalEntries}`);
  }
  if (centralDirOffset + centralDirSize !== eocdOffset) {
    throw new Error('Central directory bounds do not align with EOCD offset');
  }

  let cursor = centralDirOffset;
  const actualNames = [];

  for (let i = 0; i < totalEntries; i += 1) {
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid central directory header signature at entry ${i}`);
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    actualNames.push(name);

    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid local header signature for ${name}`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);

    const extracted =
      method === 0
        ? compData
        : method === 8
          ? inflateRawSync(compData)
          : (() => {
              throw new Error(`Unsupported compression method ${method} for ${name}`);
            })();

    if (extracted.length !== uncompSize) {
      throw new Error(`Uncompressed size mismatch for ${name}: expected ${uncompSize}, got ${extracted.length}`);
    }
    const actualCrc = crc32(extracted) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for ${name}`);
    }
    if (!extracted.equals(expectedEntries[i].data)) {
      throw new Error(`Extracted content mismatch for ${name}`);
    }

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  const expectedNames = expectedEntries.map((e) => e.name);
  if (actualNames.join('|') !== expectedNames.join('|')) {
    throw new Error(`Zip entry list mismatch: expected [${expectedNames.join(', ')}], got [${actualNames.join(', ')}]`);
  }
}

function packageTempVsix(repoRoot, tempDir, vsixFileName) {
  const distExt = join(repoRoot, 'dist', 'extension.js');
  const distWorker = join(repoRoot, 'dist', 'indexer.worker.js');
  const distMcp = join(repoRoot, 'dist', 'mcp-server.js');
  if (!existsSync(distExt) || !existsSync(distWorker) || !existsSync(distMcp)) {
    throw new Error("Missing bundled dist/*.js files. Run 'npm run build' before packaging.");
  }

  const tempVsixPath = join(tempDir, vsixFileName);
  const vsceBin = join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vsce.cmd' : 'vsce'
  );
  if (!existsSync(vsceBin)) {
    throw new Error(`Missing vsce binary at ${vsceBin}. Run 'npm ci' first.`);
  }

  execFileSync(
    process.platform === 'win32' ? 'cmd.exe' : vsceBin,
    process.platform === 'win32'
      ? ['/c', vsceBin, 'package', '--no-dependencies', '--out', tempVsixPath]
      : ['package', '--no-dependencies', '--out', tempVsixPath],
    { cwd: repoRoot, stdio: 'inherit' }
  );

  return tempVsixPath;
}

const repoRoot = resolve(process.cwd());
let tempDir = '';

try {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));

  if (typeof pkg.name !== 'string' || !/^[a-z0-9-]+$/.test(pkg.name)) {
    throw new Error(`Invalid package.json name: ${String(pkg.name)}`);
  }
  if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
    throw new Error(`Invalid package.json version: ${String(pkg.version)}`);
  }

  const vsixEntryName = `${pkg.name}-${pkg.version}.vsix`;
  const zipOutputPath = args.outPath || join(repoRoot, 'out', `${pkg.name}-${pkg.version}-forge.zip`);

  let sourceVsixPath = args.vsixPath;
  if (sourceVsixPath) {
    if (!existsSync(sourceVsixPath)) {
      throw new Error(`Provided --vsix file does not exist: ${sourceVsixPath}`);
    }
  } else {
    tempDir = mkdtempSync(join(tmpdir(), 'spt-id-lens-forge-'));
    sourceVsixPath = packageTempVsix(repoRoot, tempDir, vsixEntryName);
  }

  const vsixBytes = statSync(sourceVsixPath).size;
  if (vsixBytes <= 0 || vsixBytes >= MAX_VSIX_BYTES) {
    throw new Error(
      `VSIX size ${(vsixBytes / 1024).toFixed(1)} KB is outside valid range (0 < size < 500.0 KB)`
    );
  }

  const licensePath = join(repoRoot, 'LICENSE');
  const readmePath = join(repoRoot, 'README.md');
  if (!existsSync(licensePath) || !existsSync(readmePath)) {
    throw new Error('LICENSE and README.md must exist at repository root');
  }

  const entries = [
    { name: 'LICENSE', data: readFileSync(licensePath) },
    { name: 'README.md', data: readFileSync(readmePath) },
    { name: vsixEntryName, data: readFileSync(sourceVsixPath) },
  ];

  const zipBuffer = buildZipBuffer(entries);
  mkdirSync(dirname(zipOutputPath), { recursive: true });
  writeFileSync(zipOutputPath, zipBuffer);

  const writtenBuffer = readFileSync(zipOutputPath);
  verifyZipArchive(writtenBuffer, entries);

  const sha256 = createHash('sha256').update(writtenBuffer).digest('hex');
  console.log(
    `[package:forge] Wrote ${zipOutputPath} (${(writtenBuffer.length / 1024).toFixed(1)} KB, entries: ${entries
      .map((e) => e.name)
      .join(', ')}, sha256: ${sha256})`
  );
} catch (err) {
  console.error(`[package:forge] FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  if (tempDir) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}
