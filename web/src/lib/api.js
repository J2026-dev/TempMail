async function request(path, { method = 'GET', body, headers = {}, accept = 'application/json' } = {}) {
  const options = { method, credentials: 'include', headers: { Accept: accept, ...headers } };
  if (body instanceof FormData) options.body = body;
  else if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const csrf = localStorage.getItem('tm_csrf');
  if (csrf && !['GET', 'HEAD'].includes(method)) options.headers['X-CSRF-Token'] = csrf;
  const response = await fetch(path, options);
  return fetch(path, options);
}

function checkResponse(response, payload = {}) {
  if (!response.ok || payload.ok === false) {
    const error = new Error(payload.error?.message || `请求失败 (${response.status})`);
    error.code = payload.error?.code || 'request_failed';
    error.status = response.status;
    if (error.code === 'site_locked' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('tm:site-locked', {
        detail: { next: `${location.pathname}${location.search}${location.hash}` }
      }));
    }
    throw error;
  }
}

export async function api(path, options) {
  const response = await request(path, options);
  const payload = await response.json().catch(() => ({}));
  checkResponse(response, payload);
  return payload.data;
}

export async function apiBlob(path, options = {}) {
  const response = await request(path, { accept: '*/*', ...options });
  if (!response.ok) checkResponse(response, await response.json().catch(() => ({})));
  return response.blob();
}

export function saveDownload(href, filename) {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function downloadBlob(path, filename, options) {
  const url = URL.createObjectURL(await apiBlob(path, options));
  try { saveDownload(url, filename); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 10_000); }
}
