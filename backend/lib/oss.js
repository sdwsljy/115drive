'use strict';

/**
 * Minimal Aliyun OSS client (V1 signature, single PUT).
 *
 * 115 hands out short lived STS credentials plus an object key; the file lands
 * in 115's bucket only after OSS invokes the callback embedded in the request
 * headers. Single PUT covers files up to 5 GB which is plenty for a NAS UI;
 * multipart can be added later if needed.
 */
const crypto = require('node:crypto');
const https = require('node:https');
const { URL } = require('node:url');

function encodeObjectKey(object) {
  return object
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function canonicalizedHeaders(headers) {
  return Object.keys(headers)
    .filter((k) => k.toLowerCase().startsWith('x-oss-'))
    .map((k) => [k.toLowerCase(), String(headers[k]).trim()])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}:${v}\n`)
    .join('');
}

function sign({ method, contentType, date, headers, bucket, object, accessKeySecret }) {
  const stringToSign = [
    method,
    '',
    contentType,
    date,
    canonicalizedHeaders(headers) + `/${bucket}/${object}`,
  ].join('\n');
  return crypto.createHmac('sha1', accessKeySecret).update(stringToSign).digest('base64');
}

/**
 * @param {object} opts
 * @param {string} opts.endpoint      e.g. "oss-cn-shenzhen.aliyuncs.com"
 * @param {string} opts.bucket
 * @param {string} opts.object
 * @param {string} opts.accessKeyId
 * @param {string} opts.accessKeySecret
 * @param {string} [opts.securityToken]
 * @param {string} [opts.contentType]
 * @param {number} opts.contentLength
 * @param {import('stream').Readable|Buffer} opts.body
 * @param {object} [opts.callback]    { callback, callback_var } (raw, not base64)
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{statusCode:number, headers:object, body:string}>}
 */
function putObject(opts) {
  const {
    endpoint,
    bucket,
    object,
    accessKeyId,
    accessKeySecret,
    securityToken,
    contentType = 'application/octet-stream',
    contentLength,
    body,
    callback,
    timeoutMs = 15 * 60 * 1000,
  } = opts;

  // Aliyun OSS uses virtual hosted style: the bucket is part of the host name,
  // while StringToSign keeps "/<bucket>/<object>" as its canonical resource.
  const host = `${bucket}.${endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
  const path = `/${encodeObjectKey(object)}`;
  const date = new Date().toUTCString();

  const headers = {
    'Content-Type': contentType,
    'Content-Length': String(contentLength),
    Date: date,
    'User-Agent': 'aliyun-sdk-android/2.9.1',
    'x-oss-security-token': securityToken || '',
    'x-oss-callback': callback ? Buffer.from(callback.callback, 'utf8').toString('base64') : '',
    'x-oss-callback-var': callback ? Buffer.from(callback.callback_var || '', 'utf8').toString('base64') : '',
  };
  if (!securityToken) delete headers['x-oss-security-token'];
  if (!callback) {
    delete headers['x-oss-callback'];
    delete headers['x-oss-callback-var'];
  }

  const authorization = sign({
    method: 'PUT',
    contentType,
    date,
    headers,
    bucket,
    object,
    accessKeySecret,
  });
  headers.Authorization = `OSS ${accessKeyId}:${authorization}`;

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        method: 'PUT',
        host,
        path,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, headers: res.headers, body: text });
          } else {
            const err = new Error(`OSS PUT failed: HTTP ${res.statusCode} ${text.slice(0, 500)}`);
            err.statusCode = res.statusCode;
            err.body = text;
            reject(err);
          }
        });
      }
    );

    req.on('timeout', () => req.destroy(new Error('OSS PUT timeout')));
    req.on('error', reject);

    if (Buffer.isBuffer(body)) {
      req.end(body);
    } else {
      body.on('error', (err) => {
        req.destroy(err);
      });
      body.pipe(req);
    }
  });
}

module.exports = { putObject };
