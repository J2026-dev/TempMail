<script setup>
import { LoaderCircle, TriangleAlert } from 'lucide-vue-next';
import BaseModal from './BaseModal.vue';

defineProps({
  title: { type: String, default: '确认操作' },
  message: { type: String, default: '此操作无法撤销。' },
  confirmText: { type: String, default: '确认' },
  danger: { type: Boolean, default: false },
  busy: { type: Boolean, default: false }
});
const emit = defineEmits(['close', 'confirm']);
</script>

<template>
  <BaseModal :title="title" :closeable="!busy" @close="emit('close')">
    <div class="confirm-copy">
      <span class="confirm-icon" :class="{ danger }"><TriangleAlert :size="21" /></span>
      <p>{{ message }}</p>
    </div>
    <template #footer>
      <button class="btn ghost" type="button" :disabled="busy" @click="emit('close')">取消</button>
      <button class="btn" :class="{ danger }" type="button" :disabled="busy" @click="emit('confirm')">
        <LoaderCircle v-if="busy" class="spin" :size="15" />{{ busy ? '正在处理…' : confirmText }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.confirm-copy { display: flex; gap: 14px; align-items: flex-start; }
.confirm-copy p { margin: 1px 0 0; color: var(--ink-soft); line-height: 1.7; }
.confirm-icon { flex: 0 0 auto; width: 42px; height: 42px; display: grid; place-items: center; border-radius: 50%; color: var(--amber); background: var(--amber-soft); }
.confirm-icon.danger { color: var(--coral); background: var(--coral-soft); }
.spin { animation: spin .7s linear infinite; }
</style>