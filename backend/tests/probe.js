'use strict';

/**
 * Probe the live 115 endpoints with a real cookie. Run this on a machine that
 * can reach 115 and pass the cookie from the browser (F12 -> Network -> any
 * request to 115.com -> Cookie header):
 *
 *   set COOKIE=UID=...; CID=...; SEID=...; KID=...
 *   node tests/probe.js
 *
 * Every step prints either a short summary or the raw error, so a failing
 * endpoint is easy to identify after 115 changes something.
 */
const { Api115 } = require('../lib/api115');

const COOKIE = process.env.COOKIE || process.argv[2] || '';

function parseCookie(text) {
  const out = {};
  for (const part of String(text).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (['UID', 'CID', 'SEID', 'KID'].includes(key)) out[key] = part.slice(idx + 1).trim();
  }
  return out;
}

async function step(name, fn) {
  process.stdout.write(`- ${name} ... `);
  try {
    const result = await fn();
    console.log('ok');
    return result;
  } catch (err) {
    console.log(`FAILED: ${err.message}`);
    if (err.code) console.log(`    code=${err.code}`);
    return null;
  }
}

async function main() {
  const cookie = parseCookie(COOKIE);
  if (!cookie.UID || !cookie.CID || !cookie.SEID) {
    console.error('missing cookie: set COOKIE="UID=..; CID=..; SEID=..; KID=.."');
    process.exit(2);
  }
  const api = new Api115({ cookie });
  console.log(`cookie UID=${cookie.UID} CID=${cookie.CID.slice(0, 6)}… SEID=${cookie.SEID.slice(0, 6)}… KID=${cookie.KID ? 'yes' : 'no'}`);

  const logged = await step('status check', () => api.checkLogin());
  if (!logged) {
    console.error('cookie rejected by 115, aborting');
    process.exit(1);
  }

  const user = await step('user info', () => api.getUser());
  if (user) console.log(`    ${user.userName} (id ${user.userId})`);

  const space = await step('space info', () => api.getSpace());
  if (space) console.log(`    total ${space.totalText} remain ${space.remainText}`);

  const listing = await step('list root', () => api.listDir('0', { limit: 5 }));
  if (listing) console.log(`    total ${listing.total}, first: ${(listing.files || []).slice(0, 3).map((f) => f.name).join(' | ')}`);

  const file = (listing?.files || []).find((f) => !f.isDir);
  if (file) {
    const link = await step(`download url (${file.name})`, () => api.downloadUrl(file.pickCode));
    if (link) console.log(`    ${String(link).slice(0, 90)}…`);
  } else {
    console.log('- download url ... SKIPPED (no file in root)');
  }

  const offline = await step('offline list', () => api.listOffline(1));
  if (offline) console.log(`    tasks ${(offline.tasks || []).length}`);

  await step('upload info (userkey)', async () => {
    const { Uploader } = require('../lib/upload');
    const uploader = new Uploader(api);
    const info = await uploader.getUploadInfo();
    console.log(`    user_id ${info.userId} size_limit ${info.sizeLimit}`);
    return info;
  });
}

main().catch((err) => {
  console.error('probe crashed:', err);
  process.exit(1);
});
