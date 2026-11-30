'use strict';

/**
 * 垃圾清理：用文件名/后缀/体积规则，在本地索引里筛候选文件。
 *
 * 全部是纯函数，方便单测；真正的删除在 routes 里通过 115 的删除接口完成。
 */

const MB = 1024 * 1024;

// 规则字段：
//   id        规则标识
//   title     名称
//   desc      说明
//   risk      low | medium | high（high 默认不勾选）
//   keywords  文件名包含任一词即命中（大小写不敏感）
//   extensions 后缀命中（带点，大小写不敏感）
//   maxSize   仅当体积小于该值时命中（字节）
//   sizeEquals 仅当体积等于该值时命中（用于 0 字节）
//   builtin   是否内置规则
const BUILTIN_RULES = [
  {
    id: 'zero',
    title: '空文件（0 字节）',
    desc: '下载失败或占位留下的空壳，删掉不影响任何内容。',
    risk: 'low',
    keywords: [],
    extensions: [],
    sizeEquals: 0,
    builtin: true,
  },
  {
    id: 'system',
    title: '系统与缩略图缓存',
    desc: 'Thumbs.db、.DS_Store、desktop.ini 等系统自动生成的文件。',
    risk: 'low',
    keywords: ['thumbs.db', '.ds_store', 'desktop.ini', 'ehthumbs.db', '.thumbs', 'icon\r'],
    extensions: [],
    builtin: true,
  },
  {
    id: 'temp',
    title: '临时与备份文件',
    desc: '.tmp/.bak/.old/下载中断产物，通常是复制或下载留下的。',
    risk: 'low',
    keywords: ['~$', '!ut'],
    extensions: ['.tmp', '.temp', '.bak', '.old', '.crdownload', '.partial', '.part'],
    builtin: true,
  },
  {
    id: 'web-text',
    title: '小型网页与文本',
    desc: '网页存档、网址快捷方式、说明文本，一般是浏览网站时留下的。',
    risk: 'medium',
    maxSize: 5 * MB,
    keywords: ['.htm', '.html', '.mht', '.txt', '.url', '.website', '.webloc'],
    extensions: [],
    builtin: true,
  },
  {
    id: 'promo',
    title: '推广与引流文案',
    desc: '影片/资源里附带的广告、最新网址、加群等文案。',
    risk: 'medium',
    keywords: [
      '最新地址', '最新网址', '论坛地址', '永久地址', '地址发布', '扫码安装', '扫码下载',
      '免费牌照', '澳门赌场', '皇冠赌场', '免费18禁手游', '免费黄游手游', '在线影城',
      '秀场小视频', '裸秀主播', '免费看', '第一会所宣传', 'SIS影视联盟', '最新位址获取',
      '社区最新情报', '聚合全网H直播', '收藏不迷路', '更多资源', '必看说明', '复制到浏览器',
      '广告', '推广', '加群', '公众号', '发布页',
    ],
    extensions: [],
    builtin: true,
  },
  {
    id: 'promo-wide',
    title: '广泛推广关键词（谨慎）',
    desc: '覆盖更广，但也容易误伤正常文件；建议先只扫描、逐条确认。',
    risk: 'high',
    keywords: [
      '#瑜瑾文宣', '美女裸聊', '秀场视频', '澳门赌场', '皇冠赌场', '影视联盟', '2048社区',
      '1024社区', '会所宣传', '扫码安装', '社区关注', '免费牌照', '找回家', '防屏蔽', '封段00',
      'Free Adult Movie', '奔跑宝马', '美女荷官', '凤凰娱乐', '观看指南', '女神在线', '更多无水印',
      '免费在线', '国产精品', '免费原创版', '独家资源', '成人光盘', '最新AV', 'FDZone', '发布器',
      'QR-1024', '在运等你', '激情裸聊', '看妹不用等', '真人裸聊', 'zz.jpg', 'X8B9.COM.gif',
      '第一会所宣传', 'SIS影视联盟', '淘精铜', '激情咖啡', '手机影城', '免费手机看片', 'U视娱乐',
      '加微信', '我爱看手机版', '平台正式上线',
    ],
    extensions: [],
    builtin: true,
  },
];

