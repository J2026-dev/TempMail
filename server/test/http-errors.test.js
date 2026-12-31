import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import express from 'express';
import multer from 'multer';
import { z } from 'zod';
import { ApiError } from '../src/http.js';
import { httpErrorHandler } from '../src/http-errors.js';

function assertResponse(error, status, code, message, req = { method: 'POST' }) {
  let response;
  httpErrorHandler(error, req, {
    status(actualStatus) {
      assert.equal(actualStatus, status);
      return this;
    },
    json(payload) { response = payload; }
  }, () => assert.fail('the error should be handled here'));
  assert.deepEqual(response, { ok: false, error: { code, message } });
}

function parseBody(middleware, body, type, headers = {}) {
  const buffer = Buffer.from(body);
  const req = Object.assign(Readable.from([buffer]), {
    method: 'POST',
    headers: { 'content-type': type, 'content-length': String(buffer.length), ...headers }
  });
  return new Promise(resolve => middleware(req, {}, resolve));
}

test('JSON and form parsers return stable errors for synthetic request bodies', async () => {
  const json = express.json({ limit: '64b' });
  const form = express.urlencoded({ extended: false, parameterLimit: 1 });
  const cases = [
    [json, '{"example":"synthetic-body-value"', 'application/json', {},
      400, 'invalid_request_body', '请求体格式无效'],
    [json, JSON.stringify({ example: 'x'.repeat(64) }), 'application/json', {},
      413, 'request_too_large', '请求体超过大小限制'],
    [json, '{}', 'application/json; charset=example-charset', {},
      415, 'unsupported_charset', '不支持该请求字符集'],
    [json, '{}', 'application/json', { 'content-encoding': 'example-encoding' },
      415, 'unsupported_encoding', '不支持该请求内容编码'],
    [json, 'synthetic-body-value', 'application/json', { 'content-encoding': 'gzip' },
      400, 'invalid_request_body', '请求体格式无效'],
    [form, 'first=one&second=two', 'application/x-www-form-urlencoded', {},
      413, 'too_many_parameters', '请求参数数量超过限制']
  ];
  for (const [middleware, body, type, headers, status, code, message] of cases) {
    const error = await parseBody(middleware, body, type, headers);
    assert.ok(error);
    assertResponse(error, status, code, message);
  }
});

test('request reads and route parameter decoding use fixed messages', () => {
  for (const [type, code, message] of [
    ['request.aborted', 'request_aborted', '请求已中断'],
    ['request.size.invalid', 'invalid_request_size', '请求体长度无效']
  ]) {
    const error = Object.assign(new Error('synthetic body'), { type, status: 400, body: 'synthetic body' });
    assertResponse(error, 400, code, message);
  }
  const error = Object.assign(new URIError('synthetic path parameter'), { status: 400, statusCode: 400 });
  assertResponse(error, 400, 'invalid_path', '请求路径编码无效');
});

test('upload limits and invalid database identifiers retain their API contract', async () => {
  for (const [multerCode, status, code, message] of [
    ['LIMIT_FILE_SIZE', 413, 'file_too_large', '上传文件超过大小限制'],
    ['LIMIT_FIELD_VALUE', 413, 'field_too_large', '上传表单字段超过大小限制'],
    ...['LIMIT_FILE_COUNT', 'LIMIT_UNEXPECTED_FILE', 'LIMIT_FIELD_COUNT', 'LIMIT_PART_COUNT'].map(
      code => [code, 400, 'invalid_upload', '上传文件数量、字段或分段过多']
    )
  ]) {
    assertResponse(new multer.MulterError(multerCode, 'example field', 'example file'), status, code, message);
  }
  const multipartError = await parseBody(multer().none(), 'example form', 'multipart/form-data');
  assert.ok(multipartError);
  assertResponse(multipartError, 400, 'invalid_upload', '上传表单格式无效');
  const unsupported = await parseBody(multer().none(), 'example form', 'multipart/mixed; boundary=example-boundary');
  assert.ok(unsupported);
  assertResponse(unsupported, 415, 'unsupported_media_type', '不支持该上传内容类型');
  const dbError = Object.assign(new Error('synthetic database error'), { code: '22P02', detail: 'example identifier' });
  assertResponse(dbError, 400, 'invalid_id', '编号格式无效');
  for (const constraint of ['mailboxes_address_lower_idx', 'aliases_address_lower_idx', 'address_claims_pkey']) {
    assertResponse({ code: '23505', constraint, detail: 'synthetic address' }, 409, 'mailbox_exists', '该邮箱地址已被使用');
  }
});

