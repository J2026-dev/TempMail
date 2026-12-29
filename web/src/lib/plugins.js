import { reactive } from 'vue';

// Keep URLs and element names out of server/user-controlled settings.
export const plugins = [{
  id: 'mail-muse', tag: 'mail-muse', name: '蓝发看板娘',
  src: '/plugins/mail-muse.js', description: '她会看向鼠标，轻点她会闭眼、低头，脸颊微微泛红。'
}];

const key = id => `tm_plugin_hidden:${id}`;
export const hiddenPlugins = reactive({});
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
