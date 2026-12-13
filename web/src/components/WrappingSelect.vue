<script setup>
import { ChevronDown } from 'lucide-vue-next';

defineProps({ text: { type: String, default: '' } });
</script>

<template>
  <!-- Preserve the native keyboard and mobile picker, keeping long selections readable. -->
  <span class="wrapping-select">
    <span class="selection" aria-hidden="true">{{ text }}</span>
    <ChevronDown :size="17" aria-hidden="true" />
    <slot />
  </span>
</template>

<style scoped>
.wrapping-select { position: relative; display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: 46px; min-width: 0; border-radius: var(--radius-sm); border: 1px solid var(--line); padding: 10px 14px; font-size: var(--font-body); font-weight: 500; color: var(--primary); background: var(--surface); }
.wrapping-select .selection { min-width: 0; line-height: 1.4; overflow-wrap: anywhere; }
.wrapping-select svg { flex: none; }
.wrapping-select:focus-within { outline: 2px solid var(--primary); outline-offset: -2px; }
.wrapping-select :slotted(select) { position: absolute; inset: 0; min-height: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.wrapping-select :slotted(select:disabled) { cursor: default; }
</style>
