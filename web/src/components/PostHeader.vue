<script setup>
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { Archive, ArrowRight, Inbox, LogOut, Menu, Moon, Settings, ShieldCheck, Sun, X } from 'lucide-vue-next';
import { appState } from '../lib/store.js';

defineProps({ compact: Boolean, simple: Boolean, workspace: Boolean, theme: String });
defineEmits(['theme', 'logout']);
const route = useRoute();
const open = ref(false);
const session = computed(() => appState.session);
const admin = computed(() => session.value?.role === 'admin');
const identity = computed(() => session.value?.userEmail || session.value?.mailboxAddress || appState.mailboxes[0]?.address);
const signedIn = computed(() => session.value?.userId || session.value?.mailboxId);
watch(() => route.fullPath, () => { open.value = false; });
</script>

<template>
  <header class="post-header" :class="{ compact, workspace, 'landing-header': !workspace && !compact && !simple }" @keydown.esc="open = false">
    <div class="header-inner">
      <RouterLink to="/" class="post-wordmark" @click="open = false">
        <svg width="36" height="32" viewBox="0 0 36 32" fill="currentColor" aria-hidden="true">
          <path d="M2.4 3.5A3 3 0 0 1 4 3h28c.6 0 1.2.2 1.6.5L18 15.4Z"/>
          <path d="M1 7.2 16.2 18.5a3 3 0 0 0 3.6 0L35 6.8v19.1a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3Z"/>
        </svg>
        <strong>{{ appState.meta.appName }}</strong>
      </RouterLink>
      <nav v-if="!compact && !simple" id="post-navigation" :class="{ open }" aria-label="网站导航" @click="open = false">
        <template v-if="workspace">
          <RouterLink to="/mail"><Inbox :size="17" />邮箱</RouterLink>
          <RouterLink to="/settings" :class="{ 'current-area': route.path.startsWith('/settings') }"><Settings :size="17" />设置</RouterLink>
          <RouterLink v-if="admin" to="/admin" :class="{ 'current-area': route.path.startsWith('/admin') }"><ShieldCheck :size="17" />管理后台</RouterLink>
          <RouterLink v-if="admin && !appState.meta.setupCompleted" to="/setup"><Archive :size="17" />安装向导</RouterLink>
        </template>
        <template v-else>
          <a href="#features">功能介绍</a>
          <a href="#workflow">使用指南</a>
        </template>
      </nav>
      <div class="post-actions">
        <span v-if="workspace && session" class="identity">{{ identity }}</span>
        <button class="icon-button" type="button" :aria-label="theme === 'dark' ? '切换浅色主题' : '切换深色主题'" @click="$emit('theme')">
          <Sun v-if="theme === 'dark'" :size="19" /><Moon v-else :size="19" />
        </button>
        <slot v-if="simple" />
        <template v-else-if="compact">
          <RouterLink class="icon-button" to="/settings" aria-label="邮箱与账户设置" title="邮箱与账户设置"><Settings :size="18" /></RouterLink>
          <slot />
        </template>
        <template v-else>
          <button v-if="workspace && session" type="button" class="icon-button" aria-label="退出登录" title="退出登录" @click="$emit('logout')"><LogOut :size="18" /></button>
          <template v-if="!workspace">
            <RouterLink v-if="admin" class="admin-link" to="/admin" aria-label="进入管理后台"><ShieldCheck :size="18" /><span>管理后台</span></RouterLink>
            <RouterLink v-if="signedIn" class="btn primary" to="/mail">进入收件箱 <ArrowRight :size="16" /></RouterLink>
            <RouterLink v-else-if="appState.loaded" class="btn primary" to="/login">登录 <ArrowRight :size="16" /></RouterLink>
          </template>
          <button class="icon-button nav-toggle" type="button" :aria-label="open ? '关闭导航' : '打开导航'" aria-controls="post-navigation" :aria-expanded="open" @click="open = !open">
            <X v-if="open" :size="20" /><Menu v-else :size="20" />
          </button>
        </template>
      </div>
    </div>
    <button v-if="open" class="nav-dismiss" type="button" aria-label="收起导航" @click="open = false"></button>
  </header>
</template>

