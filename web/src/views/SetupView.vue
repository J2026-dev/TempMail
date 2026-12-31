<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import {
  ArrowRight, Check, CheckCircle2, Clipboard, CloudCog, Globe2, LockKeyhole,
  RefreshCw, Route, Server, ShieldCheck, TerminalSquare, TriangleAlert
} from 'lucide-vue-next';
import PostHeader from '../components/PostHeader.vue';
import { api } from '../lib/api.js';
import { appState, loadAppState } from '../lib/store.js';
import { toast, toastError } from '../lib/toast.js';

defineProps({ theme: String });
defineEmits(['theme']);

const router = useRouter();
const status = ref(null);
const loading = ref(true);
const loadError = ref('');
const saveError = ref('');
const saving = ref(false);
const checking = ref(false);
const checkResult = ref(null);
const form = reactive({ appName: 'Temp Mail', webDomain: '', mailDomain: '', publicIp: '', registrationEnabled: false, anonymousEnabled: false });
const records = computed(() => {
  const raw = status.value?.domain?.records || {};
  return ['mx', 'mailHost', 'spf', 'heloSpf', 'dkim', 'dmarc'].map((key) => raw[key] ? { key, ...raw[key] } : null).filter(Boolean);
});
const isAdmin = computed(() => status.value?.authenticated && status.value.isAdmin);

async function loadStatus() {
  loading.value = true;
  loadError.value = '';
  status.value = null;
  try {
    status.value = await api('/api/setup/status');
    if (!isAdmin.value) return;
    form.appName = status.value.appName || appState.meta.appName;
    form.webDomain = status.value.webDomain || '';
    form.mailDomain = status.value.defaultDomain || '';
    form.publicIp = status.value.publicIp || '';
    form.registrationEnabled = status.value.registrationEnabled;
    form.anonymousEnabled = status.value.anonymousEnabled;
  } catch (error) {
    loadError.value = error.message || '无法读取安装状态';
    toastError(error);
  }
  finally { loading.value = false; }
}
async function saveSetup() {
  saving.value = true;
  saveError.value = '';
  try {
    const { registrationEnabled, anonymousEnabled, ...body } = form;
    if (registrationEnabled !== status.value.registrationEnabled) body.registrationEnabled = registrationEnabled;
    if (anonymousEnabled !== status.value.anonymousEnabled) body.anonymousEnabled = anonymousEnabled;
    const data = await api('/api/setup', { method: 'POST', body });
    toast(data.completed ? '安装信息已保存' : '配置已更新');
    await Promise.all([loadStatus(), loadAppState(true)]);
  } catch (error) {
    saveError.value = error.message || '保存失败，请重试。';
    toastError(error);
  }
  finally { saving.value = false; }
}
async function checkDns() {
  checking.value = true;
  checkResult.value = null;
  try {
    checkResult.value = await api('/api/setup/dns-check', { method: 'POST', body: { domain: form.mailDomain || status.value?.defaultDomain, publicIp: form.publicIp || status.value?.publicIp } });
    toast(checkResult.value.summary.all ? 'DNS 检查通过' : '检查完成，仍有项目需要处理', checkResult.value.summary.all ? 'success' : 'error');
    await loadStatus();
  } catch (error) { toastError(error); }
  finally { checking.value = false; }
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast('已复制'); } catch { toast('复制失败，请手动选择', 'error'); }
}
onMounted(loadStatus);
</script>

