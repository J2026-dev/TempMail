import { ZodError } from 'zod';
import { ApiError } from './http.js';

const invalidBody = [400, 'invalid_request_body', '请求体格式无效'];
const invalidUpload = [400, 'invalid_upload', '上传文件数量、字段或分段过多'];
const compressionErrors = new Set(['Z_DATA_ERROR', 'Z_BUF_ERROR', 'Z_NEED_DICT']);
const bodyErrors = new Map([
  ['entity.parse.failed', invalidBody],
  ['querystring.parse.rangeError', invalidBody],
  ['entity.too.large', [413, 'request_too_large', '请求体超过大小限制']],
  ['parameters.too.many', [413, 'too_many_parameters', '请求参数数量超过限制']],
  ['charset.unsupported', [415, 'unsupported_charset', '不支持该请求字符集']],
  ['encoding.unsupported', [415, 'unsupported_encoding', '不支持该请求内容编码']],
  ['request.aborted', [400, 'request_aborted', '请求已中断']],
  ['request.size.invalid', [400, 'invalid_request_size', '请求体长度无效']],
  ['entity.verify.failed', [403, 'request_verification_failed', '请求体验证失败']]
]);

const uploadErrors = new Map([
  ['LIMIT_FILE_SIZE', [413, 'file_too_large', '上传文件超过大小限制']],
  ['LIMIT_FIELD_VALUE', [413, 'field_too_large', '上传表单字段超过大小限制']],
  ['LIMIT_FILE_COUNT', invalidUpload],
  ['LIMIT_UNEXPECTED_FILE', invalidUpload],
  ['LIMIT_FIELD_COUNT', invalidUpload],
  ['LIMIT_PART_COUNT', invalidUpload]
]);
const multipartParseMessages = new Set([
  'Malformed content type', 'Multipart: Boundary not found', 'Malformed part header',
  'Unexpected end of file', 'Unexpected end of form'
]);

// These API codes may wrap upstream errors or be returned with a 5xx status.
const publicApiMessages = new Map([
  ['invalid_outbound_limits', '发信额度配置无效'],
  ['backup_delete_failed', '备份删除失败'],
  ['webdav_test_failed', 'WebDAV 连接失败'],
  ['ai_models_failed', '无法获取 AI 模型列表'],
  ['ai_test_failed', 'AI 连接测试失败'],
  ['ai_request_failed', 'AI 服务请求失败'],
  ['ai_upstream_error', 'AI 服务请求失败'],
  ['ai_network_error', 'AI 连接失败，请检查网络和 Base URL'],
  ['ai_url_invalid', 'AI Base URL 无效'],
  ['ai_https_required', 'AI Base URL 必须使用 HTTPS'],
  ['ai_url_credentials', 'AI Base URL 不允许包含账号密码'],
  ['ai_url_query', 'AI Base URL 不允许包含查询参数'],
  ['ai_url_fragment', 'AI Base URL 不允许包含片段标识'],
  ['ai_private_url', 'AI Base URL 不允许指向内网'],
  ['ai_private_address', 'AI Base URL 不允许指向内网或保留地址'],
  ['ai_dns_empty', 'AI 域名没有解析结果'],
  ['ai_base_url_required', '请先填写 AI Base URL'],
  ['ai_key_required', '请先填写 AI API Key'],
  ['ai_model_required', '请先填写或选择 AI 模型'],
  ['ai_messages_required', 'AI 请求缺少消息内容'],
  ['ai_models_missing', 'AI 服务没有返回兼容的模型列表'],
  ['ai_response_missing', 'AI 响应缺少回复内容'],
  ['ai_response_too_large', 'AI 响应超过大小限制'],
  ['ai_invalid_json', 'AI 返回的不是有效 JSON'],
  ['ai_redirect', 'AI 服务不允许重定向'],
  ['ai_timeout', 'AI 请求超时']
]);
const aiUpstreamMessages = new Map([
  [400, 'AI 请求参数不兼容'],
  [401, 'AI API Key 错误或鉴权失败'],
  [403, 'AI API Key 没有访问权限'],
  [404, 'AI Base URL 或模型不存在'],
  [422, 'AI 请求参数不兼容'],
  [429, 'AI 请求频率受限']
]);

