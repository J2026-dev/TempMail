<script setup>
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  ArrowRight, Check, ChevronDown, Clipboard, Inbox, LoaderCircle, RefreshCw,
  Send, ShieldCheck
} from 'lucide-vue-next';
import DomainSelect from '../components/DomainSelect.vue';
import EnvelopeArt from '../components/EnvelopeArt.vue';
import { api } from '../lib/api.js';
import { appState, loadAppState } from '../lib/store.js';
import { toast, toastError } from '../lib/toast.js';

const router = useRouter();
const domains = ref([]);
const prefix = ref('');
const domain = ref('');
const ttl = ref(24);
const loading = ref(false);
const created = ref(null);
const copied = ref(false);
const domainLoading = ref(true);
const domainError = ref('');
const periods = [
  [1, '1 小时'], [24, '24 小时'], [72, '3 天'], [168, '7 天'], [720, '30 天'], ['permanent', '永久']
];
const features = [
  { icon: Inbox, title: '即时收信', text: '收件箱自动刷新，支持图文邮件、附件和验证码识别。' },
  { icon: Send, title: '双向通信', text: '可写信、回复和转发，未写完的邮件可以存为草稿。' },
  { icon: ShieldCheck, title: '自主管理', text: '邮件存放在自己的服务器上，邮箱可限时使用或永久保留。' }
];
const address = computed(() => prefix.value && domain.value ? prefix.value + '@' + domain.value : '');
const accountTarget = computed(() => {
  if (appState.session?.role === 'admin') return '/admin';
  return appState.session?.userId || appState.session?.mailboxId ? '/mail' : '/login';
});
async function loadDomains() {
  domainLoading.value = true;
  domainError.value = '';
  try {
    domains.value = await api('/api/mailboxes/domains/public');
    domain.value = domains.value[0] || '';
  } catch (error) {
    domainError.value = error.message || '域名加载失败';
  } finally { domainLoading.value = false; }
}
onMounted(loadDomains);

async function createMailbox() {
  if (loading.value) return;
  if (!domain.value) return toast('管理员尚未完成邮箱域名安装', 'error');
  loading.value = true;
  try {
    const body = { prefix: prefix.value, domain: domain.value };
    if (ttl.value === 'permanent') body.permanent = true;
    else body.ttlHours = Number(ttl.value);
    const result = await api('/api/auth/temp', { method: 'POST', body });
    if (result.csrf) localStorage.setItem('tm_csrf', result.csrf);
    created.value = result;
    await loadAppState(true);
    toast(`${result.mailbox?.permanent ? '永久' : '临时'}邮箱已创建，可以开始收信`);
  } catch (error) { toastError(error); }
  finally { loading.value = false; }
}
async function enterMailbox() {
  if (!created.value) return;
  await router.push(`/mail/${created.value.mailbox.id}`);
}
async function copyCredentials() {
  if (!created.value) return;
  const expiry = created.value.mailbox.permanent || !created.value.mailbox.expiresAt
    ? '永久有效'
    : new Date(created.value.mailbox.expiresAt).toLocaleString('zh-CN');
  try {
    await navigator.clipboard.writeText(`邮箱：${created.value.mailbox.address}\n密码：${created.value.password}\n到期：${expiry}`);
  } catch {
    return toast('无法自动复制，请手动保存邮箱地址和密码', 'error');
  }
  copied.value = true;
  toast('邮箱和密码已复制');
  setTimeout(() => { copied.value = false; }, 1800);
}
</script>

