<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import { Archive, Inbox, LogOut, Mail, Menu, Moon, Settings, ShieldCheck, Sun, X } from 'lucide-vue-next';
import PostHeader from './components/PostHeader.vue';
import './post.css';
import { appState, clearAppState, loadAppState } from './lib/store.js';
import { api } from './lib/api.js';
import { toastError, toasts } from './lib/toast.js';

const route = useRoute();
const router = useRouter();
const mobileNav = ref(false);
const theme = ref(localStorage.getItem('tm_theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
const standalone = computed(() => Boolean(route.meta.standalone));
const isHome = computed(() => route.path === '/');
const isMail = computed(() => /^\/mail(?:\/|$)/.test(route.path));
const postUI = computed(() => isHome.value || isMail.value);
const session = computed(() => appState.session);
const isAdmin = computed(() => session.value?.role === 'admin');
const isMailboxOnly = computed(() => Boolean(session.value?.mailboxId && !session.value?.userId));
const needsLogin = computed(() => appState.loaded && !session.value && !standalone.value);
const siteGate = computed(() => appState.site?.enabled && appState.site?.locked);
const homePath = '/';
const mailboxes = computed(() => appState.mailboxes || []);

function applyTheme(value) {
  document.documentElement.dataset.theme = value;
  document.documentElement.style.colorScheme = value;
  localStorage.setItem('tm_theme', value);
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
  await loadAppState();
  if (siteGate.value && route.path !== '/unlock') {
    router.replace(`/unlock?next=${encodeURIComponent(route.fullPath)}`);
  } else if (needsLogin.value) {
    router.replace(`/login?next=${encodeURIComponent(route.fullPath)}`);
  }
  window.addEventListener('tm:site-locked', onSiteLocked);
});
onBeforeUnmount(() => window.removeEventListener('tm:site-locked', onSiteLocked));
watch(theme, applyTheme);
watch(() => route.fullPath, () => {
  mobileNav.value = false;
  if (!appState.loaded) return;
  if (siteGate.value && route.path !== '/unlock') router.replace(`/unlock?next=${encodeURIComponent(route.fullPath)}`);
  else if (!appState.session && !standalone.value) router.replace(`/login?next=${encodeURIComponent(route.fullPath)}`);
});
</script>

<template>
  <div class="app-root" :class="{ 'post-ui': postUI }">
    <PostHeader v-if="isHome" :theme="theme" @theme="toggleTheme" />
    <header v-else-if="!isMail && !standalone" class="app-header">
      <RouterLink :to="homePath" class="brand-lockup" aria-label="返回 Temp Mail 首页">
        <span class="brand-mark"><Mail :size="18" /></span>
        <span class="brand-copy"><strong>{{ appState.meta.appName }}</strong><small>SELF-HOSTED POST</small></span>
      </RouterLink>
      <nav class="main-nav" :class="{ open: mobileNav }">
        <RouterLink to="/mail"><Inbox :size="16" />邮箱</RouterLink>
        <RouterLink to="/settings"><Settings :size="16" />设置</RouterLink>
        <RouterLink v-if="isAdmin" to="/admin"><ShieldCheck :size="16" />管理</RouterLink>
        <RouterLink v-if="isAdmin && !appState.meta.setupCompleted" to="/setup"><Archive :size="16" />安装向导</RouterLink>
      </nav>
      <div class="header-actions">
        <button class="icon-button" type="button" :aria-label="theme === 'dark' ? '切换浅色主题' : '切换深色主题'" @click="toggleTheme">
          <Sun v-if="theme === 'dark'" :size="17" /><Moon v-else :size="17" />
        </button>
        <div v-if="session" class="account-chip">
          <span class="account-dot"></span>
          <span>{{ session.userEmail || session.mailboxAddress || mailboxes[0]?.address }}</span>
        </div>
        <button v-if="session" class="icon-button" type="button" aria-label="退出登录" @click="logout"><LogOut :size="17" /></button>
        <button class="icon-button mobile-menu" type="button" aria-label="打开导航" @click="mobileNav = !mobileNav">
          <X v-if="mobileNav" :size="18" /><Menu v-else :size="18" />
        </button>
      </div>
    </header>

    <main :class="standalone ? 'standalone-main' : 'workspace-main'">
      <div v-if="!standalone && !appState.loaded" class="app-loading">
        <span class="loading-orbit"></span>
        <p>正在连接邮局…</p>
      </div>
      <RouterView v-else-if="isMail" :theme="theme" @theme="toggleTheme" @logout="logout" />
      <RouterView v-else />
    </main>

    <div class="toast-stack" aria-live="polite">
      <TransitionGroup name="toast">
        <div v-for="item in toasts" :key="item.id" class="toast-item" :class="`is-${item.type}`">{{ item.message }}</div>
      </TransitionGroup>
    </div>
  </div>
</template>