const publicZodMessages = new Set([
  '备份文件名无效',
  '日期格式必须为 YYYY-MM-DD',
  '开始日期不能晚于结束日期',
  '邮箱前缀只能使用英文字母、数字、点、下划线或短横线，且须以字母或数字开头'
]);
const zodFormatMessages = new Map([
  ['email', '邮箱地址格式无效'],
  ['uuid', '编号格式无效'],
  ['url', '网址格式无效']
]);
const zodIssueMessages = new Map([
  ['invalid_format', '请求参数格式无效'],
  ['invalid_type', '请求参数类型无效或缺失'],
  ['invalid_value', '请求参数的值不在允许范围内'],
  ['too_small', '请求参数低于最小限制'],
  ['too_big', '请求参数超过最大限制'],
  ['unrecognized_keys', '请求包含不支持的字段']
]);

const loggedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const diagnosticCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EACCES', 'ENOSPC',
  '08006', '23502', '23503', '23505', '40001', '40P01', '42P01', '53300', '57P01', '57014'
]);

function errorStatus(value) {
  const status = typeof value === 'string' && /^[45][0-9]{2}$/.test(value) ? Number(value) : value;
  if (Number.isInteger(status) && status >= 400 && status <= 599) return status;
}

function zodMessage(issue) {
  if (publicZodMessages.has(issue?.message)) return issue.message;
  if (issue?.code === 'invalid_format' && zodFormatMessages.has(issue.format)) return zodFormatMessages.get(issue.format);
  return zodIssueMessages.get(issue?.code) ?? '请求参数无效';
}

function publicError(error) {
  const status = errorStatus(error?.status) ?? errorStatus(error?.statusCode) ?? 500;
  const code = error?.code;

  if (error instanceof ApiError) {
    const fixedMessage = publicApiMessages.get(code);
    if (fixedMessage) {
      const message = code === 'ai_upstream_error' ? aiUpstreamMessages.get(status) ?? fixedMessage : fixedMessage;
      return [status, code, message];
    }
    if (status < 500 && typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code)) {
      return [status, code, error.message || '请求失败'];
    }
  }

  if (error instanceof ZodError) return [400, 'validation_failed', zodMessage(error.issues[0])];
  if (status === 503 && code === 'restore_maintenance') return [503, code, '数据库维护中，请稍后重试'];
  if (bodyErrors.has(error?.type)) return bodyErrors.get(error.type);
  if (status === 400 && compressionErrors.has(code)) return invalidBody;
  if (status === 400 && error instanceof URIError) return [400, 'invalid_path', '请求路径编码无效'];
  if (uploadErrors.has(code)) return uploadErrors.get(code);
  if (typeof error?.message === 'string' && error.message.startsWith('Unsupported content type: ')) {
    return [415, 'unsupported_media_type', '不支持该上传内容类型'];
  }
  if (error?.name === 'MulterError' || multipartParseMessages.has(error?.message)) {
    return [400, 'invalid_upload', '上传表单格式无效'];
  }
  if (code === '22P02') return [400, 'invalid_id', '编号格式无效'];
  if (code === '23505' && ['mailboxes_address_lower_idx', 'aliases_address_lower_idx', 'address_claims_pkey'].includes(error.constraint)) {
    return [409, 'mailbox_exists', '该邮箱地址已被使用'];
  }
  if (status < 500) return [status, 'request_error', '请求失败'];
  return [status, 'internal_error', '服务器内部错误'];
}

export function httpErrorHandler(error, req, res, _next) {
  const [status, code, message] = publicError(error);
  if (status >= 500) {
    const method = loggedMethods.has(req.method) ? req.method : 'OTHER';
    const diagnostic = { method, status, code };
    if (diagnosticCodes.has(error?.code)) diagnostic.cause = error.code;
    console.error('[http] 请求处理失败', diagnostic);
  }

  // Express's final handler can log the original error after headers are sent.
  if (res.headersSent) return res.destroy();
  if (!res.destroyed) res.status(status).json({ ok: false, error: { code, message } });
}
