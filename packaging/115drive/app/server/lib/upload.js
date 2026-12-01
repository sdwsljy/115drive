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

/**
 * 115 的 sign_check 是一个字节区间，形如 "0-1048575"（含两端）。
 * 也见过只给一个数字的写法，那种按「从 0 到该字节」处理。
 * @returns {[number, number]}
 */
function parseSignCheck(value) {
  const text = String(value || '').trim();
  const pair = text.match(/(\d+)\s*-\s*(\d+)/);
  if (pair) return [Number(pair[1]), Number(pair[2])];
  const single = text.match(/^(\d+)$/);
  if (single) return [0, Number(single[1])];
  return [0, -1];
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

function uploadToken(userId, fileId, fileSize, timeStamp, signKey, signVal, appVersion = APP_VERSION) {
  const uidMd5 = md5hex(String(userId));
  return md5hex(
    `${MD5_SALT}${fileId}${fileSize}${signKey}${signVal}${userId}${timeStamp}${uidMd5}${appVersion}`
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

  /**
   * 115 会在 token 里校验 appversion，且要求它和 UA 是同一版本。老代码写死
   * 27.0.5.7（2024 年的版本），现在会被当成过期客户端直接判 token invalid。
   * 这里从官方接口取当前 Windows 客户端版本号，取不到再退回常量。
   */
  async getClientFingerprint() {
    if (this.fingerprint) return this.fingerprint;
    const fallback = { appVersion: APP_VERSION, userAgent: `Mozilla/5.0 115Browser/${APP_VERSION}` };
    try {
      const res = await request('https://appversion.115.com/1/web/1.0/api/chrome', {
        headers: this.api.headers({}),
        parseJson: true,
        timeout: 8000,
      });
      const win = res.json && res.json.data && res.json.data.win;
      const code = win && String(win.version_code || '').trim();
      this.fingerprint = /^\d+(\.\d+)+$/.test(code)
        ? { appVersion: code, userAgent: `Mozilla/5.0 115Browser/${code}` }
        : fallback;
    } catch {
      this.fingerprint = fallback;
    }
    return this.fingerprint;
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
  async initUpload(options = {}) {
    const { timeStamp = null, cipher = null } = options;
    // 115 的 token 里带 appversion，且会校验它属于当前客户端；再把「秒/毫秒」
    // 两种时间戳一起试，四个组合里任意一个过了就行，全失败才把最后一个错误抛出去。
    const prints = [await this.getClientFingerprint()];
    if (prints[0].appVersion !== APP_VERSION) {
      prints.push({ appVersion: APP_VERSION, userAgent: `Mozilla/5.0 115Browser/${APP_VERSION}` });
    }
    const clocks =
      timeStamp === null || timeStamp === undefined ? [Date.now(), Math.floor(Date.now() / 1000)] : [Number(timeStamp)];
    const variants = [];
    for (const print of prints) {
      for (const clock of clocks) variants.push({ ...print, timeStamp: clock });
    }
    let lastError = null;
    const tried = [];
    for (let i = 0; i < variants.length; i += 1) {
      const variant = variants[i];
      tried.push(`${variant.appVersion}@${variant.timeStamp}`);
      try {
        return await this.initUploadOnce({
          ...options,
          appVersion: variant.appVersion,
          userAgent: variant.userAgent,
          timeStamp: variant.timeStamp,
          cipher: i === 0 && cipher ? cipher : new Ec115Cipher(),
        });
      } catch (err) {
        lastError = err;
        const message = String((err && err.message) || err);
        const retriable = i < variants.length - 1 && /token invalid|\(code 400\)/i.test(message);
        if (!retriable) throw err;
      }
    }
    if (lastError && /token invalid|\(code 400\)/i.test(String(lastError.message || ''))) {
      // 四个组合全被拒：说明不是「时间戳/版本写法」的问题，把试过的组合一起报出来。
      lastError.message += ` · tried=[${tried.join(', ')}]`;
    }
    throw lastError;
  }

  async initUploadOnce({
    fileName,
    fileSize,
    fileId,
    dirId,
    cipher,
    signKey = '',
    signVal = '',
    appVersion = APP_VERSION,
    userAgent = '',
    timeStamp = null,
    uidOverride = '',
  }) {
    const { userId, userKey } = await this.getUploadInfo();
    // uid 默认用 uploadinfo 的 user_id；自检时会换几种写法试探（Cookie 里的 UID 可能带 _P1_ 后缀）。
    const uid = String(uidOverride || userId);
    const target = `U_1_${dirId}`;
    const t = timeStamp === null || timeStamp === undefined ? Math.floor(Date.now() / 1000) : Number(timeStamp);
    const uploadTokenValue = uploadToken(uid, fileId, fileSize, String(t), signKey, signVal, appVersion);
    const fields = {
      appid: '0',
      appversion: appVersion,
      fileid: fileId,
      filename: fileName,
      filesize: String(fileSize),
      sig: signature(uid, userKey, fileId, target),
      target,
      t: String(t),
      token: uploadTokenValue,
      topupload: 'true',
      userid: uid,
    };
    if (signKey && signVal) {
      fields.sign_key = signKey;
      fields.sign_val = signVal;
    }
    // 参考实现用 Go 的 url.Values.Encode()，表单按 key 的字母序拼接；
    // 服务端是按「解密后的原始字节」做校验的，顺序得完全一致。
    const form = new URLSearchParams();
    for (const key of Object.keys(fields).sort()) form.set(key, fields[key]);

    const token = cipher.encodeToken(t);
    const body = cipher.encrypt(Buffer.from(form.toString(), 'utf8'));

    const res = await request(
      `https://uplb.115.com/4.0/initupload.php?k_ec=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        body,
        headers: this.api.headers({
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': userAgent || `Mozilla/5.0 115Browser/${appVersion}`,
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
      // 把「token 是怎么算出来的」一并带出来：token 的每个输入都来自这里的参数，
      // 报 400 token invalid 时，一眼能看出 uid / 大小 / 时间戳对不对。
      throw new Error(
        `initupload rejected: ${detail || 'unknown'}${json.statuscode ? ` (code ${json.statuscode})` : ''}` +
          ` · uid=${uid} fileid=${String(fileId).slice(0, 8)}… size=${fileSize} t=${t} ` +
          `token=${uploadTokenValue.slice(0, 8)}… sign=${signKey ? 'yes' : 'no'}`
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
      // 自检时要能看出「哪个组合被 115 接受了」。
      client: { appVersion, userAgent, timeStamp: t },
      // 原样留一份给「秒传自检」用：115 出错时原因只在 statuscode / statusmsg 里。
      raw: {
        status: json.status,
        statuscode: json.statuscode,
        statusmsg: json.statusmsg || json.message || '',
        pickcode: json.pickcode || '',
        errno: json.errno,
      },
    };
  }

  /**
   * 秒传创建文件：只依赖内容 SHA1，不读本地盘。
   *
   * 场景是「快速转存」——主账号上已经有的文件，用辅助账号在它的盘里凭空建一条记录。
   * 115 的秒传按内容去重，内容在池子里就直接返回 pickCode（status 2），一个字节都不传；
   * status 1 = 池子里没有（要真传）；status 7 = 要求校验区间 SHA1（我们没有本地文件，
   * 只能当未命中，交给调用方回退）。
   *
   * @returns {Promise<{ok: boolean, status: number, pickCode?: string, reason?: string}>}
   */
  async rapidAdd({ fileName, fileSize, sha1, dirId, fetchRange = null, attempts = 3 } = {}) {
    if (!fileName) throw new Error('rapidAdd: 缺少文件名');
    const fileId = String(sha1 || '').toUpperCase();
    if (!fileId) return { ok: false, status: 0, reason: 'no_sha1' };
    const size = Number(fileSize) || 0;
    let lastError = null;
    const max = Math.max(1, Number(attempts) || 1);
    for (let attempt = 0; attempt < max; attempt += 1) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 400 * attempt));
      try {
        let result = await this.initUpload({
          fileName,
          fileSize: size,
          fileId,
          dirId,
          cipher: new Ec115Cipher(),
        });
        // status 6/7/8 是「二次校验」：115 给出 sign_key 和一段字节区间，
        // 要读到那段真实字节算大写 SHA1 当 sign_val 再提交一次才认。
        // 转存场景里文件不在本地，所以由调用方提供 fetchRange 去主账号拉这几 MB。
        let round = 0;
        while (
          [6, 7, 8].includes(Number(result.status)) &&
          result.signKey &&
          result.signCheck &&
          typeof fetchRange === 'function' &&
          round < 3
        ) {
          round += 1;
          const [start, end] = parseSignCheck(result.signCheck);
          if (!(end >= start)) break;
          const chunk = await fetchRange(start, end);
          if (!chunk || !chunk.length) break;
          const signVal = crypto.createHash('sha1').update(chunk).digest('hex').toUpperCase();
          result = await this.initUpload({
            fileName,
            fileSize: size,
            fileId,
            dirId,
            signKey: result.signKey,
            signVal,
            cipher: new Ec115Cipher(),
          });
        }
        if (result.status === 2) {
          return {
            ok: true,
            status: 2,
            pickCode: result.pickCode,
            name: fileName,
            size,
            sha1: fileId,
            signRound: round,
            client: result.client,
            raw: result.raw,
          };
        }
        return {
          ok: false,
          status: result.status,
          reason: result.status === 7 || result.status === 6 || result.status === 8 ? 'sign_check' : 'not_deduped',
          raw: result.raw,
        };
      } catch (err) {
        lastError = err;
        // 辅助账号的登录态失效（拉不到 uploadinfo/userkey）没法靠重试解决，
        // 直接给调用方一个能翻译成人话的原因。
        if (/userkey|uploadinfo|请重新登录|登录超时|未登录/i.test(String((err && err.message) || ''))) {
          return { ok: false, status: 0, reason: 'login', error: err && err.message ? err.message : String(err) };
        }
      }
    }
    throw lastError || new Error('rapidAdd: 未知失败');
  }

  /**
   * token 自检：用「肯定不存在的内容」做一次 initupload。
   *
   * 只验证 115 认不认我们的 token / sig / uid，不建任何文件：
   * 内容哈希全 0、大小 1 字节，池子里不可能有 → token 正常时回 status 1（未命中）或 7（要求校验）。
   * 回 400 token invalid 就说明 token 的输入和 115 的认知不一致（uid 串号 / 时间偏差 / appver）。
   *
   * @returns {Promise<object>} 诊断信息，绝不抛错
   */
  async probeToken({ dirId = '0', fileId = '', fileSize = 0 } = {}) {
    const cookieUid = String((this.api && this.api.cookie && this.api.cookie.UID) || '');
    let info = null;
    try {
      info = await this.getUploadInfo();
    } catch (err) {
      return {
        ok: false,
        stage: 'uploadinfo',
        statuscode: 0,
        statusmsg: String((err && err.message) || err),
        userId: 0,
        cookieUid,
        userkeyLength: 0,
      };
    }
    // 优先用真实内容做探针：115 对「全 0 哈希 + 1 字节」这种明显假的内容可能
    // 直接回 400，那会伪装成 token 有问题。没有真实内容时才退化成合成探针。
    const real = Boolean(fileId) && Number(fileSize) > 0;
    const probeFileId = real ? String(fileId).toUpperCase() : '0'.repeat(40);
    const probeSize = real ? Number(fileSize) : 1;
    const base = {
      userId: info.userId,
      cookieUid,
      userkeyLength: String(info.userKey || '').length,
      uidMatch: !cookieUid || String(info.userId) === cookieUid,
      synthetic: !real,
    };
    try {
      const result = await this.initUpload({
        fileName: real ? 'probe.mkv' : '.115drive-probe',
        fileSize: probeSize,
        fileId: probeFileId,
        dirId,
        cipher: new Ec115Cipher(),
      });
      return { ok: true, stage: 'initupload', status: result.status, statuscode: result.raw && result.raw.statuscode, statusmsg: result.raw && result.raw.statusmsg, ...base };
    } catch (err) {
      const message = String((err && err.message) || err);
      const m = /\(code (\d+)\)/.exec(message);
      return {
        ok: false,
        stage: 'initupload',
        statuscode: m ? Number(m[1]) : 0,
        statusmsg: message,
        ...base,
      };
    }
  }

  /**
   * 与 115 对时：读一次 web 接口响应头里的 `Date`，算本机时钟偏差（毫秒）。
   *
   * token 里带时间戳（115 目前认秒级，见 initUpload 的兜底），本机时间跑偏会让
   * initupload 直接判 token invalid，所以先把「是不是时间的问题」排除掉。
   *
   * @returns {Promise<{skewMs:number, serverDate:string}|null>} 拿不到时返回 null，绝不抛错
   */
  async serverSkewMs() {
    try {
      const res = await request('https://webapi.115.com/files?cid=0&limit=1&offset=0', {
        method: 'GET',
        headers: this.api.headers({}),
        parseJson: false,
        timeout: 15000,
      });
      const header = res && res.headers && (res.headers.date || res.headers.Date);
      if (!header) return null;
      const server = Date.parse(header);
      if (!Number.isFinite(server)) return null;
      return { skewMs: server - Date.now(), serverDate: header };
    } catch {
      return null;
    }
  }

  /**
   * token 组合试探：真实内容 + 几种可能的写法，看 115 认哪一种。
   *
   * 只用「一个已有的文件（fileId/fileSize）」发 initupload，不会上传任何字节；
   * 命中会返回 status 1/7（未命中），全部 400 就说明是 115 侧或时间的问题。
   *
   * @returns {Promise<object>} 每个组合的结果，绝不抛错
   */
  async probeTokenMatrix({ fileId, fileSize, fileName = 'probe.mkv', dirId = '0' } = {}) {
    const info = await this.getUploadInfo();
    const cookieUid = String((this.api && this.api.cookie && this.api.cookie.UID) || '');
    const now = Date.now();
    const uids = [{ label: 'uploadinfo.uid', value: String(info.userId) }];
    if (cookieUid && cookieUid !== String(info.userId)) {
      uids.push({ label: 'Cookie.UID', value: cookieUid });
    }
    const clocks = [
      { label: '秒', value: Math.floor(now / 1000) },
      { label: '毫秒', value: now },
    ];
    const apps = [APP_VERSION];
    const results = [];
    for (const uid of uids) {
      for (const clock of clocks) {
        for (const app of apps) {
          const item = { uid: uid.label, clock: clock.label, app };
          try {
            const r = await this.initUpload({
              fileName,
              fileSize: Number(fileSize) || 1,
              fileId: String(fileId || '0'.repeat(40)),
              dirId,
              cipher: new Ec115Cipher(),
              appVersion: app,
              timeStamp: clock.value,
              uidOverride: uid.value,
            });
            item.ok = true;
            item.status = r.status;
            results.push(item);
            // 认了就停：再试下去只是多打接口。
            return { userId: info.userId, cookieUid, userkeyLength: String(info.userKey || '').length, results };
          } catch (err) {
            item.ok = false;
            item.message = String((err && err.message) || err).slice(0, 120);
            results.push(item);
          }
        }
      }
    }
    return { userId: info.userId, cookieUid, userkeyLength: String(info.userKey || '').length, results };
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

module.exports = { Uploader, digestFile, signature, uploadToken, parseSignCheck, OSS_ENDPOINT };
