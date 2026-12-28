'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_MAX_BYTES } = require('../lib/nasupload');
const { MAX_UPLOAD_BYTES } = require('../lib/routes');

test('单文件上传默认上限：本地与 NAS 均为 115GB', () => {
  const expected = 115 * 1024 * 1024 * 1024;
  assert.equal(DEFAULT_MAX_BYTES, expected);
  assert.equal(MAX_UPLOAD_BYTES, expected);
});
