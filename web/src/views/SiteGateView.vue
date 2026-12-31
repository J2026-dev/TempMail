<script setup>
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowRight, KeyRound, LockKeyhole, ShieldCheck } from 'lucide-vue-next';
import { api } from '../lib/api.js';
import { safeInternalPath } from '../lib/navigation.js';
import { appState, loadAppState } from '../lib/store.js';
import { toastError } from '../lib/toast.js';

const route = useRoute();
const router = useRouter();
const password = ref('');
const loading = ref(false);
const errorText = ref('');
const nextPath = safeInternalPath(route.query.next, '/');

onMounted(async () => {
  try { await loadAppState(); }
  catch (error) {
    errorText.value = error.message;
    return;
  }
  if (!appState.site.enabled || !appState.site.locked) router.replace(nextPath);
});

async function unlock() {
  if (!password.value) return;
  loading.value = true;
  errorText.value = '';
  try {
    await api('/api/site/unlock', { method: 'POST', body: { password: password.value } });
    await loadAppState(true);
    await router.replace(nextPath);
  } catch (error) {
    errorText.value = error.message;
    toastError(error);
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="site-gate access-page">
    <section class="gate-panel access-panel">
      <div class="gate-seal"><LockKeyhole :size="25" /></div>
      <h1>解锁私密站点</h1>
      <p class="access-hint">请输入管理员设置的访问密码。解锁后，这台设备可在 7 天内免密访问本站。</p>
      <form class="gate-form" @submit.prevent="unlock">
        <label class="field">
          <span>访问密码</span>
          <input v-model="password" :aria-describedby="errorText ? 'gate-error' : undefined" :aria-invalid="!!errorText" @input="errorText = ''" class="input" type="password" autocomplete="current-password" maxlength="256" required autofocus placeholder="输入站点访问密码">
        </label>
        <p v-if="errorText" id="gate-error" class="gate-error form-error" role="alert">{{ errorText }}</p>
        <button class="btn primary" type="submit" :disabled="loading || !password">
          <span>{{ loading ? '正在验证…' : '解锁邮局' }}</span>
          <ArrowRight v-if="!loading" :size="16" />
        </button>
      </form>
      <div class="gate-facts">
        <span><ShieldCheck :size="14" /> 独立站点门禁</span>
        <span><KeyRound :size="14" /> 密码不会发送到第三方</span>
      </div>
    </section>
  </div>
</template>

<style scoped>
.gate-seal { display: grid; place-items: center; width: 50px; height: 50px; border-radius: var(--radius); background: var(--primary-soft); color: var(--primary); margin-bottom: 20px; }
.gate-facts { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; padding-top: 18px; margin-top: 24px; border-top: 1px solid var(--line-soft); }
.gate-facts span { line-height: 1.6; display: flex; gap: 6px; align-items: center; color: var(--muted); font-size: var(--font-caption); }
</style>
