<script setup>
import ThemedSelect from './ThemedSelect.vue';
import WrappingSelect from './WrappingSelect.vue';

defineProps({
  modelValue: { type: String, default: '' },
  domains: { type: Array, required: true },
  placeholder: { type: String, default: '暂无可用域名' }
});
defineEmits(['update:modelValue']);
</script>

<template>
  <WrappingSelect class="domain-select" :text="modelValue ? '@' + modelValue : placeholder">
    <ThemedSelect :value="modelValue" :disabled="!domains.length" required aria-label="邮箱域名"
      @change="$emit('update:modelValue', $event.target.value)">
      <option v-if="!domains.length" value="">{{ placeholder }}</option>
      <option v-for="item in domains" :key="item" :value="item">@{{ item }}</option>
    </ThemedSelect>
  </WrappingSelect>
</template>

<style scoped>
.domain-select { background: var(--surface-2); }
</style>
