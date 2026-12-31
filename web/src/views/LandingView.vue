<script setup>
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  ArrowRight, Check, ChevronDown, Clipboard, Inbox, KeyRound, LoaderCircle, Paperclip, RefreshCw, Sparkles, Clock3,
  Send, ShieldCheck
} from 'lucide-vue-next';
import DomainSelect from '../components/DomainSelect.vue';
import EnvelopeArt from '../components/EnvelopeArt.vue';
import { api } from '../lib/api.js';
import { appState, loadAppState } from '../lib/store.js';
import { defaultMailboxHours, quickCreationState, temporaryPeriods } from '../lib/mailbox-creation.js';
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
const creation = computed(() => quickCreationState(appState));
const canCreate = computed(() => ['account', 'guest', 'temporary'].includes(creation.value));
const periods = computed(() => {
  const options = temporaryPeriods(appState.meta);
  if (creation.value === 'account' || creation.value === 'guest') options.push(['permanent', '永久']);
  return options;
});
const features = [
  { icon: Inbox, tone: 'primary', title: '新邮件，不错过', text: '收件箱自动刷新，图文邮件、附件和验证码都能清晰查看。' },
  { icon: Send, tone: 'blue', title: '有来信，也有回应', text: '写信、回复、转发一站完成。还没写完的想法，留在草稿里。' },
  { icon: ShieldCheck, tone: 'warm', title: '邮箱由你掌握', text: '为每次使用选择合适的有效期，邮件保存在自己的服务器。' }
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
watch(canCreate, allowed => {
  if (allowed && !created.value) {
    ttl.value = defaultMailboxHours(appState.meta);
    loadDomains();
  }
}, { immediate: true });
watch(periods, options => {
  if (!options.some(([value]) => value === ttl.value)) ttl.value = defaultMailboxHours(appState.meta);
});
async function reloadSettings() {
  try { await loadAppState(true); } catch (error) { toastError(error); }
}

async function createMailbox() {
  if (loading.value || !canCreate.value) return;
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
    toast(`${result.mailbox?.permanent ? '永久' : '临时'}邮箱已创建，${result.mailbox?.canReceive === false ? '管理员暂未开放收信' : '可以开始收信'}`);
  } catch (error) {
    toastError(error);
    if (['guest_permanent_disabled', 'temp_disabled', 'mailbox_session_create_forbidden'].includes(error.code)) await reloadSettings();
  }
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
        <div class="hero-eyebrow"><span><Sparkles :size="14" />给每一次连接，一个新地址</span><span class="hero-status"><i></i>随时收信</span></div>
        <h1 id="create-title" v-if="created">新邮箱，已就绪。</h1>
        <h1 id="create-title" v-else-if="canCreate">一个新邮箱，<br><span>即刻开始。</span></h1>
        <h1 id="create-title" v-else>欢迎使用<br><span>{{ appState.meta.appName }}</span></h1>
        <p v-if="created">密码仅显示一次，请先保存地址和密码再进入收件箱。</p>
        <p v-else-if="canCreate">{{ creation === 'account' ? '在当前账户下创建临时或永久邮箱。' : creation === 'guest' ? '无需注册，轻松创建临时或永久邮箱。' : '无需注册，选择有效期即可创建临时邮箱。' }}<br class="desktop-break">收信、整理和保存重要信息，都从这里开始。</p>
      </div>
      <div class="hero-visual" aria-hidden="true">
        <div class="visual-orbit"><i></i><i></i><i></i></div>
        <div class="visual-heading"><span class="visual-dots"><i></i><i></i><i></i></span><span>你的下一封来信</span><Inbox :size="16" /></div>
        <EnvelopeArt class="hero-art" />
        <div class="feature-float feature-code"><span class="float-icon"><KeyRound :size="17" /></span><span><strong>验证码识别</strong><small>提取后可一键复制</small></span></div>
        <div class="feature-float feature-attachments"><span class="float-icon"><Paperclip :size="17" /></span><span><strong>附件预览</strong><small>图片与文件集中查看</small></span></div>
        <div class="mail-preview"><span class="preview-icon"><Inbox :size="21" /></span><div><strong>一封新邮件，已送达</strong><span>重要的消息，在这里相遇。</span></div><span class="preview-check"><Check :size="16" /></span></div>
        <div class="visual-caption"><ShieldCheck :size="15" /><span>独立地址 · 自主选择有效期</span></div>
      </div>
      <form v-if="!created && canCreate" class="quick-form" @submit.prevent="createMailbox">
        <div class="form-heading"><span class="form-icon"><Inbox :size="18" /></span><div><h2>创建你的邮箱</h2><p>选个地址，开启一次新的收发。</p></div><span class="form-step">01 / 开始</span></div>
        <div class="field">
          <label for="quick-prefix">邮箱地址</label>
          <div class="address-input">
            <input id="quick-prefix" v-model="prefix" class="input" maxlength="64" placeholder="输入前缀，留空随机生成" autocomplete="off" :aria-describedby="address ? 'address-preview' : undefined">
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
          <legend>有效期 <span>用多久，由你决定</span></legend>
          <div class="periods" :style="{ '--period-count': periods.length }">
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
        <p class="form-note"><ShieldCheck :size="14" />创建后请保存地址和密码，方便下次登录。</p>
      </form>
      <div v-else-if="created" class="quick-form" role="status">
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
      <div v-else class="quick-form">
        <p v-if="creation === 'loading'" role="status">正在读取邮局设置…</p>
        <template v-else-if="creation === 'unavailable'">
          <p role="alert">暂时无法读取邮箱创建设置。</p>
          <button type="button" class="btn" :disabled="appState.loading" @click="reloadSettings">重新加载</button>
        </template>
        <template v-else-if="creation === 'mailbox'">
          <p>当前仅登录了一个邮箱。要管理多个邮箱，请使用账户登录。</p>
          <RouterLink to="/mail" class="btn primary quick-submit">进入收件箱 <ArrowRight :size="19" /></RouterLink>
        </template>
        <template v-else>
          <p>本站暂未开放匿名建箱。已有邮箱可以直接登录。</p>
          <RouterLink to="/login" class="btn primary quick-submit">去登录 <ArrowRight :size="19" /></RouterLink>
        </template>
      </div>
    </section>

    <section id="features" aria-label="功能介绍">
      <div class="section-heading"><div><span class="eyebrow">简单开始，完整体验</span><h2>小邮箱，也有大用处。</h2></div><p>从第一封验证码，到下一次认真回复。</p></div>
      <div class="feature-grid">
        <article v-for="feature in features" :key="feature.title" :class="'tone-' + feature.tone">
          <component :is="feature.icon" :size="27" :stroke-width="1.8" aria-hidden="true" />
          <div><h2>{{ feature.title }}</h2><p>{{ feature.text }}</p></div>
        </article>
      </div>
    </section>

    <section id="workflow">
      <div v-if="canCreate || created" class="workflow-intro">
        <span class="eyebrow">从创建到收信，只需几步</span>
        <h2>准备好，<br>接收新消息。</h2>
        <ol class="workflow-steps"><li><span>01</span><div><strong>选择地址</strong><p>自定义前缀，或交给我们随机生成。</p></div></li><li><span>02</span><div><strong>保存凭据</strong><p>记下邮箱和密码，下次轻松回来。</p></div></li><li><span>03</span><div><strong>开始收发</strong><p>打开收件箱，等待第一封来信。</p></div></li></ol>
        <div class="workflow-access">
          <span>{{ accountTarget === '/admin' ? '管理域名、通知与备份' : accountTarget === '/mail' ? '继续查看和管理邮件' : '已经有邮箱账号？' }}</span>
          <RouterLink :to="accountTarget" class="workflow-link">
            {{ accountTarget === '/admin' ? '进入管理后台' : accountTarget === '/mail' ? '进入收件箱' : '去登录' }}
            <ArrowRight :size="16" />
          </RouterLink>
        </div>
      </div>
      <div v-else class="workflow-intro"><h2>已有邮箱？</h2><p>使用邮箱地址和访问密码登录，即可查看收件箱。</p></div>
      <div class="guide">
        <div class="guide-heading"><span class="guide-icon"><Clock3 :size="19" /></span><div><h3>开始之前，你可能想知道</h3><p>几件小事，让使用更顺手。</p></div></div>
        <details>
          <summary>如何再次登录邮箱？<ChevronDown :size="19" /></summary>
          <p>选择「邮箱登录」，输入创建时保存的地址和密码。已有账户的用户也可以在收件箱侧栏绑定邮箱。</p>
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
.landing-page { --landing-shadow: 0 8px 30px color-mix(in srgb, var(--ink) 4%, transparent); --landing-blue: var(--blue); --landing-warm: #a87924; background: var(--bg); color: var(--ink); overflow-wrap: anywhere; }
.landing-hero, #features, #workflow, footer { width: var(--page-width); margin-inline: auto; }
.landing-hero { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-areas: "intro art" "form art"; gap: 26px clamp(28px, 4vw, 56px); align-items: center; padding-block: clamp(42px, 5vw, 76px); position: relative; }
.intro { grid-area: intro; align-self: end; animation: arrive .45s ease both; }
.intro h1, h2, h3, p { margin: 0; }
.hero-eyebrow, .hero-eyebrow > span, .hero-status { display: flex; align-items: center; }
.hero-eyebrow { flex-wrap: wrap; gap: 10px; margin-bottom: 20px; font-size: 13px; font-weight: 600; color: var(--primary); }
.hero-eyebrow > span { gap: 6px; }
.hero-status { border: 1px solid var(--line); border-radius: 99px; padding: 4px 9px; color: var(--muted); background: var(--surface); font-size: 12px; }
.hero-status i { width: 5px; height: 5px; border-radius: 50%; background: var(--primary); }
.intro h1 { font-size: clamp(40px, 4.4vw, 61px); line-height: 1.18; font-weight: 780; letter-spacing: -.045em; }
.intro h1 > span { color: var(--primary); }
.intro > p { margin-top: 20px; font-size: clamp(15px, 1.3vw, 17px); line-height: 1.85; color: var(--ink-soft); }
.hero-visual { grid-area: art; position: relative; isolation: isolate; min-width: 0; width: 100%; min-height: clamp(500px, 48vw, 620px); align-self: stretch; display: grid; place-items: center; padding: 44px 10px 50px; animation: arrive .5s .08s ease both; }
.hero-visual::before { content: ''; position: absolute; z-index: -2; inset: 10% 2%; border-radius: 50%; background: radial-gradient(ellipse, color-mix(in srgb, var(--primary) 11%, transparent), color-mix(in srgb, var(--primary) 4%, transparent) 48%, transparent 72%); filter: blur(10px); }
.visual-heading { position: absolute; z-index: 2; top: 5%; left: 6%; display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 12px; }
.visual-heading > svg { margin-left: auto; color: var(--primary); }
.visual-dots { display: flex; gap: 4px; }
.visual-dots i { width: 6px; height: 6px; border-radius: 50%; background: color-mix(in srgb, var(--primary) 18%, var(--line)); }
.visual-dots i:first-child { background: var(--primary); }
.visual-orbit { position: absolute; z-index: -1; width: min(88%, 470px); aspect-ratio: 1; border-radius: 50%; border: 1px dashed color-mix(in srgb, var(--primary) 19%, transparent); animation: orbit-breathe 9s ease-in-out infinite; }
.visual-orbit::before, .visual-orbit::after { content: ''; position: absolute; border: 1px solid color-mix(in srgb, var(--primary) 10%, transparent); border-radius: 50%; inset: 9%; }
.visual-orbit::after { inset: 19%; }
.visual-orbit > i { position: absolute; width: 7px; height: 7px; border-radius: 50%; background: var(--primary); opacity: .55; }
.visual-orbit > i:nth-child(1) { top: 15%; left: 21%; }.visual-orbit > i:nth-child(2) { top: 54%; right: 7%; }.visual-orbit > i:nth-child(3) { bottom: 12%; left: 32%; width: 5px; height: 5px; }
.hero-art { position: relative; z-index: 1; display: block; width: min(100%, 500px); max-height: 440px; color: var(--primary); margin: 0; overflow: visible; filter: drop-shadow(0 18px 20px color-mix(in srgb, var(--ink) 9%, transparent)); animation: art-float 6s ease-in-out infinite; }
.feature-float { position: absolute; z-index: 3; display: flex; align-items: center; gap: 10px; min-width: 0; max-width: calc(100% - 24px); padding: 12px 14px; border: 1px solid color-mix(in srgb, var(--line) 85%, transparent); border-radius: 15px; background: color-mix(in srgb, var(--surface) 94%, transparent); box-shadow: 0 12px 30px color-mix(in srgb, var(--ink) 10%, transparent); animation: card-float 5.6s ease-in-out infinite; }
.feature-code { top: 25%; left: 2%; }.feature-attachments { top: 48%; right: 2%; animation-delay: -2.8s; }
.float-icon { display: grid; place-items: center; width: 34px; height: 34px; flex: none; border-radius: 10px; color: var(--primary); background: var(--primary-soft); }.feature-float > span:last-child { display: grid; gap: 3px; }.feature-float strong { font-size: 12px; }.feature-float small { color: var(--muted); font-size: 10px; }
.mail-preview { display: flex; align-items: center; gap: 12px; position: absolute; z-index: 4; right: 5%; bottom: 13%; left: 5%; margin: 0; padding: 14px 16px; border-radius: 15px; background: var(--surface); border: 1px solid var(--line); box-shadow: 0 12px 30px color-mix(in srgb, var(--ink) 9%, transparent); animation: card-float 6.2s -1.8s ease-in-out infinite; }
.preview-icon, .form-icon, .guide-icon { flex: none; display: grid; place-items: center; border-radius: 12px; width: 42px; height: 42px; background: var(--primary-soft); color: var(--primary); }
.mail-preview > div { min-width: 0; display: grid; gap: 5px; }
.mail-preview strong { font-size: 14px; }.mail-preview > div > span { color: var(--muted); font-size: 12px; }.preview-check { margin-left: auto; color: var(--primary); display: grid; place-items: center; background: var(--primary-soft); border-radius: 50%; width: 25px; height: 25px; flex: none; }
.visual-caption { position: absolute; bottom: 3%; left: 0; right: 0; display: flex; align-items: center; justify-content: center; gap: 6px; font-size: 12px; color: var(--muted); }
.quick-form { grid-area: form; display: grid; grid-template-columns: minmax(0, 1fr); gap: 19px; align-self: start; padding: 24px; border-radius: 20px; border: 1px solid color-mix(in srgb, var(--line) 65%, transparent); background: color-mix(in srgb, var(--surface) 76%, var(--bg)); box-shadow: none; animation: arrive .5s .05s ease both; }
.form-heading { display: flex; align-items: center; gap: 11px; padding-bottom: 20px; border-bottom: 1px solid var(--line-soft); }.form-heading h2 { font-size: 17px; letter-spacing: -.4px; }.form-heading p { margin-top: 4px; color: var(--muted); font-size: 12px; }.form-step { margin-left: auto; color: var(--muted); font-size: 12px; white-space: nowrap; }.form-icon { width: 38px; height: 38px; border-radius: 11px; }
.quick-form .field > label, .duration legend { font-size: 14px; color: var(--ink); letter-spacing: 0; font-weight: 650; }.duration legend > span { color: var(--muted); font-size: 12px; font-weight: 400; margin-left: 9px; }
.address-input { display: flex; flex-wrap: wrap; border-radius: 11px; border: 1px solid var(--line); overflow: hidden; background: var(--bg); transition: border-color .18s ease, box-shadow .18s ease; }.address-input:focus-within { border-color: var(--primary); box-shadow: var(--focus-ring); }
.address-input .input { flex: 1 1 0; min-width: 0; min-height: 48px; padding-left: var(--space-4); border: 0; border-radius: 0; box-shadow: none; background: transparent; }.address-input .domain-select { flex: 0 0 40%; min-width: min(100%, 138px); max-width: 45%; min-height: 48px; padding: 0; border: 0; border-left: 1px solid var(--line-soft); border-radius: 0; }.address-input .domain-select :deep(.themed-select) { min-height: inherit; border: 0; border-radius: 0; box-shadow: none; background: transparent; }.address-input .domain-select :deep(.themed-select-trigger) { min-height: inherit; padding-inline: var(--space-4); }.address-input .domain-select :deep(.themed-select-trigger > span) { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.quick-form output { font-size: var(--font-control); color: var(--primary); font-weight: 400; }.domain-error { display: flex; align-items: center; gap: 12px; color: var(--coral); font-size: var(--font-control); }.domain-error .btn { flex: none; }
.duration, .duration legend { margin: 0; padding: 0; border: 0; min-width: 0; }.periods { display: grid; grid-template-columns: repeat(var(--period-count), minmax(0, 1fr)); gap: 7px; margin-top: 10px; }.periods label { position: relative; display: grid; cursor: pointer; }.periods input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; }.periods span { display: grid; place-items: center; color: var(--ink-soft); height: 48px; font-size: 14px; border: 1px solid var(--line); border-radius: 9px; transition: background .18s ease, border-color .18s ease; }.periods label:hover span { border-color: var(--primary); background: var(--surface-2); }.periods input:checked + span { background: var(--primary-soft); border-color: var(--primary); color: var(--primary); font-weight: 650; }.periods input:focus-visible + span { outline: 2px solid var(--primary); outline-offset: 2px; }
.quick-form .quick-submit { gap: 12px; min-height: 50px; margin-top: 1px; font-size: 15px; border-radius: 11px; box-shadow: 0 5px 15px color-mix(in srgb, var(--primary) 17%, transparent); transition: box-shadow .18s ease, transform .18s ease; }.quick-submit:not(:disabled):hover { transform: translateY(-1px); box-shadow: 0 7px 18px color-mix(in srgb, var(--primary) 24%, transparent); }.form-note { display: flex; align-items: center; justify-content: center; gap: 6px; color: var(--muted); font-size: 12px; margin-top: -9px; }.form-note svg { flex: none; }
.credentials { display: grid; margin: 0; padding: 0; }.credentials div { display: grid; grid-template-columns: 68px minmax(0, 1fr); gap: 12px; padding-block: 14px; }.credentials div + div { border-top: 1px solid var(--line-soft); }.credentials dt { color: var(--muted); }.credentials dd { margin: 0; font-weight: 600; user-select: all; }.result-actions { display: flex; gap: 12px; flex-wrap: wrap; }.result-actions .btn { min-height: 48px; flex: 1 0 auto; border-radius: 11px; }
#features { padding-block: 22px 56px; }.section-heading { display: flex; justify-content: space-between; align-items: end; gap: 24px; margin-bottom: 23px; }.eyebrow { display: block; font-size: 12px; letter-spacing: 1px; font-weight: 650; color: var(--primary); margin-bottom: 10px; }.section-heading h2 { font-size: clamp(23px, 2.4vw, 29px); letter-spacing: -.7px; }.section-heading > p { font-size: 13px; color: var(--muted); margin-bottom: 3px; }
.feature-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px; }.feature-grid article { padding: 26px; border-radius: 17px; background: var(--surface); border: 1px solid var(--line); box-shadow: var(--landing-shadow); transition: border-color .2s ease, box-shadow .2s ease, transform .2s ease; }.feature-grid article:hover { border-color: color-mix(in srgb, var(--primary) 55%, var(--line)); box-shadow: 0 8px 25px color-mix(in srgb, var(--primary) 7%, transparent); transform: translateY(-2px); }.feature-grid article > svg { color: var(--primary); background: var(--primary-soft); border-radius: 12px; padding: 11px; width: 45px; height: 45px; margin-bottom: 20px; }.feature-grid .tone-blue > svg { color: var(--landing-blue); background: color-mix(in srgb, var(--landing-blue) 10%, var(--surface)); }.feature-grid .tone-warm > svg { color: var(--landing-warm); background: color-mix(in srgb, var(--landing-warm) 12%, var(--surface)); }.feature-grid h2 { font-size: 17px; margin-bottom: 9px; letter-spacing: -.3px; }.feature-grid p, .guide p { text-wrap: pretty; font-size: 14px; line-height: 1.85; color: var(--muted); }
#workflow { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: clamp(32px, 6vw, 84px); padding-block: 20px 64px; }.workflow-intro { padding-top: 8px; }#workflow h2 { font-size: 32px; letter-spacing: -.8px; line-height: 1.3; }.workflow-access { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 10px; margin-top: 24px; color: var(--muted); font-size: 12px; }.workflow-link { display: inline-flex; align-items: center; gap: 5px; color: var(--primary); font-weight: 650; transition: gap .18s ease, color .18s ease; }.workflow-link:hover { gap: 9px; color: var(--primary-strong); }
.workflow-steps { list-style: none; display: grid; gap: 21px; padding: 0; margin: 26px 0 0; }.workflow-steps li { display: flex; align-items: start; gap: 14px; }.workflow-steps li > span { display: grid; place-items: center; width: 32px; height: 32px; background: var(--primary-soft); color: var(--primary); border-radius: 10px; font-size: 12px; font-weight: 700; flex: none; }.workflow-steps strong { font-size: 15px; }.workflow-steps p { margin-top: 5px; color: var(--muted); font-size: 14px; line-height: 1.7; }
.guide { background: var(--surface); border: 1px solid var(--line); border-radius: 18px; padding: 25px 26px 8px; box-shadow: var(--landing-shadow); align-self: start; }.guide-heading { display: flex; gap: 12px; align-items: center; margin-bottom: 14px; }.guide-icon { width: 39px; height: 39px; border-radius: 12px; }.guide h3 { font-size: 15px; }.guide-heading p { font-size: 12px; margin-top: 4px; }.guide details { border-top: 1px solid var(--line-soft); }.guide summary { display: flex; justify-content: space-between; gap: 12px; align-items: center; list-style: none; padding-block: 18px; font-size: 15px; font-weight: 600; cursor: pointer; transition: color .18s ease; }.guide summary:hover { color: var(--primary); }.guide summary::-webkit-details-marker { display: none; }.guide summary svg { flex: none; color: var(--muted); transition: transform .18s ease; }.guide details[open] svg { transform: rotate(180deg); }.guide details > p { margin: 0 0 20px; font-size: 14px; }
footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-block: 25px; border-top: 1px solid var(--line); color: var(--muted); font-size: 12px; }footer a { flex: none; transition: color .18s ease; }footer a:hover { color: var(--primary); }
@keyframes arrive { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: translateY(0); } }
@keyframes art-float { 0%, 100% { transform: translateY(0) rotate(0); } 50% { transform: translateY(-8px) rotate(-.5deg); } }
@keyframes card-float { 0%, 100% { transform: translateY(0) rotate(0); } 50% { transform: translateY(-7px) rotate(.4deg); } }
@keyframes orbit-breathe { 0%, 100% { opacity: .65; transform: scale(.98) rotate(-3deg); } 50% { opacity: 1; transform: scale(1.02) rotate(3deg); } }
@media (max-width: 1100px) { .landing-hero { gap: 24px; grid-template-columns: repeat(2, minmax(0, 1fr)); }.hero-visual { padding: 18px; min-height: clamp(460px, 54vw, 560px); }.hero-art { width: min(100%, 460px); }.feature-float { padding: 10px; }.feature-code { left: 2%; }.feature-attachments { right: 2%; }.periods { grid-template-columns: repeat(3, 1fr); }.quick-form { padding: 22px; }.mail-preview { margin-inline: 0; padding: 13px; }.feature-grid article { padding: 22px; }.section-heading > p { max-width: 190px; } }
@media (max-width: 780px) { .landing-hero { grid-template-columns: 1fr; grid-template-areas: "intro" "form" "art"; gap: 24px; padding-block: 34px; }.intro h1 { font-size: clamp(38px, 7.5vw, 54px); }.intro h1 br { display: none; }.intro p { margin-top: 15px; font-size: 15px; }.hero-eyebrow { margin-bottom: 15px; }.hero-visual { display: none; }.quick-form { padding: 22px; }.form-step { font-size: 12px; }.periods { grid-template-columns: repeat(var(--period-count), 1fr); }.feature-grid { grid-template-columns: 1fr; gap: 12px; }.feature-grid article { display: flex; gap: 16px; padding: 22px; }.feature-grid article > svg { flex: none; margin: 0; }.feature-grid h2 { margin-bottom: 5px; }#features { padding-block: 5px 40px; }.section-heading { display: block; margin-bottom: 19px; }.section-heading > p { margin-top: 10px; max-width: none; }.section-heading h2 { font-size: 24px; }#workflow { grid-template-columns: 1fr; gap: 28px; padding-block: 5px 40px; }#workflow h2 { font-size: 29px; }#workflow h2 br { display: none; }.workflow-steps { grid-template-columns: 1fr; gap: 17px; margin-top: 22px; }.workflow-steps li { display: flex; }.workflow-steps li > span { margin-bottom: 0; }.workflow-steps p { font-size: 13px; line-height: 1.7; }.guide { padding: 22px 20px 6px; }.desktop-break { display: none; } }
@media (max-width: 520px) { .hero-eyebrow { font-size: 12px; gap: 8px; }.hero-status { font-size: 12px; }.intro h1 { font-size: clamp(34px, 9vw, 43px); }.intro h1 br { display: block; }.quick-form { padding: 20px 17px; gap: 18px; }.form-heading { gap: 9px; padding-bottom: 17px; }.form-heading p { font-size: 12px; }.form-heading h2 { font-size: 16px; }.form-step { display: none; }.address-input { flex-direction: column; flex-wrap: nowrap; }.address-input .input, .address-input .domain-select { flex: none; width: 100%; min-height: 48px; }.address-input .domain-select { border-left: 0; border-top: 1px solid var(--line-soft); }.periods { grid-template-columns: repeat(3, minmax(0,1fr)); }.credentials div { grid-template-columns: 1fr; gap: 4px; }.result-actions .btn { flex-basis: 100%; }.feature-grid article { padding: 20px 18px; }.feature-grid p { font-size: 14px; }.workflow-steps { gap: 10px; }.workflow-steps strong { font-size: 14px; }.guide-heading { gap: 10px; }.guide h3 { font-size: 14px; }.guide summary { font-size: 14px; }footer { font-size: 12px; } }
@media (prefers-reduced-motion: reduce) { .intro, .hero-visual, .quick-form, .hero-art, .feature-float, .mail-preview, .visual-orbit { animation: none; } *, *::before, *::after { transition: none !important; }.feature-grid article:hover, .quick-submit:not(:disabled):hover { transform: none; } }
</style>
