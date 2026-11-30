'use strict';

/**
 * Build a fnOS .fpk package without fnpack.
 *
 * fnpack 1.3.3 (windows) fails on this machine while fsync-ing its output
 * file, so this script writes the archive itself. The fpk layout follows the
 * official format:
 *
 *   <app>.fpk = gzip(tar(
 *     ICON.PNG, ICON_256.PNG, app.tgz,
 *     cmd/..., config/..., manifest, wizard/...
 *   ))
 *
 * `app.tgz` is a gzip(tar) of packaging/<app>/app, extracted by the installer
 * into $TRIM_APPDEST. `manifest.checksum` is the md5 of app.tgz.
 *
 * Usage: node scripts/make-fpk.js
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');
const PACK_DIR = path.join(ROOT, 'packaging', '115drive');
const APP_DIR = path.join(PACK_DIR, 'app');
const DIST_DIR = path.join(ROOT, 'dist');

const TAR_BLOCK = 512;

function octal(value, width) {
  const text = value.toString(8);
  return `${'0'.repeat(Math.max(0, width - 1 - text.length))}${text}\0`;
}

/**
 * 拆分长路径到 ustar 的 name(≤100) + prefix(≤155) 字段。
 * tar 用字节计长度，中文文件名很容易超过 100 字节，直接截断会产出坏条目。
 */
function splitTarName(name) {
  const bytes = Buffer.from(name, 'utf8');
  if (bytes.length <= 100) return { name, prefix: '' };
  for (let i = name.length - 1; i > 0; i--) {
    if (name[i] !== '/') continue;
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(rest) <= 100 && Buffer.byteLength(prefix) <= 155) {
      return { name: rest, prefix };
    }
  }
  throw new Error(`tar: path too long for ustar header: ${name}`);
}

function tarHeader({ name, size = 0, mode = 0o644, type = '0' }) {
  const header = Buffer.alloc(TAR_BLOCK, 0);
  const writeStr = (str, offset, length) => {
    const bytes = Buffer.from(str, 'utf8');
    if (bytes.length > length) throw new Error(`tar: field overflow (${bytes.length} > ${length}): ${str.slice(0, 40)}`);
    bytes.copy(header, offset);
  };
  const split = splitTarName(name);
  writeStr(split.name, 0, 100);
  writeStr(octal(mode, 8), 100, 8);
  writeStr(octal(0, 8), 108, 8);
  writeStr(octal(0, 8), 116, 8);
  writeStr(octal(size, 12), 124, 12);
  writeStr(octal(0, 12), 136, 12);
  writeStr('        ', 148, 8);
  writeStr(type, 156, 1);
  writeStr('ustar\0', 257, 6);
  writeStr('00', 263, 2);
  writeStr('root', 265, 32);
  writeStr('root', 297, 32);
  if (split.prefix) writeStr(split.prefix, 345, 155);

  let sum = 0;
  for (const byte of header) sum += byte;
  writeStr(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

function tarFile(name, data, mode = 0o644) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const padding = (TAR_BLOCK - (body.length % TAR_BLOCK)) % TAR_BLOCK;
  return Buffer.concat([tarHeader({ name, size: body.length, mode }), body, Buffer.alloc(padding, 0)]);
}

function tarDir(name) {
  const dirName = name.endsWith('/') ? name : `${name}/`;
  return tarHeader({ name: dirName, mode: 0o755, type: '5' });
}

function walk(dir, prefix, entries) {
  const items = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const item of items) {
    if (item.name === '.DS_Store' || item.name === 'Thumbs.db') continue;
    const full = path.join(dir, item.name);
    const rel = prefix ? `${prefix}/${item.name}` : item.name;
    if (item.isDirectory()) {
      entries.push({ type: 'dir', name: rel });
      walk(full, rel, entries);
    } else if (item.isFile()) {
      entries.push({ type: 'file', name: rel, data: fs.readFileSync(full), mode: 0o644 });
    }
  }
  return entries;
}

function buildTarFromEntries(entries) {
  const parts = [];
  for (const entry of entries) {
    if (entry.type === 'dir') parts.push(tarDir(entry.name));
    else parts.push(tarFile(entry.name, entry.data, entry.mode || 0o644));
  }
  parts.push(Buffer.alloc(TAR_BLOCK * 2, 0));
  return Buffer.concat(parts);
}

function main() {
  const manifestPath = path.join(PACK_DIR, 'manifest');
  let manifest = fs.readFileSync(manifestPath, 'utf8');

  // 1. app.tgz - everything under packaging/<app>/app, at the archive root.
  const appEntries = walk(APP_DIR, '', []);
  const appTar = buildTarFromEntries(appEntries);
  const appTgz = zlib.gzipSync(appTar, { level: 9 });
  const checksum = crypto.createHash('md5').update(appTgz).digest('hex');
  console.log(`[make-fpk] app.tgz: ${appEntries.filter((e) => e.type === 'file').length} files, ${appTgz.length} bytes, md5 ${checksum}`);

  // 2. manifest with the checksum of app.tgz injected.
  manifest = manifest.replace(/^checksum\s*=.*$/m, '');
  manifest = manifest.trimEnd() + `\nchecksum = ${checksum}\n`;

  // 3. package members, in fnpack's order.
  const members = [];
  for (const icon of ['ICON.PNG', 'ICON_256.PNG']) {
    members.push(tarFile(icon, fs.readFileSync(path.join(PACK_DIR, icon))));
  }
  members.push(tarFile('app.tgz', appTgz));

  for (const sub of ['cmd', 'config', 'i18n', 'wizard']) {
    const dir = path.join(PACK_DIR, sub);
    if (!fs.existsSync(dir)) continue;
    members.push(tarDir(sub));
    for (const item of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, item);
      if (!fs.statSync(full).isFile()) continue;
      const mode = sub === 'cmd' ? 0o755 : 0o644;
      members.push(tarFile(`${sub}/${item}`, fs.readFileSync(full), mode));
    }
  }

  members.push(tarFile('manifest', manifest));
  members.push(Buffer.alloc(TAR_BLOCK * 2, 0));

  const pkgTar = Buffer.concat(members);
  const fpk = zlib.gzipSync(pkgTar, { level: 9 });

  const version = (/^version\s*=\s*(.+)$/m.exec(manifest) || [])[1]?.trim() || '0.0.0';
  const platform = (/^platform\s*=\s*(.+)$/m.exec(manifest) || [])[1]?.trim() || 'all';
  fs.mkdirSync(DIST_DIR, { recursive: true });
  const out = path.join(DIST_DIR, `115drive_${version}_${platform}.fpk`);
  fs.writeFileSync(out, fpk);
  console.log(`[make-fpk] wrote ${out} (${fpk.length} bytes)`);
}

try {
  main();
} catch (err) {
  console.error(`[make-fpk] failed: ${err.message}`);
  process.exit(1);
}
