'use strict';
// 版本号同步脚本：node scripts/bump.js 0.2.1 "更新说明"
// 只改版本号与更新说明，不动其它字段；manifest 重新渲染，避免正则把两行粘在一起。
const fs = require('fs');
const path = require('path');

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.error('usage: node scripts/bump.js <x.y.z> [changelog]');
  process.exit(1);
}

const root = path.join(__dirname, '..');

function patch(rel, fn) {
  const file = path.join(root, rel);
  const before = fs.readFileSync(file, 'utf8');
  const after = fn(before);
  if (after === before) {
    console.log(`[bump] ${rel}: no change`);
    return;
  }
  fs.writeFileSync(file, after, 'utf8');
  console.log(`[bump] ${rel}: updated`);
}

patch('package.json', (s) => s.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`));
patch('backend/package.json', (s) => s.replace(/"version":\s*"[^"]+"/, `"version": "${version}"`));
patch('backend/server.js', (s) => s.replace(/version:\s*'[^']+'/, `version: '${version}'`));

const changelog = process.argv.slice(3).join(' ').trim();
const manifestPath = path.join(root, 'packaging', '115drive', 'manifest');

function readManifest(file) {
  const fields = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    // 注释行不是字段：跳过，否则重新渲染会把注释也塞进 "key = value" 布局里。
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    const at = line.indexOf('=');
    if (at <= 0) continue;
    fields.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return fields;
}

function renderManifest(fields) {
  const width = Math.max(...[...fields.keys()].map((k) => k.length)) + 1;
  return [...fields.entries()].map(([key, value]) => `${key.padEnd(width)} = ${value}`).join('\n') + '\n';
}

const fields = readManifest(manifestPath);
fields.set('version', version);
if (changelog) fields.set('changelog', `${version} ${changelog}`);
fs.writeFileSync(manifestPath, renderManifest(fields), 'utf8');

console.log(`[bump] version -> ${version}`);