const RISKS = new Set(['low', 'medium', 'high']);

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeRule(raw, index) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().slice(0, 40) || `rule-${index + 1}`;
  const title = String(raw.title || '').trim().slice(0, 40);
  if (!title) return null;
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 200)
    : String(raw.keywords || '')
        .split(/[\n,，]/)
        .map((k) => k.trim())
        .filter(Boolean)
        .slice(0, 200);
  const extensions = Array.isArray(raw.extensions)
    ? raw.extensions.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean).slice(0, 100)
    : [];
  const maxSize = toNumber(raw.maxSize, 0);
  const sizeEquals = raw.sizeEquals === null || raw.sizeEquals === undefined ? null : toNumber(raw.sizeEquals, null);
  return {
    id,
    title,
    desc: String(raw.desc || '').slice(0, 200),
    risk: RISKS.has(raw.risk) ? raw.risk : 'medium',
    keywords,
    extensions,
    maxSize: Number.isFinite(maxSize) && maxSize > 0 ? Math.trunc(maxSize) : 0,
    sizeEquals: Number.isFinite(sizeEquals) ? Math.trunc(sizeEquals) : null,
    builtin: Boolean(raw.builtin),
    enabled: raw.enabled !== false,
  };
}

function normalizeRules(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  list.forEach((raw, i) => {
    const rule = normalizeRule(raw, i);
    if (!rule) return;
    let id = rule.id;
    let n = 1;
    while (seen.has(id)) id = `${rule.id}-${++n}`;
    seen.add(id);
    out.push({ ...rule, id });
    if (out.length >= 30) return;
  });
  return out;
}

function defaultRules() {
  // 「谨慎」类规则默认不勾选，避免第一次扫描就误删
  return normalizeRules(BUILTIN_RULES).map((r) => ({ ...r, builtin: true, enabled: r.risk !== 'high' }));
}

function ruleIds(rules) {
  return (rules || []).map((r) => r.id);
}

function ruleMatches(rule, name, size) {
  if (!rule) return false;
  const lower = String(name || '').toLowerCase();
  const isFile = Number.isFinite(size);

  if (rule.sizeEquals !== null && rule.sizeEquals !== undefined) {
    if (!isFile || Math.trunc(size) !== rule.sizeEquals) return false;
    return true;
  }

  let hit = null;
  for (const keyword of rule.keywords) {
    if (keyword && lower.includes(String(keyword).toLowerCase())) {
      hit = keyword;
      break;
    }
  }
  if (!hit && rule.extensions.length) {
    const dot = lower.lastIndexOf('.');
    const ext = dot >= 0 ? lower.slice(dot) : '';
    if (ext && rule.extensions.includes(ext)) hit = ext;
  }
  if (!hit) return false;
  if (rule.maxSize > 0 && (!isFile || size >= rule.maxSize)) return false;
  return hit;
}

/**
 * @param {Array<{id,name,size,parentId?,path?}>} files 索引里的文件（不含目录）
 * @param {{rules?: Array, limit?: number}} options
 */
function findCandidates(files, options = {}) {
  const rules = Array.isArray(options.rules) ? normalizeRules(options.rules) : defaultRules();
  const enabled = rules.filter((r) => r.enabled !== false);
  const limit = Math.min(5000, Math.max(1, toNumber(options.limit, 500)));

  const candidates = [];
  const byRule = {};
  let truncated = false;
  let wastedBytes = 0;

  for (const file of files || []) {
    if (!file || file.isDir) continue;
    const size = toNumber(file.size, 0);
    for (const rule of enabled) {
      const hit = ruleMatches(rule, file.name, size);
      if (!hit) continue;
      if (candidates.length >= limit) {
        truncated = true;
        break;
      }
      candidates.push({
        id: String(file.id),
        name: String(file.name || ''),
        size,
        parentId: String(file.parentId || '0'),
        path: String(file.path || ''),
        ruleId: rule.id,
        ruleTitle: rule.title,
        hit,
        updatedAt: toNumber(file.updatedAt, 0),
      });
      byRule[rule.id] = (byRule[rule.id] || 0) + 1;
      wastedBytes += size;
      break;
    }
    if (truncated) break;
  }

  return { candidates, byRule, truncated, wastedBytes, total: candidates.length, rules: enabled };
}

/**
 * 规则指纹：规则改了但没重新扫描时，界面要提示「结果可能过期」。
 * 用 FNV-1a 32 位，够短、够稳，不需要加密强度。
 */
function rulesSignature(rules) {
  const payload = normalizeRules(Array.isArray(rules) ? rules : []).map((rule) => [
    rule.id,
    rule.title,
    rule.enabled ? 1 : 0,
    rule.maxSize,
    rule.sizeEquals === null ? '' : rule.sizeEquals,
    rule.keywords.join('|'),
    rule.extensions.join('|'),
  ]);
  const text = JSON.stringify(payload);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

module.exports = {
  BUILTIN_RULES,
  MB,
  defaultRules,
  normalizeRule,
  normalizeRules,
  ruleIds,
  ruleMatches,
  rulesSignature,
  findCandidates,
};
