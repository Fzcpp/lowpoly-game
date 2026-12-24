import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { crc32, parseZipArchive, readZipEntryData, ZipPackageError } from '../../tools/wx-package-gate/zip-reader.mjs';
import {
  evaluateWxPackageSizes,
  inspectWxPackageZip,
  runPackageGate,
} from '../../tools/wx-package-gate/package-gate.mjs';

const MiB = 1024 * 1024;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function buildZip(entries, options = {}) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const rawName = Buffer.from(entry.name, 'utf8');
    const isDir = entry.name.endsWith('/');
    const data = isDir ? Buffer.alloc(0) : (Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8'));
    const method = entry.method !== undefined ? entry.method : (isDir ? 0 : 8);
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = entry.crcOverride !== undefined ? entry.crcOverride : crc32(data);
    const flags = entry.flags !== undefined ? entry.flags : (0x0800 | (entry.dataDescriptor ? 0x0008 : 0));
    const externalAttrs = entry.externalAttrs !== undefined
      ? entry.externalAttrs
      : ((3 << 8) | (isDir ? 0o40755 : 0o100644));
    const localExtra = Buffer.alloc(0);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(entry.dataDescriptor ? 0 : crc, 14);
    localHeader.writeUInt32LE(entry.dataDescriptor ? 0 : compressed.length, 18);
    localHeader.writeUInt32LE(entry.dataDescriptor ? 0 : data.length, 22);
    localHeader.writeUInt16LE(rawName.length, 26);
    localHeader.writeUInt16LE(localExtra.length, 28);

    const localPieces = [localHeader, rawName, localExtra, compressed];
    if (entry.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(data.length, 12);
      localPieces.push(dd);
    }
    chunks.push(...localPieces);
    const localLength = localPieces.reduce((sum, b) => sum + b.length, 0);

    const centralExtra = Buffer.alloc(0);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.hostOs !== undefined ? (entry.hostOs << 8) | 20 : (3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(rawName.length, 28);
    cd.writeUInt16LE(centralExtra.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(externalAttrs, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, rawName, centralExtra);
    offset += localLength;
  }

  const cdBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const comment = Buffer.from(options.comment || '', 'utf8');
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...chunks, cdBuffer, eocd, comment]);
}

test('ZIP stored + deflate + data-descriptor entries parse, verify CRC32, and run size gate', () => {
  withTempDir('m85-zip-basic-', (dir) => {
    const zipPath = path.join(dir, 'pkg.zip');
    const zipBuffer = buildZip([
      { name: 'game.json', data: JSON.stringify({ subpackages: [{ root: 'games/box/', name: 'box' }, { root: 'indie', independent: true }] }), method: 0 },
      { name: 'game.js', data: Buffer.alloc(200000, 0x61), dataDescriptor: true },
      { name: 'games/box/game.air1', data: Buffer.alloc(1024 * 1024, 0x00), method: 8 },
      { name: 'games/box2/not-in-box.js', data: Buffer.alloc(1234, 1), method: 0 },
      { name: 'indie/main.js', data: 'console.log(1);', dataDescriptor: true },
      { name: 'games/box/empty-dir/', method: 0 },
    ], { comment: 'wx upload test' });
    fs.writeFileSync(zipPath, zipBuffer);

    const inspection = inspectWxPackageZip(zipPath);
    assert.equal(inspection.zipMeta.fileCount, 5);
    assert.equal(inspection.zipMeta.comment, 'wx upload test');
    assert.equal(inspection.stats.mainBytes, 200000 + 1234 + Buffer.byteLength(JSON.stringify({ subpackages: [{ root: 'games/box/', name: 'box' }, { root: 'indie', independent: true }] })));
    assert.equal(inspection.stats.subpackages[0].root, 'games/box');
    assert.equal(inspection.stats.subpackages[0].bytes, 1024 * 1024);
    assert.equal(inspection.stats.independentSubpackages.length, 1);
    assert.equal(inspection.stats.independentSubpackages[0].bytes, Buffer.byteLength('console.log(1);'));

    const result = evaluateWxPackageSizes(inspection);
    assert.equal(result.pass, true);
    assert.equal(result.zipMeta.fileCount, 5);
  });
});

