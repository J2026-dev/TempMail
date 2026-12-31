import { reactive } from 'vue';
import { api } from './api.js';

// Keep URLs and element names out of server/user-controlled settings.
export const plugins = [{
  id: 'mail-muse', tag: 'mail-muse', name: '蓝发看板娘',
  src: '/plugins/mail-muse.js', description: '她会看向鼠标，轻点她会闭眼、低头，脸颊微微泛红。'
}];

// Only accept a complete display configuration from the server, never a script URL.
export function displayPlugins(data) {
  const result = {};
  for (const { id } of plugins) {
    const value = data?.[id];
    if (!value || typeof value.enabled !== 'boolean' || !Number.isInteger(value.size)
        || value.size < 96 || value.size > 320 || !['left', 'right'].includes(value.side)) continue;
    const { enabled, size, side } = value;
    result[id] = { enabled, size, side };
  }
  return result;
}

const saves = new Set();
export async function savePlugin(id, patch) {
  if (!plugins.some(plugin => plugin.id === id)) throw new Error('插件不存在');
  const request = api(`/api/admin/plugins/${id}`, { method: 'PATCH', body: patch });
  saves.add(request);
  try {
    const result = displayPlugins({ [id]: await request })[id];
    if (!result) throw new Error('未收到有效的插件设置，请刷新确认。');
    return result;
  } finally { saves.delete(request); }
}

export async function loadPlugins(signal) {
  // Refresh/navigation can remount a card while its previous save is still pending.
  await Promise.allSettled(saves);
  signal.throwIfAborted();
  const result = displayPlugins(await api('/api/admin/plugins', { signal }));
  if (!Object.keys(result).length) throw new Error('未收到有效的插件设置，请刷新重试。');
  return result;
}

const key = id => `tm_plugin_hidden:${id}`;
export const hiddenPlugins = reactive({});
export function visiblePlugins(state) {
  if (!state.loaded || state.loadFailed || state.site?.locked) return [];
  return plugins.filter(({ id }) => state.meta.plugins?.[id]?.enabled === true && !hiddenPlugins[id]);
}
export function syncPluginVisibility(event) {
  if (event.storageArea !== localStorage) return;
  for (const { id } of plugins) {
    if (event.key === null || event.key === key(id)) hiddenPlugins[id] = event.newValue === '1';
  }
}
for (const { id } of plugins) {
  try { hiddenPlugins[id] = localStorage.getItem(key(id)) === '1'; } catch { /* memory only */ }
}
export function hidePlugin(id, hidden) {
  hiddenPlugins[id] = hidden;
  try {
    if (hidden) localStorage.setItem(key(id), '1');
    else localStorage.removeItem(key(id));
  } catch { /* memory only */ }
}