<style scoped>
.post-header { z-index: 40; position: relative; background: var(--surface); border-bottom: 1px solid var(--line); }
.header-inner, .post-wordmark, nav, nav a, .post-actions, .admin-link { display: flex; align-items: center; }
.header-inner { width: var(--page-width); min-height: calc(var(--post-header) - 1px); margin: auto; gap: clamp(24px, 4vw, 64px); }
.post-wordmark { gap: 10px; min-width: 0; color: var(--ink); line-height: 1.1; letter-spacing: -.7px; font-size: 22px; overflow-wrap: anywhere; }
.post-wordmark svg { flex: none; color: var(--primary); width: 31px; }
.post-wordmark strong { font-weight: 750; }
nav { gap: 28px; align-self: stretch; }
nav a, .admin-link { gap: 7px; font-size: 15px; font-weight: 500; color: var(--ink-soft); white-space: nowrap; }
nav a { height: 100%; position: relative; }
nav a:hover, .admin-link:hover { color: var(--primary); }
.post-actions { gap: 10px; margin-left: auto; flex: none; }
.post-actions .btn { padding-inline: 20px; white-space: nowrap; }
.admin-link { padding: 6px; }
.post-actions .nav-toggle, .nav-dismiss { display: none; }
.landing-header { background: color-mix(in srgb, var(--bg) 86%, transparent); border-color: transparent; }
.landing-header .header-inner { min-height: 82px; }
.landing-header .post-wordmark { padding: 8px 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; }
.landing-header nav { align-self: center; padding: 0; gap: clamp(18px, 2.5vw, 34px); border: 0; border-radius: 0; background: transparent; }
.landing-header nav a { min-height: 38px; padding: 6px 2px; border-radius: 0; font-size: 14px; font-weight: 600; transition: color .2s; }
.landing-header nav a:hover { background: transparent; }
.landing-header .post-actions { padding: 0; border: 0; border-radius: 0; background: transparent; }
.landing-header .post-actions .btn { border-radius: 999px; }
.landing-header .post-actions > .icon-button { border-color: transparent; border-radius: 50%; background: transparent; box-shadow: none; }
.landing-header .post-actions > .icon-button:hover { color: var(--primary); background: var(--primary-soft); }
.landing-header .post-actions .btn { box-shadow: var(--accent-shadow); }
.workspace { position: sticky; top: 0; }
.workspace .header-inner { width: var(--console-width); gap: clamp(18px, 3vw, 44px); }
.workspace nav { gap: 20px; }
.workspace nav a.current-area { color: var(--primary); font-weight: 700; box-shadow: inset 0 -3px currentColor; }
.identity { font-size: var(--font-control); color: var(--muted); overflow-wrap: anywhere; max-width: min(24vw, 300px); line-height: 1.4; padding-block: 8px; }
@media (max-width: 940px) {
  .identity { display: none; }
  .workspace nav a.current-area { box-shadow: inset 3px 0 var(--primary); background: var(--primary-soft); }
  .workspace .header-inner { gap: 8px; }
  .header-inner { gap: 12px; }
  .post-actions .nav-toggle { display: grid; }
  .landing-header nav { display: none; }
  .landing-header nav.open { display: flex; align-self: auto; border-radius: 0 0 16px 16px; padding: 12px 4%; }
  nav { display: none; }
  nav.open { display: flex; position: absolute; z-index: 2; inset: 100% 0 auto; flex-direction: column; align-items: stretch; gap: 0; padding: 8px 16px 16px; background: var(--surface); border-block: 1px solid var(--line-soft); }
  nav a { min-height: 46px; padding-inline: 12px; border-radius: var(--radius-sm); }
  nav a:hover { background: var(--primary-soft); }
  .nav-dismiss { display: block; position: absolute; inset: 100% 0 auto; height: calc(100dvh - var(--post-header)); border: 0; background: #06153240; }
}
@media (max-width: 600px) {
  .header-inner { gap: 4px; }
  .landing-header .header-inner { min-height: 74px; }
  .landing-header .post-wordmark { padding: 6px 0; }
  .landing-header .post-actions { padding: 0; }
  .post-wordmark { font-size: 19px; gap: 7px; }
  .post-wordmark svg { width: 27px; }
  .post-actions { gap: 2px; }
  .post-actions .btn { font-size: 14px; min-height: 36px; padding-inline: 12px; margin-inline: 3px; }
  .admin-link { padding: 8px; }
  .admin-link span, .post-actions .btn svg { display: none; }
}
@media (max-width: 410px) {
  .header-inner:has(.admin-link) .post-wordmark strong { position: absolute; clip-path: inset(50%); width: 1px; }
}
@media (max-width: 340px) {
  .post-header:not(.compact) .post-wordmark strong { position: absolute; clip-path: inset(50%); width: 1px; }
}

.compact { z-index: auto; background: transparent; border: 0; }
.compact .header-inner { width: 100%; min-height: var(--bar-height); gap: 4px; padding: 4px 0; }
.compact .post-wordmark { gap: 7px; font-size: 19px; letter-spacing: -.5px; }
.compact .post-wordmark svg { width: 26px; }
.compact .post-actions { gap: 0; }
.compact .icon-button { width: 34px; color: var(--muted); }
</style>
