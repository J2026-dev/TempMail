import { reactive } from 'vue';
import { displayPlugins } from './plugins.js';

export const appState = reactive({
  meta: { plugins: {}, appName: 'Temp Mail', setupCompleted: false, registrationEnabled: false, anonymousEnabled: true, maxUploadMb: 30, version: '1.0.0' },
  site: { enabled: false, locked: false },
  session: null,
  mailboxes: [],
  loading: false,
  loaded: false
});

let bootPromise;
let bootController;
let bootGeneration = 0;
let mailboxBootstrapAvailable = false;
export async function loadAppState(force = false) {
  if (bootPromise && !force) return bootPromise;
  bootController?.abort();
  const controller = bootController = new AbortController();
  const generation = ++bootGeneration;
  const isCurrent = () => generation === bootGeneration;
  const options = { credentials: 'include', signal: controller.signal };
  mailboxBootstrapAvailable = false;
  bootPromise = (async () => {
    appState.loading = true;
    let completed = false;
    try {
      const [metaResponse, siteResponse] = await Promise.all([
        fetch('/api/meta', options),
        fetch('/api/site/status', options)
      ]);
      const meta = await metaResponse.json().catch(() => ({}));
      const site = await siteResponse.json().catch(() => ({}));
      if (!isCurrent()) return appState;
      const data = meta?.ok === true && metaResponse.ok ? meta.data : null;
      appState.meta = { ...appState.meta, ...data, plugins: displayPlugins(data?.plugins) };
      appState.site = site.ok
        ? { enabled: Boolean(site.data?.enabled), locked: Boolean(site.data?.locked) }
        : { enabled: false, locked: false };
      if (appState.site.locked) {
        appState.session = null;
        appState.mailboxes = [];
        localStorage.removeItem('tm_csrf');
        completed = true;
        return appState;
      }

      const [meResponse, mailboxResponse] = await Promise.all([
        fetch('/api/auth/me', options),
        fetch('/api/mailboxes', options)
      ]);
      const me = await meResponse.json().catch(() => ({}));
      const boxes = await mailboxResponse.json().catch(() => ({}));
      if (!isCurrent()) return appState;
      appState.session = me.ok && me.data?.authenticated ? me.data.session : null;
      appState.mailboxes = boxes.ok ? boxes.data : [];
      if (appState.session?.csrf_token) localStorage.setItem('tm_csrf', appState.session.csrf_token);
      else localStorage.removeItem('tm_csrf');
      completed = true;
      return appState;
    } catch (error) {
      // Logout and forced refresh invalidate older responses even when a fetch
      // implementation or an already buffered response cannot be cancelled.
      if (!isCurrent()) return appState;
      appState.meta.plugins = {};
      throw error;
    } finally {
      if (isCurrent()) {
        appState.loading = false;
        appState.loaded = true;
        mailboxBootstrapAvailable = completed;
        bootPromise = null;
        bootController = null;
      }
    }
  })();
  return bootPromise;
}

// Reuse the bootstrap that just opened the app (or followed login/mutations)
// once. Returning from another workspace refreshes mailbox permissions again.
export async function loadMailWorkspaceState() {
  if (bootPromise) await bootPromise;
  if (!appState.loaded || !mailboxBootstrapAvailable) await loadAppState();
  mailboxBootstrapAvailable = false;
  return appState;
}

export function leaveMailWorkspace() {
  mailboxBootstrapAvailable = false;
}

export function clearAppState() {
  ++bootGeneration;
  bootController?.abort();
  bootController = null;
  bootPromise = null;
  mailboxBootstrapAvailable = false;
  appState.loading = false;
  appState.session = null;
  appState.mailboxes = [];
  appState.site = { enabled: false, locked: false };
  localStorage.removeItem('tm_csrf');
}