test('ZIP mode handles archive-root prefix wrapping (top-level folder) and external manifest override path', () => {
  withTempDir('m85-zip-wrap-', (dir) => {
    const zipPath = path.join(dir, 'wrapped.zip');
    const innerManifestText = JSON.stringify({ subpackages: [{ root: 'sub' }] });
    fs.writeFileSync(zipPath, buildZip([
      { name: 'release/game.json', data: innerManifestText },
      { name: 'release/main.js', data: Buffer.alloc(50) },
      { name: 'release/sub/a.air1', data: Buffer.alloc(300) },
    ]));
    // 自动识别唯一顶层包裹目录 release/ 并以其 game.json 的 root 为相对基准
    const auto = runPackageGate({ zip: zipPath });
    assert.equal(auto.pass, true);
    assert.equal(auto.zipMeta.wrapperPrefix, 'release/');
    assert.equal(auto.actual.subpackages[0].bytes, 300);
    assert.equal(auto.actual.mainBytes, Buffer.byteLength(innerManifestText) + 50);

    // 外部 --manifest 文件路径显式指定（root 相对 ZIP 解压根目录）
    const extManifest = path.join(dir, 'external-game.json');
    fs.writeFileSync(extManifest, JSON.stringify({ subpackages: [{ root: 'release/sub' }] }));
    const r = runPackageGate({ zip: zipPath, manifest: extManifest });
    assert.equal(r.pass, true);
    assert.equal(r.actual.subpackages[0].bytes, 300);
    assert.equal(r.actual.mainBytes, Buffer.byteLength(innerManifestText) + 50);
  });
});

test('ZIP manifest override by entry path inside zip works and validates structure', () => {
  withTempDir('m85-zip-manifest-entry-', (dir) => {
    const zipPath = path.join(dir, 'override.zip');
    const manifestText = JSON.stringify({ subPackages: [{ root: 'pkgX/' }] });
  fs.writeFileSync(zipPath, buildZip([
      { name: 'config/custom.json', data: manifestText },
      { name: 'pkgX/a.js', data: Buffer.alloc(77) },
      { name: 'main.js', data: Buffer.alloc(33) },
    ]));
    const r = runPackageGate({ zip: zipPath, manifest: 'config/custom.json' });
    assert.equal(r.actual.subpackages.length, 1);
    assert.equal(r.actual.subpackages[0].root, 'pkgX');
    assert.equal(r.actual.subpackages[0].bytes, 77);
    assert.equal(r.actual.mainBytes, 33 + Buffer.byteLength(manifestText));
  });
});

test('ZIP fails hard on size over-limit (independent sub >4 MiB even when compressed tiny)', () => {
  withTempDir('m85-zip-over-', (dir) => {
    const zipPath = path.join(dir, 'over.zip');
    // 4.2 MiB 全零 deflate 后只有 ~4 KB，压缩包极小但未压缩字节超限 —— 必须按解压后/未压缩字节 fail（docs/07:72）
    const bigZeros = Buffer.alloc(Math.floor(4.2 * MiB), 0);
    fs.writeFileSync(zipPath, buildZip([
      { name: 'game.json', data: JSON.stringify({ subpackages: [{ root: 'indie', independent: true }] }) },
      { name: 'indie/blob.bin', data: bigZeros },
    ]));
    const archive = parseZipArchive(zipPath);
    assert.ok(archive.compressedBytes < 100 * 1024, `expected tiny compressed payload, got ${archive.compressedBytes}`);
    const r = runPackageGate({ zip: zipPath });
    assert.equal(r.pass, false);
    assert.equal(r.exitCode, 1);
    assert.equal(r.failures[0].code, 'INDEPENDENT_SUBPACKAGE_OVER_LIMIT');
  });
});

test('ZIP rejects Zip Slip traversal, absolute paths, backslash traversal, and drive letters', () => {
  withTempDir('m85-zip-slip-', (dir) => {
    const badNames = [
      '../evil.js',
      'pkg/../../evil.js',
      '..\\evil.js',
      '/abs/evil.js',
      'C:/evil.js',
      'C:\\evil.js',
      '//server/share/evil.js',
      'a/./../../b.js',
      'pkg/\0evil.js',
    ];
    for (let i = 0; i < badNames.length; i += 1) {
      const zipPath = path.join(dir, `slip-${i}.zip`);
      fs.writeFileSync(zipPath, buildZip([{ name: badNames[i], data: 'x' }]));
      assert.throws(
        () => parseZipArchive(zipPath),
        (err) => err instanceof ZipPackageError,
        `expected ZipPackageError for ${JSON.stringify(badNames[i])}`,
      );
      assert.throws(() => runPackageGate({ zip: zipPath }), (err) => err instanceof Error);
    }
    assert.equal(fs.existsSync(path.join(dir, '..', 'evil.js')), false);
  });
});