<template>
  <div class="landing-page">
    <section id="quick-create" class="landing-hero" aria-labelledby="create-title">
      <div class="intro">
        <h1 id="create-title">{{ created ? '邮箱已创建' : '创建临时邮箱' }}</h1>
        <p v-if="!created">无需注册，选好地址和有效期即可收发邮件。</p>
        <p v-else>密码仅显示一次，请先保存地址和密码再进入收件箱。</p>
      </div>
      <EnvelopeArt class="hero-art" />
      <form v-if="!created" class="quick-form" @submit.prevent="createMailbox">
        <div class="field">
          <label for="quick-prefix">邮箱地址</label>
          <div class="address-input">
            <input id="quick-prefix" v-model="prefix" class="input" maxlength="64" placeholder="输入前缀，留空随机生成" autocomplete="off" aria-describedby="address-preview">
            <DomainSelect v-model="domain" :domains="domains" :placeholder="domainLoading ? '正在加载…' : '暂无可用域名'" />
          </div>
          <output v-if="address" id="address-preview" for="quick-prefix">{{ address }}</output>
          <div v-if="domainError" class="domain-error" role="alert">
            <span>无法加载域名。{{ domainError }}</span>
            <button class="btn sm" type="button" @click="loadDomains"><RefreshCw :size="15" />重试</button>
          </div>
          <small v-else-if="!domainLoading && !domains.length">还没有可用的邮箱域名，请联系管理员完成配置。</small>
        </div>
        <fieldset class="duration">
          <legend>有效期</legend>
          <div class="periods">
            <label v-for="[value, label] in periods" :key="value">
              <input v-model="ttl" type="radio" name="period" :value="value">
              <span>{{ label }}</span>
            </label>
          </div>
        </fieldset>
        <button class="btn primary quick-submit" type="submit" :disabled="loading || !domain">
          <LoaderCircle v-if="loading" class="spin" :size="19" />
          {{ loading ? '正在创建…' : '创建邮箱' }} <ArrowRight v-if="!loading" :size="19" />
        </button>
      </form>
      <div v-else class="quick-form" role="status">
        <dl class="credentials">
          <div><dt>邮箱地址</dt><dd>{{ created.mailbox.address }}</dd></div>
          <div><dt>访问密码</dt><dd class="mono">{{ created.password }}</dd></div>
          <div><dt>有效期</dt><dd>{{ created.mailbox.permanent || !created.mailbox.expiresAt ? '永久有效' : new Date(created.mailbox.expiresAt).toLocaleString('zh-CN') }}</dd></div>
        </dl>
        <div class="result-actions">
          <button class="btn" type="button" @click="copyCredentials">
            <Check v-if="copied" :size="17" /><Clipboard v-else :size="17" />{{ copied ? '已复制' : '复制凭据' }}
          </button>
          <button class="btn primary" type="button" @click="enterMailbox">进入收件箱 <ArrowRight :size="17" /></button>
        </div>
      </div>
    </section>

    <section id="features" aria-label="功能介绍">
      <div class="feature-grid">
        <article v-for="feature in features" :key="feature.title">
          <component :is="feature.icon" :size="27" :stroke-width="1.8" aria-hidden="true" />
          <div><h2>{{ feature.title }}</h2><p>{{ feature.text }}</p></div>
        </article>
      </div>
    </section>

    <section id="workflow">
      <div>
        <h2>使用指南</h2>
        <RouterLink :to="accountTarget">
          {{ accountTarget === '/admin' ? '进入管理后台' : accountTarget === '/mail' ? '进入收件箱' : '已有邮箱？去登录' }}
          <ArrowRight :size="17" />
        </RouterLink>
      </div>
      <div class="guide">
        <details>
          <summary>如何创建和再次登录邮箱？<ChevronDown :size="19" /></summary>
          <p>选择域名和有效期，输入邮箱前缀或留空随机生成。创建后请保存地址与密码。下次选择「邮箱登录」即可继续使用。已有账户的用户也可以在收件箱侧栏绑定邮箱。</p>
        </details>
        <details>
          <summary>能在其他设备上接收新邮件通知吗？<ChevronDown :size="19" /></summary>
          <p>在设置中绑定 Telegram，即可收到新邮件通知。需要自动化处理邮件时，可通过 Agent API 使用受限密钥访问授权邮箱。</p>
        </details>
        <details>
          <summary>如何用自己的域名部署邮局？<ChevronDown :size="19" /></summary>
          <p>在服务器运行安装脚本，填写网页域名、邮箱域名与公网 IP。按安装向导配置 MX、SPF、DKIM、DMARC 和 PTR 记录。Caddy 自动申请 HTTPS 证书，邮件通过原生 SMTP 收发。</p>
        </details>
        <details>
          <summary>如何迁移和备份已有邮件？<ChevronDown :size="19" /></summary>
          <p>管理员可导入 Cloudflare Temp Email 的 SQLite、D1 导出或 SQL 数据，也可以安排加密备份，保存到本机或 WebDAV 后按需恢复。</p>
        </details>
      </div>
    </section>
    <footer><span>{{ appState.meta.appName }} · v{{ appState.meta.version }}</span><a href="#quick-create">返回顶部 ↑</a></footer>
  </div>
