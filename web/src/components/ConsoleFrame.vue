<script setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { Archive, ArrowLeft, LogOut, PanelLeft, ShieldCheck, X } from 'lucide-vue-next';
import { appState } from '../lib/store.js';
import { keepTabInside } from './dialogFocus.js';
import PostHeader from './PostHeader.vue';

defineProps({ title: String, section: String, theme: String });
defineEmits(['theme', 'logout']);

const route = useRoute();
const session = computed(() => appState.session);
const open = ref(false);
const toggle = ref(null);
const closeButton = ref(null);
const pane = ref(null);
const sidebar = ref(null);
const mobile = window.matchMedia('(max-width: 680px)');

function close() { open.value = false; }
function revealSection() {
  sidebar.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
}
watch(open, (visible) => {
  if (visible) {
    closeButton.value?.focus({ preventScroll: true });
    revealSection();
  } else if (mobile.matches) toggle.value?.focus({ preventScroll: true });
}, { flush: 'post' });
watch(() => route.path, () => {
  close();
  if (pane.value) pane.value.scrollTop = 0;
  if (!mobile.matches) revealSection();
}, { flush: 'post' });
onMounted(() => {
  mobile.addEventListener('change', close);
  revealSection();
});
onBeforeUnmount(() => mobile.removeEventListener('change', close));
</script>

<template>
  <div class="console-page">
    <button v-if="open" class="console-shade" type="button" tabindex="-1" aria-label="收起侧栏" @click="close"></button>
    <aside id="console-sidebar" ref="sidebar" class="console-sidebar" :class="{ open }"
      :aria-label="title" :role="open ? 'dialog' : undefined" :aria-modal="open || undefined"
      @keydown.esc="close" @keydown.tab="open && keepTabInside($event)">
      <PostHeader compact :theme="theme" @theme="$emit('theme')">
        <button ref="closeButton" class="icon-button console-toggle" type="button" aria-label="关闭侧栏" @click="close"><X :size="20" /></button>
      </PostHeader>
      <RouterLink to="/mail" class="btn back-link"><ArrowLeft :size="17" />返回收件箱</RouterLink>
      <strong class="area-name">{{ title }}</strong>
      <div @click="close"><slot name="navigation" /></div>
      <footer v-if="session">
        <template v-if="session.role === 'admin'">
          <RouterLink v-if="!route.path.startsWith('/admin')" to="/admin"><ShieldCheck :size="18" />管理后台</RouterLink>
          <RouterLink v-if="!appState.meta.setupCompleted" to="/setup"><Archive :size="18" />安装向导</RouterLink>
        </template>
        <div class="console-account">
          <span>{{ session.userEmail || session.mailboxAddress || appState.mailboxes?.[0]?.address }}</span>
          <button type="button" class="icon-button" aria-label="退出登录" title="退出登录" @click="$emit('logout')"><LogOut :size="17" /></button>
        </div>
      </footer>
    </aside>
    <section class="console-pane" :inert="open">
      <header class="console-head">
        <button ref="toggle" class="icon-button console-toggle" type="button" aria-controls="console-sidebar"
          :aria-expanded="open" :aria-label="title + '菜单'" @click="open = true"><PanelLeft :size="21" /></button>
        <h1><span>{{ title }} · </span>{{ section }}</h1>
        <slot name="actions" />
      </header>
      <div ref="pane" class="console-scroll">
        <div class="console-body"><slot /></div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.console-page {
  display: grid;
  grid-template-columns: var(--sidebar-width) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  min-height: 0;
  flex: 1;
  overflow-wrap: anywhere;
}
.console-sidebar, .console-pane { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.console-sidebar {
  padding-inline: var(--sidebar-padding);
  background: var(--surface-2);
  border-right: 1px solid var(--line);
  overflow-y: auto;
}
.console-sidebar > * { flex: none; }
.console-page .console-toggle { display: none; }
.back-link { width: 100%; margin-top: 4px; }
.area-name { margin: 22px 10px 8px; font-size: var(--font-control); color: var(--muted); }
footer { margin-top: auto; padding-block: 20px 6px; }
footer a, .console-account { display: flex; gap: 10px; align-items: center; }
footer a { padding: 8px 10px; min-height: 40px; color: var(--ink-soft); border-radius: var(--radius-sm); }
footer a:hover { background: var(--surface); color: var(--primary); }
.console-account { padding: 10px 0 4px 10px; margin-top: 8px; border-top: 1px solid var(--line-soft); justify-content: space-between; color: var(--muted); font-size: var(--font-control); }
.console-account span { min-width: 0; }
.console-head { flex: none; display: flex; gap: 12px; align-items: center; padding: 8px var(--pane-padding); min-height: var(--bar-height); background: var(--surface); border-bottom: 1px solid var(--line); }
h1 { margin: 0 auto 0 0; font-size: 21px; line-height: 1.35; }
h1 span { display: none; }
.console-pane { --pane-padding: clamp(16px, 2vw, 32px); }
.console-scroll { flex: 1; min-height: 0; overflow: auto; }
.console-body { max-width: 1440px; margin-inline: auto; padding: var(--pane-padding) var(--pane-padding) 48px; container: workspace / inline-size; }
@media (max-width: 680px) {
  .console-page { grid-template-columns: minmax(0, 1fr); }
  .console-pane { --pane-padding: 14px; }
  .console-sidebar { display: none; position: fixed; inset: 0 auto 0 0; width: min(304px, 88vw); z-index: 60; }
  .console-sidebar.open { display: flex; }
  .console-shade { position: fixed; inset: 0; z-index: 55; border: 0; background: #06153266; }
  .console-page .console-toggle { display: grid; }
  .console-head { gap: 6px; padding-left: 6px; }
  h1 { font-size: 18px; }
}
@media (min-width: 485px) and (max-width: 680px) {
  h1 span { display: inline; color: var(--muted); font-weight: 500; }
}
</style>
