<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import PostHeader from './components/PostHeader.vue';
import { appState, clearAppState, loadAppState, leaveMailWorkspace } from './lib/store.js';
import { api } from './lib/api.js';
import { toastError, toasts } from './lib/toast.js';

const route = useRoute();
const router = useRouter();
const theme = ref(localStorage.getItem('tm_theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
const isHome = computed(() => route.path === '/');
const standalone = computed(() => Boolean(route.meta.standalone));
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
onMounted(async () => {
  applyTheme(theme.value);
  applyMiuixScope(isHome.value);
  await loadAppState();
  if (siteGate.value && route.path !== '/unlock') {
    router.replace(`/unlock?next=${encodeURIComponent(route.fullPath)}`);
  } else if (needsLogin.value) {
    router.replace(`/login?next=${encodeURIComponent(route.fullPath)}`);
  }
  window.addEventListener('tm:site-locked', onSiteLocked);
});
onBeforeUnmount(() => { window.removeEventListener('tm:site-locked', onSiteLocked); stopNavigationRefresh(); });
watch(theme, applyTheme);
watch(isHome, applyMiuixScope, { immediate: true });
watch(() => route.fullPath, () => {
  if (!appState.loaded) return;
  if (siteGate.value && route.path !== '/unlock') router.replace(`/unlock?next=${encodeURIComponent(route.fullPath)}`);
  else if (!appState.session && !standalone.value) router.replace(`/login?next=${encodeURIComponent(route.fullPath)}`);
});
</script>

<template>
  <div class="app-root post-ui" :class="{ 'workspace-page': !standalone, 'mail-page': route.path === '/mail' || route.path.startsWith('/mail/') }">
    <PostHeader v-if="standalone && !isSetup" :simple="route.path !== '/'"
      :theme="theme" @theme="toggleTheme" @logout="logout">
      <RouterLink v-if="route.path === '/login'" to="/" class="btn ghost">返回首页</RouterLink>
    </PostHeader>

    <main :class="standalone ? 'standalone-main' : 'workspace-main'">
      <div v-if="!standalone && !appState.loaded" class="app-loading">
        <span class="loading-orbit"></span>
        <p>正在连接邮局…</p>
      </div>
      <RouterView v-else-if="isSetup" :theme="theme" @theme="toggleTheme" />
      <RouterView v-else-if="!standalone" :theme="theme" @theme="toggleTheme" @logout="logout" />
      <RouterView v-else />
    </main>

    <div class="toast-stack" aria-live="polite">
      <TransitionGroup name="toast">
        <div v-for="item in toasts" :key="item.id" class="toast-item" :class="`is-${item.type}`">{{ item.message }}</div>
      </TransitionGroup>
    </div>
  </div>
</template>
