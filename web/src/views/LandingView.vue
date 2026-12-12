<script setup>
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  ArrowRight, BellRing, Check, Clipboard, Clock3, Download, Globe2, Inbox, KeyRound,
  Mail, RefreshCw, Send, Server, ShieldCheck, Sparkles, TerminalSquare
} from 'lucide-vue-next';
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
const address = computed(() => `${prefix.value || 'auto'}@${domain.value || '你的邮箱域名'}`);
const hasMailSession = computed(() => Boolean(appState.session?.userId || appState.session?.mailboxId));
const accountTarget = computed(() => {
  const session = appState.session;
  if (!session) return '/login';
  if (session.role === 'admin') return '/admin';
  if (session.userId || session.mailboxId) return '/mail';
  return '/login';
});
const accountLabel = computed(() => {
  const session = appState.session;
  if (!session) return '登录邮局';
  if (session.role === 'admin') return '进入管理后台';
  if (session.mailboxId && !session.userId) return '返回我的邮箱';
  return '进入工作台';
});

onMounted(async () => {
  try {
    domains.value = await api('/api/mailboxes/domains/public');
    domain.value = domains.value[0] || '';
  } catch (error) { toastError(error); }
});

async function createMailbox() {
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
  await navigator.clipboard.writeText(`邮箱：${created.value.mailbox.address}\n密码：${created.value.password}\n到期：${expiry}`);
  copied.value = true;
  toast('邮箱和密码已复制');
  setTimeout(() => { copied.value = false; }, 1800);
}
</script>

