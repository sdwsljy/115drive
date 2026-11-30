'use strict';

/**
 * Upload pipeline for 115 (upload v4.0):
 *
 *   digest file -> initupload (ec115) -> status 2 = instant (sha1 dedup)
 *                                    -> status 7 = sign_check retry
 *                                    -> status 1 = PUT to Aliyun OSS + callback
 *
 * The OSS step is what actually materialises the file in the user's drive; the
 * callback embedded in the PUT headers tells 115 to move it into the target
 * folder.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { Ec115Cipher } = require('./crypto-ec115');
const { putObject } = require('./oss');
const { request } = require('./http');

const OSS_ENDPOINT = 'cn-shenzhen.oss.aliyuncs.com';
const APP_VERSION = '27.0.5.7';
const MD5_SALT = 'Qclm8MGWUv59TnrR0XPg';
const PREFIX_BYTES = 128 * 1024;

function md5hex(input) {
  return crypto.createHash('md5').update(input).digest('hex');
}

function sha1hex(input) {
  return crypto.createHash('sha1').update(input).digest('hex');
}

function readPrefix(path, bytes) {
  const fd = fs.openSync(path, 'r');
  try {
    const buf = Buffer.alloc(bytes);
    let total = 0;
    // 单次 readSync 可能短读，循环到读满前缀（或文件比前缀短）。
    for (;;) {
      const n = fs.readSync(fd, buf, total, bytes - total, total);
      if (n <= 0) break;
      total += n;
      if (total >= bytes) break;
    }
    return buf.subarray(0, total);
  } finally {
    fs.closeSync(fd);
  }
}

/** Streams the file once and computes size, sha1, md5(b64) and prefix sha1. */
async function digestFile(path) {
  const stat = await fsp.stat(path);
  const sha1 = crypto.createHash('sha1');
  const md5 = crypto.createHash('md5');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(path);
    stream.on('data', (chunk) => {
      sha1.update(chunk);
      md5.update(chunk);
    });
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  const prefix = readPrefix(path, PREFIX_BYTES);
  return {
    size: stat.size,
    sha1: sha1.digest('hex').toUpperCase(),
    md5: md5.digest('base64'),
    preSha1: sha1hex(prefix).toUpperCase(),
  };
}

function signature(userId, userKey, fileId, target) {
  const digest = sha1hex(`${userId}${fileId}${target}0`);
  return sha1hex(`${userKey}${digest}000000`).toUpperCase();
}

function uploadToken(userId, fileId, fileSize, timeStamp, signKey, signVal) {
  const uidMd5 = md5hex(String(userId));
  return md5hex(
    `${MD5_SALT}${fileId}${fileSize}${signKey}${signVal}${userId}${timeStamp}${uidMd5}${APP_VERSION}`
  );
}

class Uploader {
  constructor(api, options = {}) {
    this.api = api;
    this.info = null;
    // 上传成功后回调 (kind, bytes)，用于首页的传输量统计。
    this.onTransfer = typeof options.onTransfer === 'function' ? options.onTransfer : null;
  }

  recordWire(bytes) {
    if (!this.onTransfer) return;
    const size = Number(bytes) || 0;
    if (size <= 0) return;
    try {
      this.onTransfer('upload', size);
    } catch (err) {
      console.error('[115drive] 记录上传流量失败：' + (err && err.message ? err.message : err));
    }
  }

  async getUploadInfo(force = false) {
    const owner = (this.api.cookie && this.api.cookie.UID) || '';
    // 换账号（重新登录）后 userkey 必须重新拉，否则签名全错。
    if (this.info && !force && this.info.owner === owner) return this.info;
    const json = await this.api.call('https://proapi.115.com/app/uploadinfo', { form: {} });
    const userId = json.user_id ?? json.userid ?? 0;
    const userKey = json.userkey || '';
    if (!userKey) throw new Error('uploadinfo: missing userkey (cookie expired?)');
    this.info = {
      owner,
      userId: Number(userId),
      userKey,
      sizeLimit: Number(json.size_limit ?? 0),
      sizeLimitYun: Number(json.size_limit_yun ?? 0),
    };
    this.api.userId = this.info.userId;
    this.api.userKey = this.info.userKey;
    return this.info;
  }

