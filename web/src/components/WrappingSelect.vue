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
.wrapping-select { position: relative; display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: var(--control-height); min-width: 0; border-radius: var(--radius-sm); border: 1px solid var(--line); padding: 10px 14px; font-size: var(--font-body); font-weight: 500; color: var(--primary); background: var(--surface); }
.wrapping-select .selection { min-width: 0; line-height: 1.4; overflow-wrap: anywhere; }
.wrapping-select svg { flex: none; }
.wrapping-select:focus-within { border-color: var(--primary); box-shadow: var(--focus-ring); }
.wrapping-select :slotted(select) { position: absolute; inset: 0; min-height: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.wrapping-select:has(select:disabled) { color: var(--muted); background-color: var(--surface-3); }
.wrapping-select :slotted(select:disabled) { cursor: not-allowed; }
</style>
