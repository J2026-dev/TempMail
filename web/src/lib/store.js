import { reactive } from 'vue';

export const appState = reactive({
  meta: { appName: 'Temp Mail', setupCompleted: false, registrationEnabled: false, anonymousEnabled: true, maxUploadMb: 30, version: '1.0.0' },
  site: { enabled: false, locked: false },
  session: null,
  mailboxes: [],
  loading: false,
  loaded: false
});

let bootPromise;
export async function loadAppState(force = false) {
  if (bootPromise && !force) return bootPromise;
  bootPromise = (async () => {
    appState.loading = true;
    try {
      const [metaResponse, siteResponse] = await Promise.all([
        fetch('/api/meta', { credentials: 'include' }),
        fetch('/api/site/status', { credentials: 'include' })
      ]);
      const meta = await metaResponse.json().catch(() => ({}));
      const site = await siteResponse.json().catch(() => ({}));
      if (meta.ok) appState.meta = { ...appState.meta, ...meta.data };
      appState.site = site.ok
        ? { enabled: Boolean(site.data?.enabled), locked: Boolean(site.data?.locked) }
        : { enabled: false, locked: false };
      if (appState.site.locked) {
        appState.session = null;
        appState.mailboxes = [];
        localStorage.removeItem('tm_csrf');
        return appState;
      }

      const [meResponse, mailboxResponse] = await Promise.all([
        fetch('/api/auth/me', { credentials: 'include' }),
        fetch('/api/mailboxes', { credentials: 'include' })
      ]);
      const me = await meResponse.json().catch(() => ({}));
      const boxes = await mailboxResponse.json().catch(() => ({}));
      appState.session = me.ok && me.data?.authenticated ? me.data.session : null;
      appState.mailboxes = boxes.ok ? boxes.data : [];
      if (appState.session?.csrf_token) localStorage.setItem('tm_csrf', appState.session.csrf_token);
      return appState;
    } finally {
      appState.loading = false;
      appState.loaded = true;
      bootPromise = null;
    }
  })();
  return bootPromise;
}

export function clearAppState() {
  appState.session = null;
  appState.mailboxes = [];
  appState.site = { enabled: false, locked: false };
  localStorage.removeItem('tm_csrf');
}