<template>
  <div class="landing-page">
    <header class="landing-nav">
      <RouterLink class="brand-lockup" to="/" aria-label="Temp Mail 首页">
        <span class="brand-mark"><Mail :size="18" /></span>
        <span class="brand-copy"><strong>{{ appState.meta.appName }}</strong><small>SELF-HOSTED POST</small></span>
      </RouterLink>
      <nav>
        <a href="#features">能力</a>
        <a href="#workflow">如何使用</a>
        <a href="/docs/SECURITY.md" v-if="false">安全</a>
      </nav>
      <div class="landing-nav-actions">
        <RouterLink v-if="!hasMailSession || appState.session?.role === 'admin'" class="btn ghost account-entry" :to="accountTarget">{{ accountLabel }}</RouterLink>
        <RouterLink v-if="hasMailSession" class="btn dark inbox-entry" to="/mail">进入收件箱 <ArrowRight :size="15" /></RouterLink>
        <a v-else-if="appState.loaded" class="btn dark quick-entry" href="#quick-create">立即收信 <ArrowRight :size="15" /></a>
      </div>
    </header>

    <section class="landing-hero">
      <div class="hero-copy">
        <span class="eyebrow"><Sparkles :size="12" /> 你的域名，你的邮局</span>
        <h1 class="display-title">临时收信，<br><em>也可以很正式。</em></h1>
        <p>无需等待注册、无需外部发信 API。用自有 VPS 与邮箱域名，快速创建临时信箱，也能像正常邮局一样写信、回复、转发，并将新邮件推送到 Telegram。</p>
        <div class="hero-actions">
          <a class="btn primary large" href="#quick-create">创建邮箱 <ArrowRight :size="16" /></a>
          <RouterLink class="btn large" :to="accountTarget">{{ accountLabel }}</RouterLink>
        </div>
        <div class="hero-trust">
          <span><Check :size="13" /> PostgreSQL 持久化</span>
          <span><Check :size="13" /> Caddy 自动 HTTPS</span>
          <span><Check :size="13" /> 原生 SMTP / MX</span>
        </div>
      </div>

      <div id="quick-create" class="quick-card">
        <div class="quick-card-head">
          <div>
            <span class="eyebrow">QUICK INBOX</span>
            <h2>开一个信箱</h2>
          </div>
          <span class="quick-status"><i></i> 服务在线</span>
        </div>
        <template v-if="!created">
          <div class="field quick-prefix-field">
            <label for="quick-prefix">邮箱前缀</label>
            <div class="input-group quick-prefix-group">
              <input id="quick-prefix" v-model="prefix" class="input" maxlength="64" placeholder="留空自动生成" autocomplete="off" aria-describedby="quick-domain-suffix">
              <span id="quick-domain-suffix" class="input-group-addon quick-domain-suffix mono">{{ domain ? `@${domain}` : '尚未选择域名' }}</span>
            </div>
          </div>
          <div class="form-grid">
            <label class="field">
              <span>使用域名</span>
              <select v-model="domain" class="select">
                <option v-if="!domains.length" value="">等待管理员配置</option>
                <option v-for="item in domains" :key="item" :value="item">{{ item }}</option>
              </select>
            </label>
            <label class="field">
              <span>有效期</span>
              <select v-model="ttl" class="select">
                <option :value="1">1 小时</option>
                <option :value="24">24 小时</option>
                <option :value="72">3 天</option>
                <option :value="168">7 天</option>
                <option :value="720">30 天</option>
                <option value="permanent">永久有效</option>
              </select>
            </label>
          </div>
          <div class="quick-preview">
            <span>你的地址</span>
            <strong class="mono">{{ address }}</strong>
          </div>
          <button class="btn primary quick-submit" :disabled="loading || !domains.length" @click="createMailbox">
            <RefreshCw v-if="loading" class="spin" :size="16" /><Inbox v-else :size="16" />
            {{ loading ? '正在开通…' : '创建并进入收件箱' }}
          </button>
          <p v-if="!domains.length" class="quick-note">还没有可用邮箱域名。管理员完成安装向导后即可使用。</p>
        </template>
        <template v-else>
          <div class="created-seal"><Check :size="22" /></div>
          <div class="created-summary">
            <span>{{ created.mailbox.permanent ? '永久邮箱已就绪' : '临时邮箱已就绪' }}</span>
            <strong class="mono">{{ created.mailbox.address }}</strong>
            <p>邮箱密码只在这里显示。妥善保存，或绑定 Telegram 后随时查看。</p>
          </div>
          <dl class="credential-list">
            <div><dt>密码</dt><dd class="mono">{{ created.password }}</dd></div>
            <div><dt>有效期</dt><dd>{{ created.mailbox.permanent || !created.mailbox.expiresAt ? '永久有效' : new Date(created.mailbox.expiresAt).toLocaleString('zh-CN') }}</dd></div>
          </dl>
          <div class="btn-row quick-result-actions">
            <button class="btn" @click="copyCredentials"><Clipboard :size="15" />{{ copied ? '已复制' : '复制凭据' }}</button>
            <button class="btn primary" @click="enterMailbox">进入收件箱 <ArrowRight :size="15" /></button>
          </div>
        </template>
      </div>
    </section>

    <section id="features" class="landing-section">
      <div class="section-heading">
        <span class="eyebrow">POST OFFICE, NOT A DEMO</span>
        <h2 class="section-title">临时邮箱的外壳，<br>完整邮局的内核。</h2>
        <p>从收信、发信到域名管理，所有关键能力都运行在你自己的服务器上。</p>
      </div>
      <div class="feature-grid">
        <article class="feature-card feature-wide">
          <span class="feature-icon"><Inbox :size="20" /></span>
          <div><h3>即时收件与阅读</h3><p>原生 SMTP 接收、附件下载、验证码识别、HTML 安全清洗、星标和全文搜索。</p></div>
          <div class="feature-visual mail-stack">
            <div class="mock-mail active"><span>GitHub</span><strong>Your verification code is 639184</strong><small>刚刚 · 验证码</small></div>
            <div class="mock-mail"><span>Cloudflare</span><strong>Complete your account setup</strong><small>8 分钟前</small></div>
            <div class="mock-mail"><span>服务通知</span><strong>DKIM / SPF 投递健康报告</strong><small>1 小时前</small></div>
          </div>
        </article>
        <article class="feature-card">
          <span class="feature-icon"><Send :size="20" /></span>
          <h3>原生发信</h3>
          <p>直接通过 MX 投递，不依赖 Resend 等外部发信服务。支持写信、回复、转发与草稿。</p>
          <div class="route-diagram"><span>VPS</span><i></i><span>MX</span><i></i><span>收件人</span></div>
        </article>
        <article class="feature-card">
          <span class="feature-icon"><BellRing :size="20" /></span>
          <h3>Telegram 联动</h3>
          <p>新邮件通知、验证码提取、临时邮箱绑定，还可在 Bot 内直接创建邮箱与发信。</p>
        </article>
        <article class="feature-card">
          <span class="feature-icon"><KeyRound :size="20" /></span>
          <h3>Agent API</h3>
          <p>为自动化脚本提供受限 Bearer Key、邮箱归属检查与验证码读取接口。</p>
          <div class="code-block">GET /api/agent/code?mailbox=...</div>
        </article>
        <article class="feature-card">
          <span class="feature-icon"><Download :size="20" /></span>
          <h3>迁移不重来</h3>
          <p>兼容 Cloudflare Temp Email 的 SQLite、D1 网页导出与 SQL 数据，可导入后继续管理已有邮箱与邮件。</p>
          <div class="route-diagram"><span>SQLite</span><i></i><span>D1 / SQL</span><i></i><span>Temp Mail</span></div>
        </article>
        <article class="feature-card feature-wide horizontal">
          <span class="feature-icon"><ShieldCheck :size="20" /></span>
          <div><h3>可恢复，不裸奔</h3><p>管理审计、每日发信额度、附件强制下载、CSP、CSRF、登录限流。备份可加密保存到本机或 WebDAV，并支持一键恢复。</p></div>
          <div class="mini-stats"><span><b>AES-256-GCM</b>备份加密</span><span><b>SHA-256</b>完整性校验</span><span><b>每日</b>自动备份</span></div>
        </article>
      </div>
    </section>

    <section id="workflow" class="workflow-section">
      <div class="section-heading compact">
        <span class="eyebrow">THREE STEPS</span>
        <h2 class="section-title">从域名到第一封信。</h2>
      </div>
      <ol class="workflow-list">
        <li><span>01</span><div><h3>运行一键脚本</h3><p>输入网页域名、邮箱域名与公网 IP，脚本生成密码、启动 PostgreSQL、应用和 Caddy。</p></div><Server :size="23" /></li>
        <li><span>02</span><div><h3>配置 DNS 与 PTR</h3><p>按向导添加 MX、SPF、DKIM、DMARC 与 mail 主机记录，Caddy 自动签发 HTTPS 证书。</p></div><Globe2 :size="23" /></li>
        <li><span>03</span><div><h3>开始收信</h3><p>创建临时邮箱，或注册账户建立长期信箱。需要时绑定 Telegram，随时随地接收通知。</p></div><Mail :size="23" /></li>
      </ol>
    </section>

    <section class="landing-cta">
      <div>
        <span class="eyebrow">READY FOR YOUR OWN POST OFFICE</span>
        <h2>把邮箱地址，掌握在自己手里。</h2>
      </div>
      <RouterLink class="btn primary large" :to="accountTarget">{{ accountLabel }} <ArrowRight :size="16" /></RouterLink>
    </section>

    <footer class="landing-footer">
      <span>{{ appState.meta.appName }} · v{{ appState.meta.version }}</span>
      <span>Self-hosted · PostgreSQL · Docker · Caddy</span>
    </footer>
  </div>
