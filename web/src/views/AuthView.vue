<script setup>
import { computed, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ArrowLeft, ArrowRight, AtSign, KeyRound, Mail, ShieldCheck, UserRound } from 'lucide-vue-next';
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
  if (mode.value === 'register') return '账户可用于管理多个长期邮箱。注册开放状态由管理员控制。';
  if (mode.value === 'mailbox') return '使用邮箱地址与创建时显示的密码登录，只访问这一个信箱。';
  return '使用管理员或用户账户登录，统一管理名下全部邮箱。';
});
const submitText = computed(() => mode.value === 'register' ? '创建账户并登录' : '登录邮局');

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
  <div class="auth-page">
    <aside class="auth-aside">
      <div class="auth-topbar">
        <RouterLink to="/" class="auth-brand" aria-label="返回 Temp Mail 首页">
          <span class="brand-mark"><Mail :size="19" /></span>
          <span class="brand-copy"><strong>{{ appState.meta.appName }}</strong><small>自托管邮局</small></span>
        </RouterLink>
        <RouterLink to="/" class="auth-home-link"><ArrowLeft :size="14" /><span>返回首页</span></RouterLink>
      </div>
      <div class="auth-aside-copy">
        <span class="eyebrow">YOUR PRIVATE POST OFFICE</span>
        <h1>一扇门，通往<br>你的<em>邮局</em>。</h1>
        <p>用账户管理多个长期邮箱，也可以用单个邮箱的地址和密码直接进入收件箱。</p>
      </div>
      <div class="auth-facts">
        <span><ShieldCheck :size="16" /> 全程 HTTPS 加密</span>
        <span><KeyRound :size="16" /> 登录凭据仅服务端可读</span>
        <span><AtSign :size="16" /> 敏感操作额外校验</span>
      </div>
      <div class="auth-quote">
        <p>“临时”不意味着草率。每封信都值得被认真接住。</p>
        <span>TEMP MAIL · 自托管邮局</span>
      </div>
    </aside>

    <main class="auth-panel">
      <div class="auth-mobile-topbar">
        <RouterLink to="/" class="auth-brand" aria-label="返回 Temp Mail 首页">
          <span class="brand-mark"><Mail :size="18" /></span>
          <span class="brand-copy"><strong>{{ appState.meta.appName }}</strong><small>自托管邮局</small></span>
        </RouterLink>
        <RouterLink to="/" class="auth-home-link"><ArrowLeft :size="14" /><span>首页</span></RouterLink>
      </div>
      <div class="auth-form-wrap">
        <div class="auth-heading">
          <span class="eyebrow">WELCOME BACK</span>
          <h2>{{ mode === 'register' ? '创建一个邮局账户' : '登录你的邮局' }}</h2>
          <p>{{ hint }}</p>
        </div>

        <div v-if="mode !== 'register'" class="auth-switch" role="tablist" aria-label="登录方式">
          <button id="account-tab" type="button" role="tab" :aria-selected="mode === 'user'" :tabindex="mode === 'user' ? 0 : -1" :class="{ active: mode === 'user' }" @click="mode = 'user'"><UserRound :size="15" />账户登录</button>
          <button id="mailbox-tab" type="button" role="tab" :aria-selected="mode === 'mailbox'" :tabindex="mode === 'mailbox' ? 0 : -1" :class="{ active: mode === 'mailbox' }" @click="mode = 'mailbox'"><Mail :size="15" />邮箱登录</button>
        </div>

        <form class="auth-form" @submit.prevent="submit">
          <label v-if="mode === 'register'" class="field">
            <span>显示名称</span>
            <input v-model="displayName" class="input" maxlength="80" placeholder="怎么称呼你（可选）">
          </label>
          <label class="field">
            <span>{{ mode === 'mailbox' ? '邮箱地址' : '账户邮箱' }}</span>
            <input v-model.trim="email" class="input" type="email" autocomplete="username" required :placeholder="mode === 'mailbox' ? 'hello@example.com' : 'admin@example.com'">
          </label>
          <label class="field">
            <span>密码</span>
            <input v-model="password" class="input" type="password" autocomplete="current-password" minlength="1" required placeholder="输入密码">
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
          <strong>首次部署提示</strong>
          <p>管理员账户会在安装脚本结束时生成。如果忘记密码，可在 VPS 运行 <code>tempmail</code> 命令进入运维菜单重置。</p>
          <RouterLink v-if="appState.session?.role === 'admin'" to="/setup">进入安装向导</RouterLink>
        </div>
        <div class="auth-legal">继续即表示你同意仅在合法范围内使用本邮局，并遵守服务器所在地区法律。</div>
      </div>
    </main>
  </div>