</template>

<style scoped>
.landing-page { background: var(--bg); color: var(--ink); overflow-wrap: anywhere; }
.landing-hero, .feature-grid, #workflow, footer { width: var(--page-width); margin-inline: auto; }
.landing-hero {
  display: grid;
  grid-template-columns: minmax(0, 1.18fr) minmax(0, 1fr);
  grid-template-areas: "intro art" "form art";
  align-items: center;
  gap: 24px clamp(36px, 6vw, 88px);
  padding-block: clamp(36px, 4vw, 56px);
}
.intro { grid-area: intro; align-self: end; }
.intro h1, h2, p { margin: 0; }
.intro h1 { font-size: clamp(36px, 3.5vw, 44px); line-height: 1.28; font-weight: 750; letter-spacing: -.04em; }
.intro p { text-wrap: balance; margin-top: var(--space-3); font-size: clamp(16px, 1.4vw, 18px); color: var(--ink-soft); }
.hero-art { grid-area: art; color: var(--primary); width: 100%; display: block; }
.quick-form {
  grid-area: form;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-self: start;
  gap: var(--space-5);
  padding: clamp(24px, 2.2vw, 32px);
  border-radius: var(--radius);
  border: 1px solid var(--line);
  background: var(--surface);
}
.quick-form .field > label, .duration legend { font-size: var(--font-body); color: var(--ink); letter-spacing: 0; font-weight: 600; }
.address-input { display: flex; flex-wrap: wrap; border-radius: var(--radius-sm); border: 1px solid var(--line); overflow: hidden; }
.address-input:focus-within { border-color: var(--primary); box-shadow: var(--focus-ring); }
.address-input .input { flex: 1 0 min(100%, 215px); min-height: 52px; padding-left: var(--space-4); border: 0; border-radius: 0; box-shadow: none; }
.address-input .domain-select { flex: 1 1 max-content; min-width: min(100%, 138px); max-width: 100%; min-height: 52px; padding: 0; border: 0; border-left: 1px solid var(--line-soft); border-radius: 0; }
.address-input .domain-select :deep(.themed-select) { min-height: inherit; border: 0; border-radius: 0; box-shadow: none; }
.address-input .domain-select :deep(.themed-select-trigger) { min-height: inherit; padding-inline: var(--space-4); }
.quick-form output { font-size: var(--font-control); color: var(--muted); font-weight: 400; }
.domain-error { display: flex; align-items: center; gap: 12px; color: var(--coral); font-size: var(--font-control); }
.domain-error .btn { flex: none; }
.duration, .duration legend { margin: 0; padding: 0; border: 0; min-width: 0; }
.periods { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: var(--space-2); margin-top: var(--space-2); }
.periods label { position: relative; display: grid; cursor: pointer; }
.periods input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; }
.periods span { display: grid; place-items: center; color: var(--ink-soft); height: 44px; font-size: var(--font-label); border: 1px solid var(--line); border-radius: var(--radius-sm); transition: background .15s ease; }
.periods label:hover span { background: var(--surface-2); }
.periods input:checked + span { background: var(--primary-soft); border-color: var(--primary); box-shadow: inset 0 0 0 .5px var(--primary); color: var(--primary); font-weight: 650; }
.periods input:focus-visible + span { outline: 2px solid var(--primary); outline-offset: 2px; }
.quick-form .quick-submit { gap: 12px; min-height: 52px; margin-top: 4px; font-size: 17px; }
.credentials { display: grid; margin: 0; padding: 0; }
.credentials div { display: grid; grid-template-columns: 68px minmax(0, 1fr); gap: 12px; padding-block: 14px; }
.credentials div + div { border-top: 1px solid var(--line-soft); }
.credentials dt { color: var(--muted); }
.credentials dd { margin: 0; font-weight: 600; user-select: all; }
.result-actions { display: flex; gap: 12px; flex-wrap: wrap; }
.result-actions .btn { min-height: 48px; flex: 1 0 auto; }
#features { background: var(--surface); border-block: 1px solid var(--line-soft); }
.feature-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: clamp(24px, 4vw, 64px); padding-block: 36px; }
.feature-grid article { display: flex; gap: 16px; }
.feature-grid svg { color: var(--primary); background: var(--primary-soft); border-radius: 10px; padding: 10px; width: 44px; height: 44px; flex: none; }
.feature-grid h2 { font-size: 19px; margin-bottom: 6px; }
.feature-grid p { text-wrap: pretty; }
.feature-grid p, .guide p { font-size: var(--font-body); line-height: 1.75; color: var(--muted); }
#workflow { display: grid; grid-template-columns: 1fr 2fr; gap: 24px; padding-block: 48px; }
#workflow h2 { font-size: 30px; }
#workflow a { display: inline-flex; align-items: center; gap: 8px; margin-top: 14px; color: var(--primary); font-weight: 600; }
.guide details { border-bottom: 1px solid var(--line-soft); }
.guide details:first-child { border-top: 1px solid var(--line-soft); }
.guide summary { display: flex; justify-content: space-between; gap: 12px; align-items: center; list-style: none; padding-block: 20px; font-size: 17px; font-weight: 600; cursor: pointer; }
.guide summary::-webkit-details-marker { display: none; }
.guide summary svg { flex: none; }
.guide details[open] svg { transform: rotate(180deg); }
.guide p { margin: 0 0 22px; }
footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-block: 26px; border-top: 1px solid var(--line-soft); color: var(--muted); font-size: var(--font-control); }
footer a { flex: none; }
@media (max-width: 1000px) {
  .landing-hero { grid-template-columns: minmax(0, 1.35fr) minmax(0, 1fr); column-gap: 18px; }
  .periods { grid-template-columns: repeat(3, 1fr); }
  .feature-grid article { flex-direction: column; gap: 10px; }
}
@media (max-width: 740px) {
  .landing-hero { grid-template-columns: 1fr; grid-template-areas: "intro" "form"; position: relative; padding-block: 36px; gap: 20px; }
  .hero-art { position: absolute; top: 26px; right: 0; width: 106px; }
  .intro h1 { font-size: clamp(32px, 8.5vw, 40px); padding-right: 90px; }
  .intro p { margin-top: 24px; }
  .feature-grid, #workflow { grid-template-columns: 1fr; padding-block: 36px; }
  .feature-grid article { flex-direction: row; gap: 16px; }
  .feature-grid h2 { margin-bottom: 4px; font-size: 18px; }
  .feature-grid p { font-size: var(--font-label); }
  #workflow h2 { font-size: 24px; }
  #workflow a { margin-top: 6px; }
  .guide summary { font-size: var(--font-body); }
  .quick-form { gap: 18px; padding: 18px 16px; }
  .address-input { flex-direction: column; flex-wrap: nowrap; }
  .address-input .input, .address-input .domain-select { flex: none; width: 100%; }
  .address-input .domain-select { border-left: 0; border-top: 1px solid var(--line-soft); }
  .credentials div { grid-template-columns: 1fr; gap: 4px; }
  .result-actions .btn { flex-basis: 100%; }
  .address-input .input, .address-input .domain-select { min-height: 48px; }
}
@media (max-width: 350px) {
  .intro h1 { font-size: 29px; padding-right: 72px; }
  .hero-art { width: 82px; }
}
</style>
