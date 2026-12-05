<script setup>
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowRight, KeyRound, LockKeyhole, Mail, ShieldCheck } from 'lucide-vue-next';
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
  await loadAppState(true);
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
  <div class="site-gate">
    <div class="gate-ambient" aria-hidden="true"></div>
    <main class="gate-panel">
      <div class="gate-brand">
        <span class="brand-mark"><Mail :size="18" /></span>
        <span class="brand-copy"><strong>{{ appState.meta.appName }}</strong><small>PRIVATE POST OFFICE</small></span>
      </div>
      <div class="gate-seal"><LockKeyhole :size="24" /></div>
      <span class="eyebrow">PRIVATE SITE</span>
      <h1>这间邮局已上锁。</h1>
      <p>请输入管理员设置的访问密码。通过后会在这台设备上保持 7 天，期间无需重复输入。</p>
      <form class="gate-form" @submit.prevent="unlock">
        <label class="field">
          <span>访问密码</span>
          <input v-model="password" class="input" type="password" autocomplete="current-password" maxlength="256" required autofocus placeholder="输入站点访问密码">
        </label>
        <p v-if="errorText" class="gate-error">{{ errorText }}</p>
        <button class="btn primary" type="submit" :disabled="loading || !password">
          <span>{{ loading ? '正在验证…' : '解锁邮局' }}</span>
          <ArrowRight v-if="!loading" :size="16" />
        </button>
      </form>
      <div class="gate-facts">
        <span><ShieldCheck :size="14" /> 独立站点门禁</span>
        <span><KeyRound :size="14" /> 密码不会发送到第三方</span>
      </div>
    </main>
  </div>
</template>

<style scoped>
.site-gate { min-height: 100vh; padding: 24px; display: grid; place-items: center; position: relative; overflow: hidden; background:
  radial-gradient(circle at 18% 15%, var(--primary-soft), transparent 28rem),
  linear-gradient(135deg, var(--surface), var(--surface-2)); }
.gate-ambient { position: absolute; width: 540px; height: 540px; right: -210px; bottom: -260px; border: 1px solid var(--line); border-radius: 50%; box-shadow: 0 0 0 70px color-mix(in srgb, var(--line) 30%, transparent), 0 0 0 140px color-mix(in srgb, var(--line) 16%, transparent); }
.gate-panel { width: min(520px, 100%); padding: clamp(28px, 6vw, 48px); position: relative; z-index: 1; border: 1px solid var(--line); border-radius: 18px; background: color-mix(in srgb, var(--surface) 94%, transparent); box-shadow: var(--shadow); }
.gate-brand { display: flex; align-items: center; gap: 11px; margin-bottom: 45px; }
.gate-seal { width: 52px; height: 52px; margin-bottom: 24px; display: grid; place-items: center; border-radius: 50%; color: #fff; background: var(--primary-strong); box-shadow: 0 0 0 8px var(--primary-soft); }
.gate-panel h1 { margin: 9px 0 12px; font-family: var(--serif); font-size: clamp(34px, 7vw, 48px); font-weight: 400; line-height: 1.05; letter-spacing: -.04em; }
.gate-panel > p { margin: 0; max-width: 430px; color: var(--muted); font-size: 12px; line-height: 1.75; }
.gate-form { margin-top: 29px; display: grid; gap: 14px; }
.gate-form .input { min-height: 48px; }
.gate-form .btn { min-height: 48px; justify-content: space-between; }
.gate-error { margin: 0; color: var(--coral); font-size: 11px; }
.gate-facts { margin-top: 30px; padding-top: 19px; display: flex; flex-wrap: wrap; gap: 10px 18px; border-top: 1px solid var(--line-soft); color: var(--muted); font-size: 9px; }
.gate-facts span { display: flex; align-items: center; gap: 6px; }
@media (max-width: 520px) {
  .site-gate { padding: 12px; align-items: start; padding-top: 8vh; }
  .gate-panel { padding: 27px 22px; }
  .gate-brand { margin-bottom: 34px; }
}
</style>
