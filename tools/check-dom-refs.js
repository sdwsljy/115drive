// 一次性检查：app.js 里用到的 #id 是否都在 index.html 或自身模板字符串里定义。
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'web', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');

const defined = new Set();
for (const m of html.matchAll(/id="([^"]+)"/g)) defined.add(m[1]);
for (const m of js.matchAll(/id="([^"]+)"/g)) defined.add(m[1]);
// `$('#x')` / `$$('#x ...')`
const used = new Set();
for (const m of js.matchAll(/\$\$?\(\s*'#([A-Za-z0-9_-]+)/g)) used.add(m[1]);

const missing = [...used].filter((id) => !defined.has(id));
console.log('defined ids:', defined.size, 'used ids:', used.size);
console.log(missing.length ? `MISSING: ${missing.join(', ')}` : 'OK: all referenced ids exist');

// data-* 属性：app.js 里绑定/读取的 dataset 键是否都在模板里出现
const datasetKeys = new Set([...js.matchAll(/dataset\.([A-Za-z0-9]+)/g)].map((m) => m[1]));
const attrNames = new Set([...js.matchAll(/data-([a-z0-9-]+)=/g)].map((m) => m[1]));
const missingAttrs = [...datasetKeys].filter((k) => !attrNames.has(k) && !['id', 'view', 'action'].includes(k));
console.log('dataset keys:', [...datasetKeys].join(','), '| attrs:', [...attrNames].join(','));
console.log(missingAttrs.length ? `DATASET not in markup: ${missingAttrs.join(', ')}` : 'OK: dataset keys covered');
