<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import PostHeader from './components/PostHeader.vue';
import { appState, clearAppState, loadAppState, leaveMailWorkspace } from './lib/store.js';
import { api } from './lib/api.js';
import PluginWidget from './components/PluginWidget.vue';
import { plugins, hidePlugin, hiddenPlugins } from './lib/plugins.js';
import { toast, toastError, toasts } from './lib/toast.js';

const route = useRoute();
const router = useRouter();
const theme = ref(localStorage.getItem('tm_theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
const isHome = computed(() => route.path === '/');
const standalone = computed(() => Boolean(route.meta.standalone));
const activePlugins = computed(() => {
  const inMail = route.matched.some(record => record.path === '/mail/:mailboxId?') && appState.session;
  if (!appState.loaded || appState.site?.locked || (!isHome.value && !inMail)) return [];
  return plugins.filter(({ id }) => appState.meta.plugins?.[id]?.enabled && !hiddenPlugins[id]);
});
function dismissPlugin(id) {
  hidePlugin(id, true);
  toast('已在本机隐藏，可在「用户设置 → 账户」恢复');
}
const isSetup = computed(() => route.path === '/setup');
const session = computed(() => appState.session);
const needsLogin = computed(() => appState.loaded && !session.value && !standalone.value);
const siteGate = computed(() => appState.site?.enabled && appState.site?.locked);
const stopNavigationRefresh = router.afterEach((_to, from, failure) => {
  // The first async route may resolve after bootstrap; it is not a reentry.
  if (!failure && appState.loaded && from.matched.length
      && !(from.path === '/mail' || from.path.startsWith('/mail/'))) leaveMailWorkspace();
});

function applyTheme(value) {
  document.documentElement.dataset.theme = value;
  document.documentElement.style.colorScheme = value;
  localStorage.setItem('tm_theme', value);
}
function applyMiuixScope(home) {
  if (home) delete document.documentElement.dataset.miuix;
  else document.documentElement.dataset.miuix = 'true';
}
function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark';
}
async function logout() {
  try {
    await api('/api/auth/logout', { method: 'POST', body: {} });
  } catch (error) {
    if (error.code !== 'unauthorized') toastError(error);
  } finally {
    clearAppState();
    router.push('/');
  }
}
function onSiteLocked(event) {
  if (route.path === '/unlock') return;
  const next = event?.detail?.next || route.fullPath || '/mail';
  router.replace(`/unlock?next=${encodeURIComponent(next)}`);
}
function checkAccess() {
  if (!appState.loaded || appState.loading || appState.loadFailed) return;
  if (siteGate.value && route.path !== '/unlock') {
    router.replace(`/unlock?next=${encodeURIComponent(route.fullPath)}`);
  } else if (needsLogin.value) {
    router.replace(`/login?next=${encodeURIComponent(route.fullPath)}`);
  }
}
async function connect() {
  try { await loadAppState(); }
  catch { /* The current view offers a retry without discarding the session cookie. */ }
}
function reconnect() {
  if (appState.loadFailed && !appState.loading) connect();
}
onMounted(() => {
  applyTheme(theme.value);
  applyMiuixScope(isHome.value);
  window.addEventListener('tm:site-locked', onSiteLocked);
  window.addEventListener('online', reconnect);
  connect();
});
onBeforeUnmount(() => {
  window.removeEventListener('tm:site-locked', onSiteLocked);
  window.removeEventListener('online', reconnect);
  stopNavigationRefresh();
});
watch(theme, applyTheme);
watch(isHome, applyMiuixScope, { immediate: true });
watch([() => route.fullPath, () => appState.loaded, () => appState.loading, siteGate], checkAccess);
</script>

<template>
  <div class="app-root post-ui" :class="{ 'workspace-page': !standalone, 'mail-page': route.path === '/mail' || route.path.startsWith('/mail/') }">
    <PostHeader v-if="standalone && !isSetup" :simple="route.path !== '/'"
      :theme="theme" @theme="toggleTheme" @logout="logout">
      <RouterLink v-if="route.path === '/login'" to="/" class="btn ghost">返回首页</RouterLink>
    </PostHeader>

    <main :class="standalone ? 'standalone-main' : 'workspace-main'">
      <div v-if="!standalone && appState.loadFailed" class="app-loading" role="alert">
        <p>无法确认登录状态，请检查连接后重试。</p>
        <button class="btn primary" type="button" :disabled="appState.loading" @click="reconnect">重新连接</button>
      </div>
      <div v-else-if="!standalone && (!appState.loaded || !session || siteGate)" class="app-loading">
        <span class="loading-orbit"></span>
        <p>正在连接邮局…</p>
      </div>
      <RouterView v-else-if="isSetup" :theme="theme" @theme="toggleTheme" />
      <RouterView v-else-if="!standalone" :theme="theme" @theme="toggleTheme" @logout="logout" />
      <RouterView v-else />
    </main>

    <PluginWidget v-for="plugin in activePlugins" :key="plugin.id" :plugin="plugin"
      :options="appState.meta.plugins[plugin.id]" @hide="dismissPlugin(plugin.id)" />
    <div class="toast-stack" aria-live="polite">
      <TransitionGroup name="toast">
        <div v-for="item in toasts" :key="item.id" class="toast-item" :class="`is-${item.type}`">{{ item.message }}</div>
      </TransitionGroup>
    </div>
  </div>
</template>

<style>
.mail-page mail-muse { --muse-bottom: calc(56px + env(safe-area-inset-bottom, 0px)); }
/* Give modal, reading and account creation controls priority over the companion. */
body:has([aria-modal="true"]) .app-root > mail-muse,
.mail-page:has(.reader-panel.visible) > mail-muse,
.app-root:has(.quick-form:focus-within, .quick-form[role="status"]) > mail-muse { display:none; }
@media (min-width:781px) {
  .app-root:has(> mail-muse[side="left"]) .landing-hero { grid-template-areas:"art intro" "art form"; }
}
@media (min-width:681px) {
  .mail-page > mail-muse[side="left"] { --muse-edge:calc(var(--sidebar-width) + 6px); }
}
@media (max-width:780px) {
  .app-root > mail-muse { max-width:26vw; }
  .app-root:has(> mail-muse) .quick-form { z-index:13; }
}
</style>
