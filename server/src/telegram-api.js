export async function telegramApi(token, method, payload = {}, timeoutMs = 35_000) {
  if (!token) throw new Error('Telegram 未配置');
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw Object.assign(new Error('Bot Token 格式无效'), { code: 'token_invalid' });
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    redirect: 'error',
    ...(payload instanceof FormData ? { body: payload } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.ok) {
    const status = body.error_code || response.status;
    const description = String(body.description || '');
    const code = status === 409
      ? (/webhook/i.test(description) ? 'webhook_active' : 'polling_conflict')
      : status === 401 || status === 404 ? 'token_invalid' : 'telegram_api_error';
    throw Object.assign(new Error(description || `Telegram HTTP ${status}`), { code });
  }
  return body.result;
}
