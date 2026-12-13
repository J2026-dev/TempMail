<script setup>
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowRight, Mail, UserRound } from 'lucide-vue-next';
import { api } from '../lib/api.js';
import { safeInternalPath } from '../lib/navigation.js';
import { appState, loadAppState } from '../lib/store.js';
import { toastError } from '../lib/toast.js';

const route = useRoute();
const router = useRouter();
const mode = ref('user');
const email = ref('');
const password = ref('');
const displayName = ref('');
const loading = ref(false);
const hint = computed(() => {
  if (mode.value === 'register') return '注册后，可以在一个账户中管理多个邮箱。';
  if (mode.value === 'mailbox') return '输入邮箱地址和邮箱密码，只访问这个邮箱。';
  return '使用账户邮箱和密码，管理名下的所有邮箱。';
});
const submitText = computed(() => mode.value === 'register' ? '创建账户并登录' : '登录邮局');

function switchTab(event) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const first = event.key === 'Home' || (event.key !== 'End' && mode.value === 'mailbox');
  mode.value = first ? 'user' : 'mailbox';
  document.getElementById(first ? 'account-tab' : 'mailbox-tab')?.focus();
}

async function submit() {
  loading.value = true;
  try {
    let data;
    if (mode.value === 'register') {
      data = await api('/api/auth/register', { method: 'POST', body: { email: email.value, password: password.value, displayName: displayName.value } });
    } else {
      data = await api('/api/auth/login', { method: 'POST', body: { type: mode.value === 'mailbox' ? 'mailbox' : 'user', email: email.value, password: password.value } });
    }
    if (data.csrf) localStorage.setItem('tm_csrf', data.csrf);
    await loadAppState(true);
    await router.replace(safeInternalPath(route.query.next));
  } catch (error) { toastError(error); }
  finally { loading.value = false; }
}
</script>

<template>
  <div class="auth-page access-page">
    <section class="auth-form-wrap access-panel">
      <h1>{{ mode === 'register' ? '创建账户' : '登录' }}</h1>
      <div v-if="mode !== 'register'" class="auth-switch" role="tablist" @keydown="switchTab" aria-label="登录方式">
        <button id="account-tab" type="button" role="tab" :aria-selected="mode === 'user'" :tabindex="mode === 'user' ? 0 : -1" :class="{ active: mode === 'user' }" @click="mode = 'user'"><UserRound :size="15" />账户登录</button>
        <button id="mailbox-tab" type="button" role="tab" :aria-selected="mode === 'mailbox'" :tabindex="mode === 'mailbox' ? 0 : -1" :class="{ active: mode === 'mailbox' }" @click="mode = 'mailbox'"><Mail :size="15" />邮箱登录</button>
      </div>

      <p class="access-hint">{{ hint }}</p>
      <form class="auth-form" @submit.prevent="submit">
        <label v-if="mode === 'register'" class="field">
          <span>显示名称</span>
          <input v-model="displayName" class="input" maxlength="80" placeholder="怎么称呼你（可选）">
        </label>
        <label class="field">
          <span>{{ mode === 'mailbox' ? '邮箱地址' : '账户邮箱' }}</span>
          <input v-model.trim="email" class="input" type="email" autocomplete="username" required placeholder="name@example.com">
        </label>
        <label class="field">
          <span>{{ mode === 'mailbox' ? '邮箱密码' : '账户密码' }}</span>
          <input v-model="password" class="input" type="password" :autocomplete="mode === 'register' ? 'new-password' : 'current-password'" minlength="1" required placeholder="输入密码">
          <small v-if="mode === 'register'">至少 10 个字符。</small>
        </label>
        <button class="btn primary auth-submit" :disabled="loading">
          {{ loading ? '正在验证…' : submitText }} <ArrowRight v-if="!loading" :size="16" />
        </button>
      </form>

      <div v-if="mode !== 'register' && appState.meta.registrationEnabled" class="auth-bottom-note">
        还没有账户？<button type="button" @click="mode = 'register'">立即注册</button>
      </div>
      <div v-if="mode === 'register'" class="auth-bottom-note">
        已有账户？<button type="button" @click="mode = 'user'">返回登录</button>
      </div>
      <div v-if="mode === 'user'" class="auth-admin-tip">
        <strong>首次部署</strong>
        <p>管理员账户会在安装脚本结束时生成。如果忘记密码，可在 VPS 运行 <code>tempmail</code> 命令进入运维菜单重置。</p>
        <RouterLink v-if="appState.session?.role === 'admin'" to="/setup">进入安装向导</RouterLink>
      </div>
      <div class="auth-legal">请合法使用本服务，并遵守服务器所在地区的法律。</div>
    </section>
  </div>
</template>

<style scoped>
.auth-switch { margin-top: 22px; display: grid; grid-template-columns: 1fr 1fr; gap: 4px; border-radius: 10px; padding: 4px; background: var(--surface-3); }
.auth-switch button { display: flex; align-items: center; justify-content: center; gap: 7px; min-height: 42px; padding: 0; font-size: var(--font-label); color: var(--ink-soft); background: transparent; border: 0; border-radius: var(--radius-sm); }
.auth-switch button.active { color: var(--on-primary); background: var(--primary); font-weight: 650; }
.auth-bottom-note { margin-top: 18px; text-align: center; font-size: var(--font-label); }
.auth-bottom-note button, .auth-admin-tip a { border: 0; background: transparent; color: var(--primary); padding: 4px; font-weight: 650; text-decoration: underline; text-underline-offset: 4px; }
.auth-admin-tip { margin-top: 22px; border-top: 1px solid var(--line-soft); padding-top: 18px; font-size: var(--font-control); }
.auth-admin-tip p { margin: 4px 0; color: var(--muted); }
.auth-admin-tip code { color: var(--ink-soft); background: var(--surface-2); }
.auth-legal { margin-top: 18px; color: var(--muted); font-size: var(--font-caption); }
</style>
