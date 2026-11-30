'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  defaultRules,
  findCandidates,
  normalizeRules,
  ruleMatches,
  rulesSignature,
} = require('../lib/junk');

const MB = 1024 * 1024;

// 对应 routes.test.js 里的索引夹具
const FILES = [
  { id: 'j1', name: 'Thumbs.db', size: 2048, isDir: false, path: '电影' },
  { id: 'j2', name: '空文件', size: 0, isDir: false, path: '电影' },
  { id: 'j3', name: '正片.mkv', size: 800 * MB, isDir: false, path: '电影' },
  { id: 'j4', name: '最新地址.txt', size: 512, isDir: false, path: '电影' },
  { id: 'j9', name: '电影', size: 0, isDir: true, path: '全部文件' },
];

function ids(result) {
  return result.candidates.map((file) => file.id).sort();
}

test('内置规则齐全，谨慎类默认不启用', () => {
  const rules = defaultRules();
  assert.deepEqual(rules.map((r) => r.id), ['zero', 'system', 'temp', 'web-text', 'promo', 'promo-wide']);
  assert.equal(rules.find((r) => r.id === 'promo-wide').enabled, false);
  assert.equal(rules.find((r) => r.id === 'zero').enabled, true);
  for (const rule of rules) assert.ok(rule.title, `${rule.id} 需要标题`);
});

test('默认规则命中：系统缓存 / 空文件 / 网页文本，目录不入选', () => {
  const result = findCandidates(FILES);
  assert.deepEqual(ids(result), ['j1', 'j2', 'j4']);
  assert.equal(result.byRule.system, 1);
  assert.equal(result.byRule.zero, 1);
  assert.equal(result.byRule['web-text'], 1);
  assert.equal(result.wastedBytes, 2048 + 512);
  assert.ok(!ids(result).includes('j9'));
});

test('体积上限生效：超过 5MB 的 .txt 不算「小型网页与文本」', () => {
  const rule = defaultRules().find((r) => r.id === 'web-text');
  assert.ok(ruleMatches(rule, 'note.txt', 1024));
  assert.equal(ruleMatches(rule, 'note.txt', 6 * MB), false);
  assert.equal(ruleMatches(rule, 'note.mkv', 1024), false, '后缀不在规则里');
});

test('关键词大小写不敏感，命中依据回传命中的词', () => {
  const rule = { id: 'x', title: 'x', keywords: ['最新地址'], extensions: [], maxSize: 0, sizeEquals: null, risk: 'low' };
  assert.equal(ruleMatches(rule, '最新地址.txt', 100), '最新地址');
  const upper = { ...rule, keywords: ['Thumbs.DB'] };
  assert.equal(ruleMatches(upper, 'thumbs.db', 10), 'Thumbs.DB');
});

test('sizeEquals 优先：0 字节规则不看关键词', () => {
  const zero = defaultRules().find((r) => r.id === 'zero');
  assert.ok(ruleMatches(zero, '随便什么.mkv', 0));
  assert.equal(ruleMatches(zero, '随便什么.mkv', 1), false);
  assert.equal(ruleMatches(zero, '空文件夹', undefined), false, '没有体积信息时不命中');
});

test('禁用规则不参与扫描，自定义规则可按后缀命中', () => {
  const rules = defaultRules().map((r) => (r.id === 'web-text' ? { ...r, enabled: false } : r));
  rules.push({ id: 'custom-mkv', title: '正片', keywords: [], extensions: ['.mkv'], risk: 'medium', enabled: true });
  const result = findCandidates(FILES, { rules });
  // j4 仍会被「推广与引流文案」的「最新地址」命中——说明规则之间是独立的
  assert.deepEqual(ids(result), ['j1', 'j2', 'j3', 'j4']);
  assert.equal(result.candidates.find((f) => f.id === 'j3').ruleId, 'custom-mkv');
  assert.equal(result.candidates.find((f) => f.id === 'j4').ruleId, 'promo');
});

test('normalizeRules 去重 id、丢弃无名规则、限制关键词数量', () => {
  const veryLong = Array.from({ length: 260 }, (_, i) => `kw${i}`);
  const list = normalizeRules([
    { id: 'dup', title: 'A', keywords: veryLong },
    { id: 'dup', title: 'B', keywords: ['x'] },
    { title: '' },
    null,
  ]);
  assert.equal(list.length, 2);
  assert.notEqual(list[0].id, list[1].id);
  assert.equal(list[0].keywords.length, 200);
  assert.equal(list[0].builtin, false);
  assert.equal(list[0].enabled, true);
});

test('规则改用指纹识别：改关键词/开关都会变指纹', () => {
  const base = defaultRules();
  const sig = rulesSignature(base);
  const keywordChanged = base.map((r) => (r.id === 'zero' ? { ...r, title: '空文件（改名）' } : r));
  const disabled = base.map((r) => (r.id === 'temp' ? { ...r, enabled: false } : r));
  assert.equal(sig, rulesSignature(defaultRules()), '同一份规则指纹稳定');
  assert.notEqual(sig, rulesSignature(keywordChanged));
  assert.notEqual(sig, rulesSignature(disabled));
});
