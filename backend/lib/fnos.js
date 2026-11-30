'use strict';

/**
 * 飞牛 fnOS 开放 API 客户端（后端）。
 *
 * 手册要求这些接口只能由应用服务端通过 unix socket 调用：
 *   POST /api/v1/trimapp   socket: /var/run/trim_open_gateway_apiscope.socket
 *   Authorization: Bearer $TRIM_API_TOKEN
 *
 * token 由系统在启动 cmd/main 时注入，可能随重装/运行环境变化更新，
 * 所以每次调用都从 process.env 读取，绝不落盘、不下发前端。
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const SOCKET_PATH = '/var/run/trim_open_gateway_apiscope.socket';
const APP_NAME = process.env.TRIM_APPNAME || '115drive';
const MAX_BODY = 256 * 1024;

let seq = 0;

/** 系统接口是否可用（本地 Windows 开发环境里一定不可用）。 */
function available() {
  if (process.platform === 'win32') return false;
  if (!process.env.TRIM_API_TOKEN) return false;
  try {
    return fs.existsSync(SOCKET_PATH);
  } catch {
    return false;
  }
}

function unavailableError(what) {
  const err = new Error(`飞牛系统接口不可用，无法${what}（请在 NAS 上的应用内操作）`);
  err.status = 503;
  err.code = 'SYSTEM_API_UNAVAILABLE';
  return err;
}

/**
 * 调用一个后端开放能力。
 * @param {string} req 能力标识，例如 trim.file.getUserAccessibleFolders
 * @param {object} data 该能力的参数
 * @returns {Promise<{code:number,msg:string,data:any}>}
 */
function call(req, data = {}, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!available()) {
      reject(unavailableError(req));
      return;
    }

    const token = process.env.TRIM_API_TOKEN;
    const body = Buffer.from(
      JSON.stringify({
        reqId: `${APP_NAME}-${process.pid}-${Date.now()}-${++seq}`,
        req,
        appName: APP_NAME,
        data,
      }),
      'utf8',
    );

    const reqObj = http.request(
      {
        socketPath: SOCKET_PATH,
        path: '/api/v1/trimapp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(body.length),
          Authorization: `Bearer ${token}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY) {
            res.destroy(new Error('系统接口响应过大'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let payload;
          try {
            payload = JSON.parse(text);
          } catch {
            const err = new Error(`系统接口返回了无法解析的内容（HTTP ${res.statusCode}）`);
            err.status = 502;
            err.code = 'BAD_SYSTEM_RESPONSE';
            reject(err);
            return;
          }
          if (res.statusCode && res.statusCode >= 400) {
            const err = new Error(payload.msg || `系统接口 HTTP ${res.statusCode}`);
            err.status = res.statusCode === 403 ? 403 : 502;
            err.code = payload.code || 'SYSTEM_API_ERROR';
            reject(err);
            return;
          }
          resolve(payload);
        });
        res.on('error', reject);
      },
    );

    reqObj.on('timeout', () => reqObj.destroy(new Error('系统接口调用超时')));
    reqObj.on('error', (err) => {
      const wrapped = new Error(`调用飞牛系统接口失败：${err.message}`);
      wrapped.status = 503;
      wrapped.code = 'SYSTEM_API_UNREACHABLE';
      reject(wrapped);
    });
    reqObj.end(body);
  });
}

/** 当前用户授权给本应用的目录（只返回目录，不含文件授权）。 */
async function getUserAccessibleFolders(uid) {
  const id = Number(uid);
  if (!Number.isFinite(id) || id <= 0) {
    const err = new Error('缺少用户 uid，无法查询授权目录');
    err.status = 400;
    err.code = 'BAD_UID';
    throw err;
  }
  const payload = await call('trim.file.getUserAccessibleFolders', { uid: id });
  const paths = payload && payload.data && payload.data.paths;
  return Array.isArray(paths) ? paths.map((item) => String(item)).filter(Boolean) : [];
}

/** target 是否位于 paths 里某个授权目录之内（或就是它本身）。 */
function isInside(paths, target) {
  const t = path.resolve(String(target || ''));
  return (Array.isArray(paths) ? paths : []).some((item) => {
    const root = path.resolve(String(item || ''));
    return t === root || t.startsWith(root + path.sep);
  });
}

module.exports = {
  SOCKET_PATH,
  APP_NAME,
  available,
  call,
  getUserAccessibleFolders,
  isInside,
};