test('ZIP rejects corrupt CRC32, truncated archives, symlink entries, duplicate paths, and overlapping roots', () => {
  withTempDir('m85-zip-bad-', (dir) => {
    const crcZip = path.join(dir, 'bad-crc.zip');
    fs.writeFileSync(crcZip, buildZip([
      { name: 'game.js', data: Buffer.alloc(1000, 0x42), method: 0, crcOverride: 0x12345678 },
    ]));
    assert.throws(() => inspectWxPackageZip(crcZip), (err) => err instanceof ZipPackageError && /CRC32/.test(err.message));

    const validZip = buildZip([{ name: 'game.js', data: 'hello world' }]);
    const truncPath = path.join(dir, 'truncated.zip');
    fs.writeFileSync(truncPath, validZip.subarray(0, validZip.length - 10));
    assert.throws(() => parseZipArchive(truncPath), (err) => err instanceof ZipPackageError);

    // 篡改 local header offset 越界（在 EOCD 前的中央目录 localHeaderOffset 字段 +42）
    const badOffsetBuf = Buffer.from(validZip);
    const cdIndex = badOffsetBuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    badOffsetBuf.writeUInt32LE(0x7fffffff, cdIndex + 42);
    const badOffsetPath = path.join(dir, 'bad-offset.zip');
    fs.writeFileSync(badOffsetPath, badOffsetBuf);
    assert.throws(() => inspectWxPackageZip(badOffsetPath), (err) => err instanceof ZipPackageError);

    // Unix symlink mode S_IFLNK = 0o120777 → (0o120777 << 16) >>> 0
    const symlinkZip = path.join(dir, 'symlink.zip');
    fs.writeFileSync(symlinkZip, buildZip([
      { name: 'link.js', data: '../../etc/passwd', externalAttrs: ((0o120777 << 16) >>> 0) },
    ]));
    assert.throws(() => parseZipArchive(symlinkZip), /符号链接/);

    // 重复文件路径
    const dupZip = path.join(dir, 'dup.zip');
    fs.writeFileSync(dupZip, buildZip([
      { name: 'a.js', data: '1' },
      { name: './a.js', data: '2' },
    ]));
    assert.throws(() => parseZipArchive(dupZip), /重复/);

    // 文件作为另一文件的父目录冲突
    const conflictZip = path.join(dir, 'conflict.zip');
    fs.writeFileSync(conflictZip, buildZip([
      { name: 'a', data: '1' },
      { name: 'a/b.js', data: '2' },
    ]));
    assert.throws(() => parseZipArchive(conflictZip), /父目录/);

    // 包内 game.json 声明 ../ 非法分包 root
    const badManifestZip = path.join(dir, 'bad-manifest.zip');
    fs.writeFileSync(badManifestZip, buildZip([
      { name: 'game.json', data: JSON.stringify({ subpackages: [{ root: '../escape' }] }) },
    ]));
    assert.throws(() => inspectWxPackageZip(badManifestZip), /路径穿越/);
  });
});

test('ZIP entry name non-ASCII without UTF-8 flag and unsupported compression methods are rejected', () => {
  withTempDir('m85-zip-enc-', (dir) => {
    const nonAsciiNoUtf8 = buildZip([{ name: 'café.js', data: 'x' }]);
    // Clear bit 11 in both local and central flags
    nonAsciiNoUtf8.writeUInt16LE(0, 6);
    const cdIndex = nonAsciiNoUtf8.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    nonAsciiNoUtf8.writeUInt16LE(0, cdIndex + 8);
    assert.throws(() => parseZipArchive(nonAsciiNoUtf8), (err) => err instanceof ZipPackageError);

    const methodZip = buildZip([{ name: 'a.bin', data: 'abc' }]);
    const methodCdIndex = methodZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    methodZip.writeUInt16LE(14, methodCdIndex + 10); // 14 = LZMA，不支持
    assert.throws(() => parseZipArchive(methodZip), /method=14/);
  });
});
