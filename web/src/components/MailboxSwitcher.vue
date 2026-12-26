<script setup>
import { ref } from 'vue';
import { Check, ChevronDown, Copy } from 'lucide-vue-next';
import { formatDate } from '../lib/format.js';

const props = defineProps({ current: { type: Object, required: true }, boxes: { type: Array, required: true } });
const emit = defineEmits(['switch', 'copy']);
const expanded = ref(false);
const toggle = ref(null);

function close() {
  expanded.value = false;
  toggle.value?.focus();
}
function onEscape(event) {
  if (!expanded.value) return;
  event.stopPropagation();
  close();
}
function select(id) {
  close();
  emit('switch', id);
}
</script>

<template>
  <div class="mailbox-switcher" @keydown.esc="onEscape"
    @focusout="!$event.currentTarget.contains($event.relatedTarget) && (expanded = false)">
    <div class="switcher-controls">
      <button ref="toggle" type="button" class="switcher-toggle" aria-controls="mailbox-options"
        :aria-expanded="expanded" :aria-label="'切换邮箱，当前邮箱 ' + current.address"
        @click="expanded = !expanded">
        <span :title="current.address">{{ current.address }}</span>
        <ChevronDown :size="16" />
      </button>
      <button type="button" class="icon-button copy-mailbox" title="复制邮箱地址" aria-label="复制邮箱地址" @click="$emit('copy', current.address)">
        <Copy :size="16" />
      </button>
    </div>
    <div v-show="expanded" id="mailbox-options" class="mailbox-stack">
      <button v-for="box in boxes" :key="box.id" type="button" class="mailbox-item"
        :aria-pressed="box.id === current.id" @click="select(box.id)">
        <span>
          <strong v-if="box.label">{{ box.label }}</strong>
          {{ box.address }}
          <small v-if="box.expires_at">到期 {{ formatDate(box.expires_at) }}</small>
        </span>
        <Check v-if="box.id === current.id" :size="16" />
        <b v-else-if="box.unread">{{ box.unread }}</b>
      </button>
    </div>
  </div>
</template>

<style scoped>
.switcher-controls, .switcher-toggle, .mailbox-item { display: flex; align-items: center; gap: 6px; }
.switcher-toggle, .switcher-controls .copy-mailbox { min-height: 42px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface); }
.switcher-toggle, .mailbox-item { min-width: 0; text-align: left; font-size: var(--font-control); padding: 8px; line-height: 1.45; }
.switcher-toggle { gap: 4px; flex: 1; color: var(--ink); }
.switcher-toggle span { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.mailbox-item span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.switcher-toggle > svg { flex: none; color: var(--muted); }
.copy-mailbox { flex: none; color: var(--muted); }
.switcher-toggle[aria-expanded="true"] svg { transform: rotate(180deg); }
.switcher-toggle:hover, .switcher-toggle[aria-expanded="true"] { border-color: var(--primary); }
.mailbox-stack { display: grid; margin-top: 6px; max-height: 34dvh; overflow-y: auto; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius-sm); }
.mailbox-item { color: var(--ink-soft); background: transparent; border: 0; }
.mailbox-item + .mailbox-item { border-top: 1px solid var(--line-soft); }
.mailbox-item:focus-visible { outline-offset: -2px; }
.mailbox-item:hover { background: var(--surface-2); }
.mailbox-item[aria-pressed="true"] { background: var(--primary-soft); color: var(--primary); }
.mailbox-item strong, .mailbox-item small { display: block; }
.mailbox-item small { font-size: var(--font-caption); color: var(--muted); }
</style>
