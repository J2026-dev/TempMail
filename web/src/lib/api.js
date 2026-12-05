let counter = 0;
export async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const options = { method, credentials: 'include', headers: { Accept: 'application/json', ...headers } };
  if (body instanceof FormData) options.body = body;
  else if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const csrf = localStorage.getItem('tm_csrf');
  if (csrf && !['GET', 'HEAD'].includes(method)) options.headers['X-CSRF-Token'] = csrf;
  const response = await fetch(path, options);
  const payload = await response.json().catch(() => ({}));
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
  return payload.data;
}

export async function apiBlob(path) {
  const response = await fetch(path, { credentials: 'include' });
  if (!response.ok) throw new Error('下载失败');
  return response.blob();
}
