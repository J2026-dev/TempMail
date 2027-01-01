<script setup>
import { ref } from 'vue';
import { Link2, LoaderCircle } from 'lucide-vue-next';
import { api } from '../lib/api.js';
import { loadAppState } from '../lib/store.js';
import { toast, toastError } from '../lib/toast.js';

const emit = defineEmits(['claimed', 'busy']);
const address = ref('');
const password = ref('');
const busy = ref(false);

async function claim() {
  if (busy.value || !address.value || !password.value) return;
  busy.value = true;
  emit('busy', true);
  try {
    const mailbox = await api('/api/mailboxes/claim', { method: 'POST', body: { address: address.value, password: password.value } });
    address.value = '';
    password.value = '';
    toast('邮箱已绑定到当前账户');
    try {
      const state = await loadAppState(true);
      if (!state.mailboxes.some((box) => box.id === mailbox.id)) throw new Error('Mailbox list did not refresh');
    }
    catch { toast('邮箱已绑定，但列表刷新失败。请重新加载页面。', 'error'); }
    emit('claimed', mailbox);
  } catch (error) {
    password.value = '';
    toastError(error);
  } finally {
    busy.value = false;
    emit('busy', false);
  }
}
</script>

<template>
  <form class="claim-mailbox-form" @submit.prevent="claim">
    <p class="muted small">输入尚未绑定账户的邮箱地址及邮箱密码。绑定不会更换邮箱密码或撤销已有授权。如需独占，请在绑定后重置邮箱密码。</p>
    <div class="claim-mailbox-fields">
      <label class="field">
        <span>邮箱地址</span>
        <input v-model.trim="address" class="input mono" type="email" name="username" autocomplete="username" maxlength="320" placeholder="inbox@example.com" :disabled="busy" required>
      </label>
      <label class="field">
        <span>邮箱密码</span>
        <input v-model="password" class="input" type="password" name="password" autocomplete="current-password" maxlength="128" :disabled="busy" required>
      </label>
    </div>
    <button class="btn primary" type="submit" :disabled="busy">
      <LoaderCircle v-if="busy" class="spin" :size="15" /><Link2 v-else :size="15" />{{ busy ? '正在绑定…' : '绑定到我的账户' }}
    </button>
  </form>
</template>

<style scoped>
.claim-mailbox-form { display: grid; gap: 14px; }
.claim-mailbox-form p { margin: 0; }
.claim-mailbox-fields { display: grid; gap: 12px; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.claim-mailbox-form .btn { justify-self: start; }
@media (max-width: 600px) { .claim-mailbox-fields { grid-template-columns: minmax(0, 1fr); } }
</style>