<template>
  <div class="setup-page">
    <PostHeader simple :theme="theme" @theme="$emit('theme')">
      <div class="setup-nav-actions">
        <span v-if="isAdmin && status.httpsManaged" class="pill green"><LockKeyhole :size="11" />HTTPS 已托管</span>
        <RouterLink :to="status?.authenticated ? '/mail' : '/login'" class="btn ghost">{{ status?.authenticated ? '返回工作台' : '管理员登录' }}</RouterLink>
      </div>
    </PostHeader>

    <div v-if="loading" class="setup-loading"><span class="loading-orbit"></span><p>正在读取安装状态…</p></div>

    <section v-else-if="loadError && !status" class="setup-gate setup-content card" role="alert">
      <div><h2>安装状态加载失败</h2><p>{{ loadError }}</p></div>
      <button class="btn" type="button" @click="loadStatus">重新加载</button>
    </section>
    <template v-else-if="status">
      <section v-if="isAdmin" class="setup-hero">
        <div>
          <h1>安装向导</h1>
          <p>先确认网页和邮箱域名，再检查 HTTPS 证书与 DNS 记录。网页证书由 Caddy 自动申请和续期。</p>
        </div>
        <div class="setup-progress-card">
          <span>安装进度</span>
          <strong>{{ status.completed ? '基础配置已完成' : '等待管理员确认' }}</strong>
          <div class="progress-line"><i :style="{ width: status.completed ? '100%' : '55%' }"></i></div>
          <ul>
            <li class="done"><Check :size="12" />管理员已登录</li>
            <li :class="{ done: status.httpsManaged }"><Check v-if="status.httpsManaged" :size="12" /><span v-else>2</span>网页 HTTPS 已托管</li>
            <li :class="{ done: Boolean(status.defaultDomain) }"><Check v-if="status.defaultDomain" :size="12" /><span v-else>3</span>邮箱域名已配置</li>
            <li :class="{ done: Boolean(status.domain?.dnsVerifiedAt) }"><Check v-if="status.domain?.dnsVerifiedAt" :size="12" /><span v-else>4</span>DNS 检查已通过</li>
          </ul>
        </div>
      </section>

      <div class="setup-content">
        <div v-if="!status.authenticated" class="setup-gate card">
          <ShieldCheck :size="28" />
          <div><h2>需要管理员身份</h2><p>请使用管理员账户登录以打开安装向导。</p></div>
          <RouterLink class="btn primary" :to="`/login?next=${encodeURIComponent('/setup')}`">管理员登录 <ArrowRight :size="15" /></RouterLink>
        </div>
        <div v-else-if="!isAdmin" class="setup-gate card">
          <TriangleAlert :size="28" />
          <div><h2>当前账户不是管理员</h2><p>请使用安装脚本生成的管理员账户登录，或让管理员完成此步骤。</p></div>
        </div>

        <template v-else>
          <section class="setup-step card">
            <div class="step-number">01</div>
            <div class="step-body">
              <div class="step-title"><div><h2>确认网页与邮箱域名</h2></div><Server :size="22" /></div>
              <div class="alert warn">
                <strong>先分清三个名字：</strong>邮箱域名决定邮箱地址；网页域名决定浏览器地址和 HTTPS；SMTP 主机名决定 MX 目标和 STARTTLS 证书。三者可以不同。真正的网页证书域名由服务器 <code>.env</code> 中的 <code>WEB_DOMAIN</code> 决定；修改后请运行 <code>./scripts/manage.sh domain</code>。
              </div>
              <div class="domain-map">
                <div><span>邮箱域名</span><strong class="mono">{{ form.mailDomain || 'example.com' }}</strong><small>邮箱地址：name@{{ form.mailDomain || 'example.com' }}；MX 主机填 @</small></div>
                <div><span>网页域名</span><strong class="mono">{{ form.webDomain || 'mail.example.com' }}</strong><small>浏览器访问：https://{{ form.webDomain || 'mail.example.com' }}</small></div>
                <div><span>SMTP 主机名</span><strong class="mono">{{ status.smtpHostname || 'mail.' + (form.mailDomain || 'example.com') }}</strong><small>MX 目标、TLS 证书名和 PTR 都使用它</small></div>
              </div>
              <div class="form-grid setup-form">
                <label class="field"><span>邮局名称</span><input v-model="form.appName" class="input" maxlength="80"></label>
                <label class="field"><span>网页域名（浏览器访问）</span><input v-model.trim="form.webDomain" class="input" placeholder="mail.example.com"></label>
                <label class="field"><span>邮箱域名（邮箱地址 @ 后面）</span><input v-model.trim="form.mailDomain" class="input" placeholder="example.com"></label>
                <p v-if="status.domain && status.domain.status !== 'active' && form.mailDomain.toLowerCase() === status.domain.name.toLowerCase()" class="alert warn">当前邮箱域名尚未启用。请先在后台域名管理中手动启用，或选择其他域名。</p>
                <label class="field"><span>VPS 公网 IP</span><input v-model.trim="form.publicIp" class="input" placeholder="203.0.113.10"></label>
                <label class="check-row"><input v-model="form.anonymousEnabled" type="checkbox">允许匿名建箱（永久与发信权限在系统设置中管理）</label>
                <label class="check-row"><input v-model="form.registrationEnabled" type="checkbox">开放用户账户注册</label>
              </div>
              <p v-if="saveError" class="form-error" role="alert">{{ saveError }}</p>
              <div class="btn-row"><button class="btn primary" :disabled="saving" @click="saveSetup">{{ saving ? '正在保存…' : status.completed ? '更新公开设置' : '保存并生成 DNS 记录' }} <ArrowRight v-if="!saving" :size="15" /></button></div>
            </div>
          </section>

          <section class="setup-step card">
            <div class="step-number">02</div>
            <div class="step-body">
              <div class="step-title"><div><h2>让 Caddy 自动签发证书</h2></div><LockKeyhole :size="22" /></div>
              <p class="step-copy">一键脚本启动 Caddy 后，只要网页域名的 A/AAAA 记录已经指向本机，并且公网 80/443 端口可访问，Caddy 会自动申请并续期 Let’s Encrypt 证书。无需手动运行 certbot。</p>
              <div class="https-grid">
                <div><span>当前网页域名</span><strong class="mono">{{ status.webDomain || '尚未配置' }}</strong></div>
                <div><span>证书管理</span><strong>{{ status.httpsManaged ? 'Caddy 自动托管' : '等待 WEB_DOMAIN 配置' }}</strong></div>
                <div><span>预期地址</span><strong class="mono">{{ status.webDomain ? `https://${status.webDomain}` : '—' }}</strong></div>
              </div>
              <div class="code-line"><code>./scripts/manage.sh domain</code><button class="icon-button" aria-label="复制域名管理命令" @click="copy('./scripts/manage.sh domain')"><Clipboard :size="14" /></button></div>
              <div class="port-list"><span><b>80</b> ACME 验证 / HTTP 跳转</span><span><b>443</b> HTTPS</span><span><b>25</b> SMTP 收信</span></div>
              <p class="fine-print">云服务商常默认封锁 25 端口。请先提交解封申请，再设置 PTR/rDNS。若使用外部 CDN，请确认其支持 25 端口或在 DNS 中绕过代理。</p>
            </div>
          </section>

          <section v-if="status.defaultDomain" class="setup-step card">
            <div class="step-number">03</div>
            <div class="step-body">
              <div class="step-title"><div><h2>{{ status.defaultDomain }} 的 DNS 配置</h2></div><Globe2 :size="22" /></div>
              <div class="alert">
                <strong>MX 怎么填：</strong>主机/名称是 <code>@</code>，代表邮箱域名 <code>{{ status.defaultDomain }}</code>；值是 <code>10 {{ status.smtpHostname }}</code>。不要填 VPS IP，也不要把值写成 <code>{{ status.defaultDomain }}</code>。如果 DNS 面板要求完整域名，MX 主机填 <code>{{ status.defaultDomain }}</code>。
              </div>
              <div v-if="status.webDomain && status.webDomain !== status.smtpHostname" class="alert warn">
                <strong>网页域名独立：</strong><code>{{ status.webDomain }}</code> 需要单独的 A/AAAA 记录指向本机；MX 目标仍然使用 <code>{{ status.smtpHostname }}</code>。
              </div>
              <div class="record-list">
                <div v-for="record in records" :key="record.key" class="record-row">
                  <span class="record-type">{{ record.type }}</span>
                  <div><strong class="mono">{{ record.name }}</strong><p>{{ record.note || '添加到域名的 DNS 管理面板。' }}</p></div>
                  <div class="record-value mono">{{ record.value }}</div>
                  <button class="icon-button" aria-label="复制记录值" @click="copy(record.value)"><Clipboard :size="14" /></button>
                </div>
              </div>
              <div class="alert"><strong>PTR/rDNS：</strong>请在 VPS 服务商控制台将公网 IP 的反向解析设置为 <code>{{ status.smtpHostname }}</code>。这与普通 DNS 记录分开管理，是提升发信到达率的重要步骤。</div>
              <button class="btn" :disabled="checking" @click="checkDns"><RefreshCw :size="15" :class="{ spin: checking }" />{{ checking ? '正在查询…' : '检查 DNS 配置' }}</button>

              <div v-if="checkResult" class="dns-results">
                <div class="dns-summary" :class="checkResult.summary.all ? 'ok' : 'pending'">
                  <CheckCircle2 v-if="checkResult.summary.all" :size="20" /><TriangleAlert v-else :size="20" />
                  <div><strong>{{ checkResult.summary.all ? '域名配置完整' : '还有项目未通过或待核验' }}</strong><p>MX {{ checkResult.summary.mx ? '✓' : '×' }} · 地址 {{ checkResult.summary.address ? '✓' : '×' }} · SPF {{ checkResult.summary.spf ? '✓' : checkResult.summary.spfStatus === 'manual' ? '需人工核验' : checkResult.summary.spfStatus === 'multiple' ? '记录重复' : '×' }} · HELO SPF {{ checkResult.summary.heloSpf ? '✓' : '可选' }} · DKIM {{ checkResult.summary.dkim ? '✓' : '×' }} · DMARC {{ checkResult.summary.dmarc ? '✓' : '×' }}</p></div>
                </div>
                <div v-if="checkResult.recommendations?.length" class="alert warn">
                  <strong>可选优化：</strong>{{ checkResult.recommendations.join(' ') }}
                </div>
                <div class="check-list">
                  <div v-for="item in checkResult.checks" :key="`${item.type}-${item.name}`" class="check-item">
                    <span :class="item.ok ? 'yes' : 'no'">{{ item.ok ? '●' : '○' }}</span>
                    <div><strong>{{ item.type }}</strong><small>{{ item.name }}</small></div>
                    <code>{{ item.values?.length ? item.values.map(v => v.exchange || v).join(', ') : item.error || '未找到记录' }}</code>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section v-else class="setup-step card muted-step">
            <div class="step-number">03</div>
            <div class="step-body"><div class="step-title"><div><h2>先保存邮箱域名</h2></div><Route :size="22" /></div><p class="step-copy">保存后系统会生成 DKIM 密钥，并在这里列出 MX、SPF、DKIM、DMARC 与 mail 主机记录。</p></div>
          </section>

          <section class="setup-step card">
            <div class="step-number">04</div>
            <div class="step-body">
              <div class="step-title"><div><h2>部署与排查</h2></div><TerminalSquare :size="22" /></div>
              <div class="ops-grid">
                <div><CloudCog :size="18" /><strong>查看服务状态</strong><code>./scripts/manage.sh status</code></div>
                <div><RefreshCw :size="18" /><strong>跟踪证书与应用日志</strong><code>./scripts/manage.sh logs</code></div>
                <div><ShieldCheck :size="18" /><strong>验证 HTTPS</strong><code>./scripts/manage.sh https</code></div>
              </div>
              <div class="btn-row"><RouterLink class="btn primary" to="/mail">进入邮箱工作台 <ArrowRight :size="15" /></RouterLink><RouterLink class="btn" to="/admin">管理后台</RouterLink></div>
            </div>
          </section>
        </template>
      </div>
    </template>
  </div>
