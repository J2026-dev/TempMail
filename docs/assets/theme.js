// Set the app's theme preference before the stylesheet paints.
(() => {
  let saved;
  try { saved = localStorage.getItem('tm_theme'); } catch {}
  const preferred = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = ['light', 'dark'].includes(saved) ? saved : preferred;
})();
