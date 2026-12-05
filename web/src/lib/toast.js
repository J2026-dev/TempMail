import { reactive } from 'vue';

export const toasts = reactive([]);
export function toast(message, type = 'success', timeout = 3800) {
  const id = ++window.__toastId || (window.__toastId = 1);
  toasts.push({ id, message, type });
  setTimeout(() => {
    const index = toasts.findIndex((item) => item.id === id);
    if (index >= 0) toasts.splice(index, 1);
  }, timeout);
}
export function toastError(error) {
  toast(error?.message || String(error || '操作失败'), 'error', 5200);
}
