import { ApiError } from './http.js';

export function requireSameCredentialOrigin(savedUrl, target, savedSecret, provided, service) {
  if (!savedSecret || provided?.trim()) return;
  try {
    const origin = new URL(savedUrl).origin;
    if (origin !== 'null' && origin === new URL(target).origin) return;
  } catch { /* Missing or invalid origins cannot inherit a secret. */ }
  const ai = service === 'ai';
  throw new ApiError(400, ai ? '切换 AI 服务来源时必须重新填写 API Key' : '切换 WebDAV 来源时必须重新填写密码',
    ai ? 'ai_api_key_required_for_new_origin' : 'webdav_password_required_for_new_origin');
}