</template>

<style scoped>
.setup-page { background: var(--bg); min-height: 100dvh; overflow-wrap: anywhere; }
.setup-nav-actions { display: flex; align-items: center; gap: 10px; }
.setup-loading { min-height: 65vh; display: grid; place-content: center; justify-items: center; color: var(--muted); }
.setup-hero, .setup-content { width: var(--page-width); margin: auto; }
.setup-hero { display: grid; grid-template-columns: 1fr 1.25fr; align-items: center; gap: 5%; padding-block: 32px; }
.setup-hero h1 { margin: 0; font-size: clamp(30px, 3.4vw, 44px); line-height: 1.3; letter-spacing: -.03em; }
.setup-hero > div > p { margin: 12px 0 0; color: var(--ink-soft); line-height: 1.8; }
.setup-progress-card { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--ink); padding: var(--panel-padding); }
.setup-progress-card > span { color: var(--muted); font-size: var(--font-control); }
.setup-progress-card > strong { display: block; margin-top: 2px; font-size: 21px; }
.progress-line { height: 4px; margin: 14px 0 18px; overflow: hidden; background: var(--surface-3); border-radius: 4px; }
.progress-line i { display: block; height: 100%; background: var(--primary); }
.setup-progress-card ul { margin: 0; padding: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; list-style: none; }
.setup-progress-card li { display: flex; align-items: center; gap: 8px; font-size: var(--font-control); }
.setup-progress-card li span, .setup-progress-card li svg { flex: none; width: 19px; height: 19px; display: grid; place-items: center; border: 1px solid currentColor; border-radius: 50%; font-size: 12px; }
.setup-progress-card li.done svg { background: var(--primary); color: var(--on-primary); padding: 2px; }
.setup-content { padding-bottom: 80px; display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-5); }
.setup-content > .setup-gate { margin-top: 24px; }
.setup-gate { padding: 28px; display: flex; align-items: center; gap: 20px; border-left: 3px solid var(--primary); }
.setup-gate > svg { color: var(--primary); flex-shrink: 0; }
.setup-gate h2 { margin: 0; font-size: 24px; font-weight: 700; }
.setup-gate p { margin: 4px 0 0; color: var(--muted); }
.setup-gate .btn { margin-left: auto; flex-shrink: 0; }
.setup-step { position: relative; padding: clamp(18px, 2.4vw, 32px); }
.step-number { position: absolute; display: grid; place-items: center; width: 34px; height: 34px; background: var(--primary-soft); color: var(--primary); border-radius: var(--radius-sm); font-size: var(--font-label); font-weight: 700; }
.step-title { min-height: 34px; margin: 0 0 20px 46px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.step-title h2 { margin: 0; font-size: 21px; line-height: 1.45; }
.step-title svg { flex: none; color: var(--muted); }
.step-copy { margin: -5px 0 20px; color: var(--muted); line-height: 1.8; }
.domain-map { margin: 20px 0; display: grid; grid-template-columns: repeat(3, 1fr); border: 1px solid var(--line); background: var(--surface-2); }
.domain-map div { min-width: 0; padding: 16px; display: grid; gap: 5px; border-right: 1px solid var(--line); }
.domain-map div:last-child { border-right: 0; }
.domain-map span { color: var(--muted); font-size: var(--font-caption); letter-spacing: .07em; text-transform: uppercase; }
.domain-map strong { min-width: 0; color: var(--primary); font-size: var(--font-control); overflow-wrap: anywhere; }
.domain-map small { color: var(--muted); font-size: var(--font-caption); line-height: 1.55; }
.setup-form { margin-top: 20px; }
.step-body > .alert + .alert, .step-body > .alert + .btn, .step-body > .setup-form + .btn-row { margin-top: 14px; }
.step-body > .alert + .record-list { margin-top: 18px; }
.step-body > .btn-row { margin-top: 18px; }
.step-body > .step-title + .alert { margin-top: 0; }
.https-grid { margin: 20px 0; display: grid; grid-template-columns: repeat(3, 1fr); border: 1px solid var(--line); }
.https-grid div { padding: 14px; display: grid; gap: 3px; border-right: 1px solid var(--line); }
.https-grid div:last-child { border-right: 0; }
.https-grid span { color: var(--muted); font-size: var(--font-caption); text-transform: uppercase; letter-spacing: .07em; }
.https-grid strong { font-size: var(--font-control); overflow-wrap: anywhere; }
.code-line { display: flex; align-items: center; gap: 8px; }
.code-line code { flex: 1; min-width: 0; padding: 10px 13px; border: 1px solid var(--line); background: var(--surface-2); color: var(--primary); font-family: "Cascadia Code", Consolas, monospace; font-size: var(--font-control); }
.port-list { margin-top: 15px; display: flex; flex-wrap: wrap; gap: 16px; color: var(--muted); font-size: var(--font-caption); }
.port-list b { color: var(--ink); font-size: 16px; font-weight: 700; }
.fine-print { margin: 14px 0 0; color: var(--muted); font-size: var(--font-caption); }
.record-list { margin-bottom: 17px; border-top: 1px solid var(--line); }
.record-row { padding: 12px 0; display: grid; grid-template-columns: 70px minmax(110px, .55fr) minmax(220px, 1.45fr) 38px; gap: 14px; align-items: center; border-bottom: 1px solid var(--line-soft); }
.record-type { padding: 4px 7px; border: 1px solid var(--line); color: var(--primary); background: var(--primary-soft); font-size: var(--font-caption); font-weight: 700; text-align: center; }
.record-row strong { font-size: var(--font-control); }
.record-row p { margin: 2px 0 0; color: var(--muted); font-size: var(--font-caption); }
.record-value { color: var(--ink-soft); font-size: var(--font-caption); overflow-wrap: anywhere; }
.dns-results { margin-top: 20px; padding-top: 20px; border-top: 1px solid var(--line); }
.dns-summary { padding: 14px; display: flex; gap: 11px; border: 1px solid var(--line); }
.dns-summary.ok { color: var(--primary); background: var(--primary-soft); border-color: color-mix(in srgb, var(--primary) 35%, var(--line)); }
.dns-summary.pending { color: var(--amber); background: var(--amber-soft); }
.dns-summary strong { font-size: var(--font-control); }
.dns-summary p { margin: 2px 0 0; color: var(--ink-soft); font-size: var(--font-caption); }
.check-list { margin-top: 10px; display: grid; gap: 5px; }
.check-item { padding: 8px 10px; display: grid; grid-template-columns: 15px 120px 1fr; gap: 8px; align-items: center; border: 1px solid var(--line-soft); background: var(--surface-2); }
.check-item .yes { color: var(--primary); }
.check-item .no { color: var(--coral); }
.check-item strong { font-size: var(--font-caption); }
.check-item small { display: block; color: var(--muted); font-size: var(--font-caption); }
.check-item code { color: var(--ink-soft); font-size: var(--font-caption); overflow-wrap: anywhere; }
.ops-grid { margin-bottom: 20px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.ops-grid div { padding: 14px; display: flex; flex-direction: column; gap: 6px; border: 1px solid var(--line); background: var(--surface-2); }
.ops-grid svg { color: var(--primary); }
.ops-grid strong { font-size: var(--font-control); }
.ops-grid code { color: var(--muted); font-size: var(--font-caption); overflow-wrap: anywhere; }
.domain-map, .https-grid, .ops-grid div, .code-line code, .dns-summary, .record-type { border-radius: var(--radius-sm); }
.spin { animation: spin .8s linear infinite; }
@media (max-width: 900px) {
  .setup-hero { grid-template-columns: minmax(0, 1fr); }
  .setup-hero { padding-block: 28px; gap: 20px; }
  .https-grid, .ops-grid, .domain-map { grid-template-columns: 1fr; }
  .domain-map div { border-right: 0; border-bottom: 1px solid var(--line); }
  .domain-map div:last-child { border-bottom: 0; }
  .https-grid div { border-right: 0; border-bottom: 1px solid var(--line); }
  .record-row { grid-template-columns: 56px minmax(0, 1fr) 38px; }
  .record-value { grid-column: 2 / 3; }
  .record-row .icon-button { grid-column: 3; grid-row: 1 / 3; }
}
@media (max-width: 600px) {
  .setup-progress-card ul { grid-template-columns: 1fr; }
  .setup-progress-card { padding: 18px; }
  .setup-nav-actions .pill { display: none; }
  .setup-gate { align-items: flex-start; flex-wrap: wrap; }
  .setup-gate .btn { margin-left: 0; width: 100%; }
  .step-title h2 { font-size: 18px; }
  .check-item { grid-template-columns: 15px 1fr; }
  .check-item code { grid-column: 2; }
}
</style>