</template>

<style scoped>
.landing-page { min-height: 100vh; overflow: hidden; background:
  linear-gradient(90deg, transparent calc(50% - .5px), color-mix(in srgb, var(--line) 30%, transparent) 50%, transparent calc(50% + .5px)),
  radial-gradient(circle at 75% 15%, var(--primary-soft), transparent 35rem);
}
.landing-nav { height: 74px; max-width: 1420px; margin: auto; padding: 0 clamp(20px, 4vw, 60px); display: flex; align-items: center; gap: 42px; border-bottom: 1px solid var(--line); }
.landing-nav nav { display: flex; gap: 28px; color: var(--muted); font-size: 12px; }
.landing-nav nav a:hover { color: var(--primary); }
.landing-nav-actions { margin-left: auto; display: flex; gap: 8px; }
.landing-hero { max-width: 1420px; min-height: 660px; margin: auto; padding: clamp(55px, 8vw, 100px) clamp(20px, 4vw, 60px) 80px; display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(340px, .75fr); gap: clamp(45px, 7vw, 105px); align-items: center; }
.hero-copy .eyebrow { display: flex; align-items: center; gap: 7px; margin-bottom: 22px; }
.hero-copy .display-title em { color: var(--primary); font-style: italic; }
.hero-copy > p { max-width: 640px; margin: 26px 0 0; color: var(--ink-soft); font-size: clamp(14px, 1.4vw, 17px); line-height: 1.8; }
.hero-actions { display: flex; gap: 10px; margin-top: 32px; }
.btn.large { min-height: 46px; padding: 0 20px; }
.hero-trust { margin-top: 28px; display: flex; flex-wrap: wrap; gap: 10px 20px; color: var(--muted); font-size: 11px; }
.hero-trust span { display: flex; align-items: center; gap: 5px; }
.quick-card { position: relative; min-width: 0; padding: 25px; border: 1px solid var(--ink); background: var(--surface); box-shadow: 12px 12px 0 var(--primary-soft), var(--shadow); }
.quick-card::before { content: ""; position: absolute; inset: 8px; pointer-events: none; border: 1px solid var(--line-soft); }
.quick-card > * { position: relative; z-index: 1; }
.quick-card-head { margin-bottom: 25px; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.quick-card-head h2 { margin: 4px 0 0; font-family: var(--serif); font-size: 27px; font-weight: 400; }
.quick-status { display: flex; align-items: center; gap: 5px; padding: 4px 8px; color: var(--primary); background: var(--primary-soft); font-size: 9px; font-weight: 700; letter-spacing: .05em; }
.quick-status i { width: 6px; height: 6px; border-radius: 50%; background: var(--primary); }
.quick-card .form-grid { margin-top: 15px; }
.quick-card .form-grid .field, .quick-card .form-grid .select { min-width: 0; }
.quick-card .field > :is(label, span):first-child { color: var(--ink-soft); font-size: 11px; font-weight: 700; }
.quick-prefix-field { container-type: inline-size; }
.quick-prefix-group { display: grid; grid-template-columns: minmax(0, 1fr) fit-content(52%); }
.quick-prefix-group .input { min-width: 0; }
.quick-domain-suffix { min-width: 0; align-content: center; padding: 7px 10px; border: 1px solid var(--line); background: var(--surface-2); color: var(--ink-soft); font-size: 12px; overflow-wrap: anywhere; }
@container (max-width: 16rem) {
  .quick-prefix-group { grid-template-columns: minmax(0, 1fr); }
  .quick-prefix-group .input { border-radius: var(--radius-sm) var(--radius-sm) 0 0; }
  .quick-prefix-group .quick-domain-suffix { border-left: 1px solid var(--line); border-top: 0; border-radius: 0 0 var(--radius-sm) var(--radius-sm); }
}
.quick-preview { margin-top: 17px; padding: 12px 13px; display: grid; gap: 2px; border: 1px dashed var(--line); background: var(--surface-2); }
.quick-preview span { color: var(--muted); font-size: 9px; letter-spacing: .08em; text-transform: uppercase; }
.quick-preview strong { min-width: 0; font-size: 13px; color: var(--primary); overflow-wrap: anywhere; }
.quick-submit { width: 100%; margin-top: 16px; min-height: 45px; }
.quick-note { margin: 10px 0 0; color: var(--coral); font-size: 10px; text-align: center; }
.created-seal { width: 45px; height: 45px; margin-bottom: 14px; display: grid; place-items: center; color: #fff; background: var(--primary); border-radius: 50%; }
.created-summary > span { color: var(--muted); font-size: 11px; }
.created-summary > strong { display: block; margin-top: 4px; color: var(--primary); font-size: 17px; overflow-wrap: anywhere; }
.created-summary p { color: var(--muted); font-size: 11px; }
.credential-list { margin: 18px 0 0; border-top: 1px solid var(--line); }
.credential-list div { padding: 10px 0; display: flex; justify-content: space-between; gap: 15px; border-bottom: 1px solid var(--line-soft); font-size: 12px; }
.credential-list dt { color: var(--muted); }
.credential-list dd { margin: 0; text-align: right; overflow-wrap: anywhere; }
.quick-result-actions { margin-top: 18px; }
.quick-result-actions .btn { flex: 1; }
.spin { animation: spin .8s linear infinite; }
.landing-section { padding: 100px clamp(20px, 4vw, 60px); border-top: 1px solid var(--line); background: var(--surface); }
.section-heading { max-width: 1300px; margin: 0 auto 50px; display: grid; grid-template-columns: 1.2fr .8fr; column-gap: 50px; align-items: end; }
.section-heading .eyebrow { grid-column: 1 / -1; margin-bottom: 13px; }
.section-heading p { max-width: 440px; margin: 0 0 5px auto; color: var(--muted); line-height: 1.75; }
.feature-grid { max-width: 1300px; margin: auto; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border-top: 1px solid var(--line); border-left: 1px solid var(--line); }
.feature-card { min-height: 275px; padding: 30px; display: flex; flex-direction: column; gap: 14px; border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); background: var(--surface); }
.feature-card.feature-wide { grid-column: 1 / -1; min-height: auto; display: grid; grid-template-columns: auto minmax(220px, .7fr) minmax(360px, 1.3fr); align-items: center; gap: 24px; }
.feature-card.horizontal { grid-template-columns: auto 1fr auto; }
.feature-icon { width: 39px; height: 39px; display: grid; place-items: center; border: 1px solid var(--line); color: var(--primary); background: var(--primary-soft); }
.feature-card h3 { margin: 0 0 8px; font-family: var(--serif); font-size: 22px; font-weight: 400; }
.feature-card p { margin: 0; color: var(--muted); line-height: 1.75; }
.mail-stack { padding-left: 25px; border-left: 1px solid var(--line); }
.mock-mail { padding: 9px 12px; display: grid; gap: 1px; border-bottom: 1px solid var(--line-soft); }
.mock-mail span { color: var(--coral); font-size: 10px; font-weight: 700; }
.mock-mail strong { font-size: 12px; font-weight: 600; }
.mock-mail small { color: var(--muted); font-size: 9px; }
.mock-mail.active { background: var(--primary-soft); border-left: 3px solid var(--primary); }
.route-diagram { margin-top: auto; padding-top: 18px; display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 10px; }
.route-diagram span { padding: 5px 8px; border: 1px solid var(--line); background: var(--surface-2); }
.route-diagram i { flex: 1; height: 1px; background: var(--line); }
.feature-card .code-block { margin-top: auto; color: var(--primary); }
.mini-stats { display: flex; gap: 18px; }
.mini-stats span { display: grid; color: var(--muted); font-size: 9px; }
.mini-stats b { color: var(--ink); font-family: var(--serif); font-size: 18px; font-weight: 400; }
.workflow-section { padding: 100px clamp(20px, 4vw, 60px); }
.section-heading.compact { display: block; }
.workflow-list { max-width: 1300px; margin: auto; padding: 0; list-style: none; border-top: 1px solid var(--line); }
.workflow-list li { min-height: 130px; padding: 24px 10px; display: grid; grid-template-columns: 70px 1fr auto; align-items: center; gap: 30px; border-bottom: 1px solid var(--line); }
.workflow-list li > span { color: var(--primary); font-family: var(--serif); font-size: 27px; font-style: italic; }
.workflow-list h3 { margin: 0; font-family: var(--serif); font-size: 23px; font-weight: 400; }
.workflow-list p { max-width: 700px; margin: 5px 0 0; color: var(--muted); }
.workflow-list svg { color: var(--muted); }
.landing-cta { margin: 0 clamp(20px, 4vw, 60px) 70px; padding: 45px clamp(25px, 5vw, 65px); display: flex; align-items: center; justify-content: space-between; gap: 30px; color: #f3f7f6; background: var(--primary-strong); }
.landing-cta .eyebrow { color: #93cbc4; }
.landing-cta h2 { margin: 7px 0 0; font-family: var(--serif); font-size: clamp(27px, 4vw, 48px); font-weight: 400; letter-spacing: -.03em; }
.landing-cta .btn { color: var(--ink); background: #f7faf9; border-color: #f7faf9; flex-shrink: 0; }
.landing-footer { padding: 25px clamp(20px, 4vw, 60px); display: flex; justify-content: space-between; gap: 20px; color: var(--muted); border-top: 1px solid var(--line); font-size: 10px; letter-spacing: .05em; }
@media (max-width: 950px) {
  .landing-nav nav { display: none; }
  .landing-hero { grid-template-columns: minmax(0, 1fr); min-height: auto; padding-top: 60px; }
  .quick-card { max-width: 560px; }
  .section-heading { display: block; }
  .section-heading p { margin: 16px 0 0; }
  .feature-card.feature-wide, .feature-card.horizontal { grid-template-columns: 1fr; }
  .mail-stack { padding: 18px 0 0; border: 0; border-top: 1px solid var(--line); }
  .mini-stats { flex-wrap: wrap; }
}
@media (max-width: 650px) {
  .landing-nav { height: auto; min-height: 62px; padding-block: 8px; gap: 8px; flex-wrap: wrap; }
  .landing-nav-actions .quick-entry { display: none; }
  .landing-nav-actions .inbox-entry { padding-inline: 9px; font-size: 11px; white-space: nowrap; }
  .landing-nav-actions .inbox-entry svg { display: none; }
  .landing-nav-actions .account-entry { padding-inline: 10px; font-size: 10px; }
  .landing-hero { padding-top: 45px; }
  .hero-actions { flex-direction: column; }
  .hero-actions .btn { width: 100%; }
  .quick-card { padding: 20px; box-shadow: 7px 7px 0 var(--primary-soft); }
  .feature-grid { grid-template-columns: 1fr; }
  .feature-card.feature-wide { grid-column: auto; }
  .feature-card { padding: 24px; }
  .workflow-list li { grid-template-columns: 45px 1fr; gap: 15px; }
  .workflow-list svg { display: none; }
  .landing-cta { flex-direction: column; align-items: flex-start; }
  .landing-cta .btn { width: 100%; }
  .landing-footer { flex-direction: column; }
}
</style>
