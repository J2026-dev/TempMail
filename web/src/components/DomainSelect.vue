<script setup>
import { ChevronDown } from 'lucide-vue-next';

defineProps({
  modelValue: { type: String, default: '' },
  domains: { type: Array, required: true },
  placeholder: { type: String, default: '暂无可用域名' }
});
defineEmits(['update:modelValue']);
</script>

<template>
  <!-- Keep the native picker and keyboard controls. Its visible label can wrap. -->
  <div class="domain-select">
    <span aria-hidden="true">{{ modelValue ? '@' + modelValue : placeholder }}</span>
    <ChevronDown :size="17" aria-hidden="true" />
    <select :value="modelValue" :disabled="!domains.length" required aria-label="邮箱域名"
      @change="$emit('update:modelValue', $event.target.value)">
      <option v-if="!domains.length" value="">{{ placeholder }}</option>
      <option v-for="item in domains" :key="item" :value="item">@{{ item }}</option>
    </select>
  </div>
</template>

<style scoped>
.domain-select { position: relative; display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-height: 46px; min-width: 0; border-radius: var(--radius-sm); border: 1px solid var(--line); padding: 10px 14px; font-size: var(--font-body); font-weight: 500; color: var(--primary); background: var(--surface-2); }
.domain-select span { min-width: 0; line-height: 1.4; overflow-wrap: anywhere; }
.domain-select svg { flex: none; }
.domain-select:focus-within { outline: 2px solid var(--primary); outline-offset: -2px; }
.domain-select select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
.domain-select select:disabled { cursor: default; }
</style>
