export function formatDate(value, { time = true } = {}) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('zh-CN', time ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' } : { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function relativeTime(value) {
  if (!value) return '';
  const seconds = Math.floor((Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return formatDate(value);
}

export function bytes(value) {
  const number = Number(value || 0);
  if (number < 1024) return `${number} B`;
  if (number < 1024 * 1024) return `${(number / 1024).toFixed(1)} KB`;
  return `${(number / 1024 / 1024).toFixed(1)} MB`;
}

export function initials(value) {
  const text = String(value || 'TM').trim();
  return text.slice(0, 2).toUpperCase();
}

export function formatRecipients(value, { includeNames = false } = {}) {
  const seen = new Map();
  for (const item of Array.isArray(value) ? value : [value]) {
    const source = typeof item === 'string' ? item : item?.address;
    if (typeof source !== 'string' || !source.trim()) continue;
    const address = source.trim();
    const name = includeNames && typeof item?.name === 'string' ? item.name.trim() : '';
    const key = address.toLowerCase();
    if (!seen.has(key) || name && !seen.get(key).name) seen.set(key, { address, name });
  }
  return [...seen.values()].map(({ address, name }) => name ? `${name} <${address}>` : address).join(', ');
}
