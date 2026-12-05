export function safeInternalPath(value, fallback = '/mail') {
  const raw = Array.isArray(value) ? value[0] : value;
  const path = String(raw || '');
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\')) return fallback;
  return path;
}