</template>

<style scoped>
.auth-page { min-height: 100vh; display: grid; grid-template-columns: minmax(400px, .9fr) minmax(440px, 1.1fr); background: var(--surface); }
.auth-aside { min-height: 100vh; padding: 28px clamp(34px, 6vw, 86px) 44px; display: flex; flex-direction: column; color: #eef4fb; background:
  radial-gradient(circle at 84% 8%, rgba(96, 142, 201, .28), transparent 24rem),
  linear-gradient(145deg, #102f55, #09192d 74%); position: relative; overflow: hidden; }
.auth-aside::after { content: "MAIL"; position: absolute; right: -30px; bottom: -80px; font-family: var(--serif); font-size: 230px; color: rgba(255,255,255,.025); pointer-events: none; }
.auth-topbar { width: 100%; min-height: 46px; display: flex; align-items: center; justify-content: space-between; gap: 20px; }
.auth-brand { width: fit-content; display: flex; align-items: center; gap: 12px; }
.auth-brand .brand-mark { width: 40px; height: 40px; border-radius: 10px; }
.auth-brand .brand-copy strong { font-size: 19px; }
.auth-brand .brand-copy small { margin-top: 5px; font-size: 10px; letter-spacing: .15em; }
.auth-home-link { min-height: 36px; padding: 0 12px; display: inline-flex; align-items: center; gap: 7px; border: 1px solid rgba(226, 235, 245, .24); border-radius: 999px; color: #c7d8ea; background: rgba(255, 255, 255, .045); font-size: 12px; white-space: nowrap; transition: .16s ease; }
.auth-home-link:hover { color: #fff; border-color: rgba(226, 235, 245, .48); background: rgba(255, 255, 255, .09); }
.auth-topbar .auth-brand .brand-mark { border-color: rgba(226, 235, 245, .38); background: rgba(255, 255, 255, .08); color: #f2f7fd; backdrop-filter: blur(8px); }
.auth-topbar .auth-brand .brand-copy strong { color: #f4f8fd; }
.auth-topbar .auth-brand .brand-copy small { color: #9eb6cf; }
.auth-mobile-topbar { display: none; }
.auth-aside-copy { margin: auto 0; max-width: 600px; }
.auth-aside-copy .eyebrow { color: #93b8e3; }
.auth-aside-copy h1 { margin: 17px 0 22px; font-family: var(--serif); font-size: clamp(42px, 5vw, 72px); font-weight: 400; line-height: 1.04; letter-spacing: -.045em; }
.auth-aside-copy em { color: #93b8e3; font-style: italic; }
.auth-aside-copy p { max-width: 440px; color: #b5c8de; font-size: 15px; line-height: 1.8; }
.auth-facts { display: flex; flex-wrap: wrap; gap: 14px 20px; color: #a9bed5; font-size: 13px; }
.auth-facts span { display: flex; align-items: center; gap: 7px; }
.auth-quote { margin-top: 35px; padding-top: 20px; border-top: 1px solid rgba(255,255,255,.12); }
.auth-quote p { margin: 0 0 6px; font-family: var(--serif); font-size: 16px; font-style: italic; color: #d4e0ed; }
.auth-quote span { color: #91a9c1; font-size: 10px; letter-spacing: .1em; }
.auth-panel { min-height: 100vh; display: grid; place-items: center; padding: 58px 28px 40px; background:
  linear-gradient(90deg, transparent calc(50% - .5px), var(--line-soft) 50%, transparent calc(50% + .5px)),
  var(--surface); }
.auth-form-wrap { width: min(460px, 100%); }
.auth-heading { margin-bottom: 26px; }
.auth-heading h2 { margin: 10px 0 9px; font-family: var(--serif); font-size: 39px; font-weight: 400; letter-spacing: -.035em; }
.auth-heading p { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.7; }
.auth-switch { margin-bottom: 24px; padding: 5px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 5px; border: 1px solid var(--line-soft); border-radius: 13px; background: var(--surface-2); box-shadow: inset 0 1px 2px rgba(24, 45, 52, .04); }
.auth-switch button { min-width: 0; min-height: 46px; padding: 0 16px; display: flex; align-items: center; justify-content: center; gap: 8px; border: 0; border-radius: 9px; background: transparent; color: var(--muted); font-size: 14px; font-weight: 600; letter-spacing: .01em; white-space: nowrap; transition: color .15s ease, background .15s ease, box-shadow .15s ease; }
.auth-switch button:hover { color: var(--ink); background: color-mix(in srgb, var(--surface) 60%, transparent); }
.auth-switch button.active { color: var(--primary); font-weight: 700; background: var(--surface); box-shadow: 0 1px 2px rgba(24, 45, 52, .08), 0 6px 18px rgba(24, 45, 52, .06); }
.auth-form { display: grid; gap: 18px; }
.auth-form .field { gap: 8px; }
.auth-form .field > span { font-size: 13px; font-weight: 700; }
.auth-form .input { min-height: 48px; padding: 11px 13px; background: var(--surface); }
.auth-submit { min-height: 49px; margin-top: 4px; font-size: 14px; }
.auth-bottom-note { margin-top: 19px; color: var(--muted); font-size: 13px; text-align: center; }
.auth-bottom-note button { padding: 0; border: 0; background: none; color: var(--primary); font-weight: 600; }
.auth-admin-tip { margin-top: 24px; padding: 14px 16px; border: 1px solid var(--line); border-left: 3px solid var(--blue); background: var(--blue-soft); color: var(--ink-soft); }
.auth-admin-tip strong { font-size: 13px; }
.auth-admin-tip p { margin: 4px 0 0; font-size: 12px; line-height: 1.65; }
.auth-admin-tip code { padding: 1px 5px; border-radius: 4px; background: color-mix(in srgb, var(--primary) 10%, var(--surface)); color: var(--primary); font-family: "Cascadia Code", Consolas, monospace; }
.auth-admin-tip a { display: inline-block; margin-top: 7px; color: var(--primary); font-size: 12px; font-weight: 700; }
.auth-legal { margin-top: 28px; padding-top: 17px; border-top: 1px solid var(--line-soft); color: var(--faint); font-size: 10px; line-height: 1.65; text-align: center; }
@media (max-width: 900px) {
  .auth-page { grid-template-columns: 1fr; }
  .auth-aside { display: none; }
  .auth-panel { min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: flex-start; padding: 22px 22px 38px; }
  .auth-mobile-topbar { width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: clamp(30px, 7vh, 54px); }
  .auth-mobile-topbar .auth-brand { color: var(--ink); }
  .auth-mobile-topbar .auth-brand .brand-copy strong { color: var(--ink); }
  .auth-mobile-topbar .auth-brand .brand-copy small { color: var(--muted); }
  .auth-mobile-topbar .auth-brand .brand-mark { border-color: var(--ink); background: var(--ink); color: var(--surface); }
  .auth-mobile-topbar .auth-home-link { border-color: var(--line); color: var(--ink-soft); background: var(--surface); }
  .auth-mobile-topbar .auth-home-link:hover { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
  .auth-form-wrap { width: min(460px, 100%); margin: auto 0; }
}
@media (max-width: 480px) {
  .auth-panel { padding-inline: 18px; }
  .auth-mobile-topbar { margin-bottom: 28px; }
  .auth-home-link { min-height: 34px; padding: 0 10px; }
  .auth-home-link span { display: none; }
  .auth-heading h2 { font-size: 32px; }
  .auth-switch button { padding: 0 10px; font-size: 13px; }
  .auth-facts { font-size: 12px; }
}
</style>