  /**
   * @returns {{status:number, pickCode:string, bucket:string, object:string,
   *            callback:object, signKey:string, signCheck:string}}
   */
  async initUpload({ fileName, fileSize, fileId, dirId, cipher, signKey = '', signVal = '' }) {
    const { userId, userKey } = await this.getUploadInfo();
    const target = `U_1_${dirId}`;
    const form = new URLSearchParams();
    form.set('appid', '0');
    form.set('appversion', APP_VERSION);
    form.set('userid', String(userId));
    form.set('filename', fileName);
    form.set('filesize', String(fileSize));
    form.set('fileid', fileId);
    form.set('target', target);
    form.set('sig', signature(userId, userKey, fileId, target));
    form.set('topupload', 'true');

    const t = Date.now();
    form.set('t', String(t));
    form.set('token', uploadToken(userId, fileId, fileSize, String(t), signKey, signVal));
    if (signKey && signVal) {
      form.set('sign_key', signKey);
      form.set('sign_val', signVal);
    }

    const token = cipher.encodeToken(t);
    const body = cipher.encrypt(Buffer.from(form.toString(), 'utf8'));

    const res = await request(
      `https://uplb.115.com/4.0/initupload.php?k_ec=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        body,
        headers: this.api.headers({
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'Mozilla/5.0 115Browser/27.0.5.7',
        }),
        parseJson: false,
        timeout: 120000,
      }
    );

    const plain = cipher.decrypt(res.raw);
    let json;
    try {
      json = JSON.parse(plain.toString('utf8'));
    } catch {
      throw new Error(`initupload: cannot parse response: ${plain.toString('utf8').slice(0, 200)}`);
    }
    if (json.state === false || (json.statuscode && json.statuscode !== 0 && json.statuscode !== 701)) {
      const detail = json.statusmsg || json.message || json.error || '';
      throw new Error(
        `initupload rejected: ${detail || 'unknown'}${json.statuscode ? ` (code ${json.statuscode})` : ''}`
      );
    }
    return {
      status: Number(json.status),
      pickCode: json.pickcode || '',
      bucket: json.bucket || '',
      object: json.object || '',
      callback: json.callback || null,
      signKey: json.sign_key || '',
      signCheck: json.sign_check || '',
    };
  }

  async verify(dirId, sha1) {
    const files = await this.api.listDir(dirId, { limit: 1150 });
    return files.files.some((f) => f.sha1 && f.sha1.toUpperCase() === sha1.toUpperCase());
  }

  /**
   * @param {object} opts
   * @param {string} opts.path       local file path
   * @param {string} opts.dirId      115 folder id
   * @param {string} [opts.name]     override file name
   * @param {(p:number)=>void} [opts.onProgress]
   */
  async uploadFile({ path, dirId = '0', name, onProgress } = {}) {
    const fileName = name || path.split(/[\\/]/).pop();
    const digest = await digestFile(path);

    let signKey = '';
    let signVal = '';
    let result;
    let attempts = 0;

    for (;;) {
      if (++attempts > 6) throw new Error('upload: too many sign_check retries');
      // 每次 init 都换一把新 ECDH key（Go 参考实现同样在每次 initUpload 内新建
      // cipher）：复用同一 key/iv 加密不同明文属于 CBC IV 复用。
      result = await this.initUpload({
        fileName,
        fileSize: digest.size,
        fileId: digest.sha1,
        dirId,
        cipher: new Ec115Cipher(),
        signKey,
        signVal,
      });
      if (result.status === 7 && result.signCheck) {
        const [startRaw, endRaw] = String(result.signCheck).split('-');
        const start = Number(startRaw);
        const end = Number(endRaw);
        if (!Number.isFinite(start) || !Number.isFinite(end)) break;
        signKey = result.signKey;
        signVal = await this.rangeSha1(path, start, end);
        continue;
      }
      break;
    }

    if (result.status === 2) {
      return {
        rapid: true,
        pickCode: result.pickCode,
        name: fileName,
        size: digest.size,
        sha1: digest.sha1,
      };
    }
    if (result.status !== 1) {
      throw new Error(`initupload returned status ${result.status}`);
    }
    if (!result.bucket || !result.object || !result.callback) {
      throw new Error('initupload: response missing OSS fields');
    }

    let lastSent = 0;
    const ossToken = await this.getOssToken();
    await putObject({
      endpoint: OSS_ENDPOINT,
      bucket: result.bucket,
      object: result.object,
      accessKeyId: ossToken.accessKeyId,
      accessKeySecret: ossToken.accessKeySecret,
      securityToken: ossToken.securityToken,
      contentType: guessContentType(fileName),
      contentLength: digest.size,
      body: withProgress(fs.createReadStream(path), digest.size, (pct, sent, total) => {
        // 只统计真正发出去的字节（重试时重新发的也算，符合“实际发生额”）。
        const now = Number(sent) || 0;
        if (now > lastSent) {
          this.recordWire(now - lastSent);
          lastSent = now;
        }
        if (typeof onProgress === 'function') onProgress(pct, sent, total);
      }),
      callback: result.callback,
      timeoutMs: 30 * 60 * 1000,
    });
    return {
      rapid: false,
      pickCode: result.pickCode,
      name: fileName,
      size: digest.size,
      sha1: digest.sha1,
    };
  }

  async getOssToken() {
    const json = await this.api.call('https://uplb.115.com/3.0/gettoken.php', { headers: { 'User-Agent': 'Mozilla/5.0 115Browser/27.0.5.7' } });
    const accessKeyId = json.AccessKeyID || json.access_key_id || '';
    const accessKeySecret = json.AccessKeySecret || json.access_key_secret || '';
    const securityToken = json.SecurityToken || json.security_token || '';
    if (!accessKeyId || !accessKeySecret || !securityToken) {
      throw new Error('gettoken: incomplete OSS credentials');
    }
    return { accessKeyId, accessKeySecret, securityToken };
  }

  async rangeSha1(path, start, end) {
    // 流式算区间 SHA1：整个文件当区间时不能一次性 Buffer.alloc（会直接吃满内存）。
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha1');
      const stream = fs.createReadStream(path, { start, end }); // end 为闭区间，和 115 的 "start-end" 一致
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(hash.digest('hex').toUpperCase()));
    });
  }
}

function withProgress(stream, total, onProgress) {
  if (typeof onProgress !== 'function') return stream;
  let sent = 0;
  // 用 Transform 计数，避免在 pipe 之前给源流挂 'data' 监听器（会把流置为 flowing）。
  return stream.pipe(
    new Transform({
      transform(chunk, _enc, cb) {
        sent += chunk.length;
        const pct = total ? Math.min(100, Math.round((sent / total) * 100)) : 0;
        onProgress(pct, sent, total);
        cb(null, chunk);
      },
    })
  );
}

function guessContentType(name) {
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map = {
    mp4: 'video/mp4',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    mov: 'video/quicktime',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    flac: 'audio/flac',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    gif: 'image/gif',
    webp: 'image/webp',
    pdf: 'application/pdf',
    zip: 'application/zip',
    txt: 'text/plain',
  };
  return map[ext] || 'application/octet-stream';
}

module.exports = { Uploader, digestFile, signature, uploadToken, OSS_ENDPOINT };