test('Zod returns known hints without input values, field names or arbitrary messages', () => {
  const knownMessage = '开始日期不能晚于结束日期';
  const dateRange = z.object({ from: z.string(), to: z.string() }).refine(
    input => input.from <= input.to, { message: knownMessage, path: ['to'] }
  );
  const cases = [
    [dateRange, { from: '2026-12-31', to: '2026-12-01' }, knownMessage],
    [z.email(), 'synthetic-value', '邮箱地址格式无效'],
    [z.strictObject({}), { 'synthetic-field': 'synthetic-value' }, '请求包含不支持的字段'],
    [z.string().refine(() => false, { error: 'synthetic custom text' }), 'synthetic-value', '请求参数无效']
  ];
  for (const [schema, input, message] of cases) {
    const result = schema.safeParse(input);
    assert.equal(result.success, false);
    assertResponse(result.error, 400, 'validation_failed', message);
  }
});

test('public app errors retain their codes and statuses while integration messages are fixed', t => {
  const logger = t.mock.method(console, 'error', () => {});
  const locked = new ApiError(403, '请先解锁站点', 'site_locked', { sample: 'synthetic detail' });
  assertResponse(locked, 403, 'site_locked', '请先解锁站点');
  assertResponse(new ApiError(409, '域名已存在', 'domain_exists'), 409, 'domain_exists', '域名已存在');
  assertResponse(new ApiError(401, 'synthetic provider response', 'ai_upstream_error'),
    401, 'ai_upstream_error', 'AI API Key 错误或鉴权失败');
  assertResponse(new ApiError(502, 'synthetic WebDAV response', 'webdav_test_failed'),
    502, 'webdav_test_failed', 'WebDAV 连接失败');
  assertResponse(new ApiError(503, '发信额度配置无效', 'invalid_outbound_limits'),
    503, 'invalid_outbound_limits', '发信额度配置无效');
  const maintenance = Object.assign(new Error('synthetic maintenance details'), { status: 503, code: 'restore_maintenance' });
  assertResponse(maintenance, 503, 'restore_maintenance', '数据库维护中，请稍后重试');
  assert.deepEqual(logger.mock.calls.map(call => call.arguments[1].code), [
    'webdav_test_failed', 'invalid_outbound_limits', 'restore_maintenance'
  ]);
});

test('HTTP error statuses are validated independently of raw exception text', t => {
  t.mock.method(console, 'error', () => {});
  for (const status of [200, 399, 600, 499.5, Infinity, true, '0x190', 'not a status']) {
    assertResponse({ status, message: 'synthetic text' }, 500, 'internal_error', '服务器内部错误');
  }
  assertResponse(null, 500, 'internal_error', '服务器内部错误');
  assertResponse({ status: 200, statusCode: '422', code: 'example_code', expose: true, message: 'synthetic text' },
    422, 'request_error', '请求失败');
  assertResponse({ status: 499, statusCode: 500 }, 499, 'request_error', '请求失败');
  assertResponse({ status: 599 }, 599, 'internal_error', '服务器内部错误');
});

test('5xx logs are limited to fixed diagnostics and committed responses are closed safely', t => {
  const logger = t.mock.method(console, 'error', () => {});
  const req = {
    method: 'GET', originalUrl: '/api/messages/example-user?token=synthetic-query',
    headers: { authorization: 'synthetic-header' }, body: { password: 'synthetic-body' }
  };
  const dbError = Object.assign(new Error('synthetic database exception'), {
    code: '23505', detail: 'synthetic database detail', cause: new Error('synthetic root cause')
  });
  assertResponse(dbError, 500, 'internal_error', '服务器内部错误', req);
  const error = new ApiError(502, 'synthetic upstream response', 'synthetic_external_code');
  assertResponse(error, 502, 'internal_error', '服务器内部错误', { method: 'SYNTHETIC' });
  const destroy = t.mock.fn();
  httpErrorHandler(dbError, req, { headersSent: true, destroy }, () => assert.fail('no error should reach Express logging'));
  assert.equal(destroy.mock.callCount(), 1);
  assert.deepEqual(logger.mock.calls.map(call => call.arguments), [
    ['[http] 请求处理失败', { method: 'GET', status: 500, code: 'internal_error', cause: '23505' }],
    ['[http] 请求处理失败', { method: 'OTHER', status: 502, code: 'internal_error' }],
    ['[http] 请求处理失败', { method: 'GET', status: 500, code: 'internal_error', cause: '23505' }]
  ]);
});
