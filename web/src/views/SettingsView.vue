<script setup>
import { plugins, hidePlugin, hiddenPlugins } from '../lib/plugins.js';
import ThemedSelect from '../components/ThemedSelect.vue';
import { vDialogFocus } from '../components/dialogFocus.js';
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  AtSign, Bot, Check, Copy, ExternalLink, KeyRound, Link2, Mail,
  Plus, Save, Settings2, ShieldCheck, Trash2, UserRound, Users, X
} from 'lucide-vue-next';
import ConsoleFrame from '../components/ConsoleFrame.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import WrappingSelect from '../components/WrappingSelect.vue';
import DomainSelect from '../components/DomainSelect.vue';
import EmptyState from '../components/EmptyState.vue';
import MailboxClaimForm from '../components/MailboxClaimForm.vue';
import { api } from '../lib/api.js';
import { appState, loadAppState } from '../lib/store.js';
import { mailboxEdits, toLocalInput } from '../lib/mailbox-edit.js';
import { formatDate } from '../lib/format.js';
import { toast, toastError } from '../lib/toast.js';

defineProps({ theme: String });
defineEmits(['theme', 'logout']);

const route = useRoute();
const router = useRouter();
const tabs = [
  { id: 'account', label: '账户', icon: UserRound },
  { id: 'mailbox', label: '邮箱', icon: Mail },
  { id: 'telegram', label: 'Telegram', icon: Bot },
  { id: 'developer', label: '开发者', icon: KeyRound }
];
const activeTab = computed(() => tabs.some((tab) => tab.id === route.params.tab) ? route.params.tab : 'account');
const mailboxes = computed(() => appState.mailboxes || []);
const activeMailboxId = ref('');
const activeMailbox = computed(() => mailboxes.value.find((box) => box.id === activeMailboxId.value) || mailboxes.value[0] || null);
const isUserAccount = computed(() => Boolean(appState.session?.userId));
const expiryRestricted = computed(() => !isUserAccount.value && !!activeMailbox.value?.expires_at
  && appState.meta.anonymousPermanentEnabled !== true);
const saving = ref('');
const loading = ref(false);
const aliases = ref([]);
const domains = ref([]);
const bindings = ref([]);
const members = ref([]);
const memberOwner = ref(null);
const apiKeys = ref([]);
const bindCode = ref(null);
const newKey = ref(null);
const confirmDelete = ref(false);
const confirmRevokeClients = ref(false);
const memberToRemove = ref(null);
const keyToRevoke = ref(null);
const aliasForm = reactive({ localPart: '', domain: '' });
const memberForm = reactive({ email: '', permission: 'read' });
const keyForm = reactive({ name: '', mailboxId: '', scopes: ['read'], expiresInDays: 365 });
let mailboxDataRequest = 0;
const keyMailboxes = computed(() => mailboxes.value.filter(box => box.can_bind_api_key === true));
const invalidKeyTarget = computed(() => !!keyForm.mailboxId && !keyMailboxes.value.some(box => box.id === keyForm.mailboxId));
const keyScopes = [
  { id: 'read', label: '读取', description: '查看邮件、验证码和附件。' },
  { id: 'send', label: '发信', description: '通过有发信权限的邮箱发送邮件。' },
  { id: 'manage', label: '管理', description: '包含读取权限，不包含发信权限。' }
];
function keyStatus(key) {
  if (key.revoked_at) return '已撤销';
  if (key.expires_at && Date.parse(key.expires_at) <= Date.now()) return '已过期';
  return key.mailbox_available === false ? '邮箱不可用' : '有效';
}
const mailboxForm = reactive({ label: '', password: '', expiresAt: '', permanent: false, disabled: false });
const user = computed(() => ({
  email: appState.session?.userEmail || '邮箱专用会话',
  role: appState.session?.role || 'mailbox',
  displayName: appState.session?.displayName || '',
  mailboxOnly: Boolean(appState.session?.mailboxId && !appState.session?.userId)
}));
const canManageMailbox = computed(() => activeMailbox.value?.permission === 'manage');
const canManageMembers = computed(() => isUserAccount.value && canManageMailbox.value);
const permissionOptions = [
  { value: 'read', label: '阅读邮件' },
  { value: 'write', label: '阅读、整理、发信' },
  { value: 'manage', label: '完全管理' }
];
const aliasAddress = computed(() => aliasForm.localPart && aliasForm.domain ? `${aliasForm.localPart}@${aliasForm.domain}` : `alias@${aliasForm.domain || 'domain'}`);

function permissionLabel(value) {
  return permissionOptions.find((option) => option.value === value)?.label || '阅读邮件';
}

function syncMailboxForm() {
  const box = activeMailbox.value;
  if (!box) return;
  mailboxForm.label = box.label || '';
  mailboxForm.password = '';
  mailboxForm.expiresAt = toLocalInput(box.expires_at);
  mailboxForm.permanent = box.expires_at === null;
  mailboxForm.disabled = Boolean(box.disabled);
  aliasForm.localPart = '';
}
function setMailboxExpiry(days) {
  mailboxForm.permanent = false;
  mailboxForm.expiresAt = toLocalInput(new Date(Date.now() + Number(days) * 24 * 60 * 60 * 1000));
}
async function copy(value, label = '内容') {
  try { await navigator.clipboard.writeText(String(value)); toast(`${label}已复制`); }
  catch { toast('无法自动复制，请手动选择文本', 'error'); }
}
function mailboxContext() {
  const mailboxId = activeMailbox.value?.id;
  const revision = mailboxDataRequest;
  return { mailboxId, current: () => mailboxId === activeMailbox.value?.id && revision === mailboxDataRequest };
}
async function loadMailboxData() {
  const mailbox = activeMailbox.value;
  const mailboxId = mailbox?.id || '';
  const requestId = ++mailboxDataRequest;
  const tab = activeTab.value;
  const current = () => requestId === mailboxDataRequest && activeMailbox.value?.id === mailboxId && activeTab.value === tab;
  memberToRemove.value = null;
  aliases.value = [];
  bindings.value = [];
  members.value = [];
  memberOwner.value = null;
  loading.value = Boolean(mailbox);
  if (!mailbox) return;
  try {
    const requests = [
      api(`/api/mailboxes/${mailboxId}/aliases`),
      api('/api/mailboxes/domains/public'),
      api(`/api/telegram/${mailboxId}/status`)
    ];
    if (canManageMembers.value) requests.push(api(`/api/mailboxes/${mailboxId}/members`));
    const [aliasRows, domainRows, bindingRows, memberData] = await Promise.all(requests);
    // A mailbox/tab switch can leave an older Promise.all in flight. Never let
    // that response repopulate the newly selected mailbox's settings.
    if (!current()) return;
    aliases.value = aliasRows || [];
    domains.value = domainRows || [];
    bindings.value = bindingRows || [];
    members.value = memberData?.members || [];
    memberOwner.value = memberData?.owner || null;
    if (!aliasForm.domain && domains.value.length) aliasForm.domain = domains.value[0];
  } catch (error) {
    if (current()) toastError(error);
  } finally {
    if (requestId === mailboxDataRequest) loading.value = false;
  }
}
async function loadKeys() {
  if (!isUserAccount.value) return;
  try { apiKeys.value = await api('/api/keys'); } catch (error) { toastError(error); }
}
async function refreshAll() {
  try { await loadAppState(true); }
  catch { return; } // The workspace reconnect control will remount this view.
  if (!activeMailboxId.value && mailboxes.value.length) activeMailboxId.value = mailboxes.value[0].id;
  syncMailboxForm();
  if (activeTab.value === 'mailbox' || activeTab.value === 'telegram') await loadMailboxData();
  if (activeTab.value === 'developer') await loadKeys();
}
async function saveMailbox() {
  if (!activeMailbox.value) return;
  if (!mailboxForm.permanent && !mailboxForm.expiresAt) {
    toast('请设置到期时间，或勾选永久邮箱', 'error');
    return;
  }
  saving.value = 'mailbox';
  try {
    const target = activeMailbox.value;
    const body = mailboxEdits(target, mailboxForm);
    if (mailboxForm.password) body.password = mailboxForm.password;
    if (!Object.keys(body).length) return toast('邮箱设置没有变化');
    const mailboxId = target.id;
    const updated = await api(`/api/mailboxes/${mailboxId}`, { method: 'PATCH', body });
    Object.assign(target, updated);
    if (target !== activeMailbox.value) return;
    syncMailboxForm();
    if (body.password) { bindCode.value = null; bindings.value = []; }
    toast(body.password ? '密码已更新；专用会话、邮箱 API Key 和 Telegram 授权均已撤销' : updated.sessionsRevoked ? '邮箱设置已保存；该邮箱的专用登录会话已失效' : '邮箱设置已保存');
    if (updated.sessionsRevoked && appState.session?.mailboxId === mailboxId) {
      window.setTimeout(() => router.push('/login?next=/settings/mailbox'), 900);
    }
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function removeMailbox() {
  const mailboxId = activeMailbox.value?.id;
  if (!mailboxId || !confirmDelete.value) return;
  saving.value = 'delete';
  try {
    await api(`/api/mailboxes/${mailboxId}`, { method: 'DELETE' });
    if (activeMailbox.value?.id === mailboxId) confirmDelete.value = false;
    toast('邮箱已删除');
    await loadAppState(true);
    // Refresh the list even after a switch, but leave the new selection alone.
    if (activeMailboxId.value === mailboxId) activeMailboxId.value = mailboxes.value[0]?.id || '';
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function addAlias() {
  const { mailboxId, current } = mailboxContext();
  if (!mailboxId || !aliasForm.localPart || !aliasForm.domain) return;
  saving.value = 'alias';
  try {
    const row = await api(`/api/mailboxes/${mailboxId}/aliases`, { method: 'POST', body: { localPart: aliasForm.localPart, domain: aliasForm.domain } });
    if (!current()) return;
    aliases.value.push(row);
    aliasForm.localPart = '';
    toast('别名已添加，可直接用于收信和发信');
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function removeAlias(alias) {
  const { mailboxId, current } = mailboxContext();
  if (!mailboxId || !aliases.value.includes(alias)) return;
  try {
    await api(`/api/mailboxes/${mailboxId}/aliases/${alias.id}`, { method: 'DELETE' });
    if (!current()) return;
    aliases.value = aliases.value.filter((item) => item.id !== alias.id);
    toast('别名已删除');
  } catch (error) { toastError(error); }
}
async function addMember() {
  const { mailboxId, current } = mailboxContext();
  if (!mailboxId || !memberForm.email.trim()) return;
  saving.value = 'member-add';
  try {
    const row = await api(`/api/mailboxes/${mailboxId}/members`, {
      method: 'POST',
      body: { email: memberForm.email.trim(), permission: memberForm.permission }
    });
    if (!current()) return;
    members.value = [
      ...members.value.filter((member) => member.user_id !== row.userId),
      {
        user_id: row.userId, email: row.email, display_name: row.displayName,
        permission: row.permission, created_at: new Date().toISOString()
      }
    ];
    memberForm.email = '';
    memberForm.permission = 'read';
    toast('邮箱成员已添加');
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function updateMemberPermission(member, permission) {
  const { mailboxId, current } = mailboxContext();
  if (!mailboxId || !members.value.includes(member) || permission === member.permission) return;
  saving.value = `member-${member.user_id}`;
  try {
    await api(`/api/mailboxes/${mailboxId}/members/${member.user_id}`, {
      method: 'PATCH', body: { permission }
    });
    if (!current()) return;
    member.permission = permission;
    toast('成员权限已更新');
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function removeMember() {
  const { mailboxId, current } = mailboxContext();
  const member = memberToRemove.value;
  if (!mailboxId || !member || !members.value.includes(member)) return;
  saving.value = 'member-remove';
  try {
    await api(`/api/mailboxes/${mailboxId}/members/${member.user_id}`, { method: 'DELETE' });
    if (!current()) return;
    members.value = members.value.filter((item) => item.user_id !== member.user_id);
    memberToRemove.value = null;
    toast('邮箱成员已移除');
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function createBindCode() {
  const { mailboxId, current } = mailboxContext();
  if (!mailboxId) return;
  saving.value = 'bind';
  try {
    const code = await api(`/api/telegram/${mailboxId}/bind-code`, { method: 'POST', body: {} });
    if (current()) bindCode.value = code;
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function unlinkTelegram(link) {
  const { mailboxId, current } = mailboxContext();
  if (!mailboxId || !bindings.value.includes(link)) return;
  try {
    await api(`/api/telegram/${mailboxId}/links/${link.id}`, { method: 'DELETE' });
    if (!current()) return;
    bindings.value = bindings.value.filter((item) => item.id !== link.id);
    toast('Telegram 绑定已解除');
  } catch (error) { toastError(error); }
}
async function revokeClients() {
  const { mailboxId, current } = mailboxContext();
  if (!mailboxId || !confirmRevokeClients.value) return;
  saving.value = 'revoke-clients';
  try {
    await api(`/api/telegram/${mailboxId}/revoke-clients`, { method: 'POST', body: {} });
    if (!current()) return;
    confirmRevokeClients.value = false;
    bindCode.value = null;
    bindings.value = [];
    toast('邮箱专用客户端授权已撤销');
    if (appState.session?.mailboxId === mailboxId) router.push('/login?next=/settings/mailbox');
    else await loadMailboxData();
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function createKey() {
  if (!keyForm.name.trim()) return;
  if (invalidKeyTarget.value) return toast('所选邮箱已不可用，请重新选择', 'error');
  saving.value = 'key';
  try {
    newKey.value = await api('/api/keys', { method: 'POST', body: { name: keyForm.name, mailboxId: keyForm.mailboxId || null, scopes: keyForm.scopes, expiresInDays: Number(keyForm.expiresInDays) } });
    keyForm.name = '';
    keyForm.mailboxId = '';
    keyForm.scopes = ['read'];
    await loadKeys();
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
async function revokeKey(key) {
  if (!key || saving.value) return;
  saving.value = 'revoke-key';
  try {
    await api(`/api/keys/${key.id}`, { method: 'DELETE' });
    keyToRevoke.value = null;
    await loadKeys();
    toast('API Key 已撤销');
  } catch (error) { toastError(error); }
  finally { saving.value = ''; }
}
function toggleScope(scope) {
  keyForm.scopes = keyForm.scopes.includes(scope) ? keyForm.scopes.filter((item) => item !== scope) : [...keyForm.scopes, scope];
}
watch(() => activeMailbox.value?.id, async () => {
  confirmDelete.value = false;
  confirmRevokeClients.value = false;
  bindCode.value = null;
  memberToRemove.value = null;
  memberForm.email = '';
  memberForm.permission = 'read';
  syncMailboxForm();
  if (activeTab.value === 'mailbox' || activeTab.value === 'telegram') await loadMailboxData();
});
watch(activeTab, async (tab) => {
  if (tab === 'mailbox' || tab === 'telegram') await loadMailboxData();
  if (tab === 'developer') await loadKeys();
});
onMounted(refreshAll);
</script>
<template>
  <ConsoleFrame class="settings-page" title="用户设置" :section="tabs.find(tab => tab.id === activeTab)?.label"
    :theme="theme" @theme="$emit('theme')" @logout="$emit('logout')">
    <template #navigation>
      <nav class="settings-nav console-nav" aria-label="设置分类">
        <RouterLink v-for="tab in tabs" :key="tab.id" :to="`/settings/${tab.id}`" :class="{ active: activeTab === tab.id }" :aria-current="activeTab === tab.id ? 'page' : undefined">
          <component :is="tab.icon" :size="16" /><span>{{ tab.label }}</span>
        </RouterLink>
        <div class="settings-nav-note"><ShieldCheck :size="15" /><span>账户和邮箱的修改会写入审计日志。</span></div>
      </nav>
    </template>
    <div class="settings-main">
        <section v-if="activeTab === 'account'" class="settings-section stack">
          <div class="card settings-card">
            <div class="section-heading"><div><h2>当前账户</h2></div><UserRound :size="22" /></div>
            <div class="profile-grid">
              <div><span>登录身份</span><strong>{{ user.email }}</strong></div>
              <div><span>权限角色</span><strong>{{ user.mailboxOnly ? '邮箱专用会话' : user.role === 'admin' ? '管理员' : '普通用户' }}</strong></div>
              <div><span>显示名称</span><strong>{{ user.displayName || '未设置' }}</strong></div>
              <div><span>关联邮箱</span><strong>{{ mailboxes.length }} 个</strong></div>
            </div>
            <div class="alert"><strong>账户与邮箱是两种身份。</strong>账户可以统一管理多个邮箱。使用邮箱密码登录时只能访问指定信箱。管理员账户还可以进入管理后台处理域名、发件队列与备份。</div>
            <div class="btn-row"><RouterLink to="/mail" class="btn primary"><Mail :size="15" />进入邮箱工作台</RouterLink><RouterLink v-if="appState.session?.role === 'admin'" to="/admin" class="btn"><ShieldCheck :size="15" />管理后台</RouterLink></div>
          </div>
          <div v-if="plugins.some(p => appState.meta.plugins?.[p.id]?.enabled)" class="card settings-card">
            <div class="section-heading"><div><h2>插件显示</h2><p>仅保存在当前浏览器，不影响其他访客。</p></div></div>
            <template v-for="plugin in plugins" :key="plugin.id">
              <label v-if="appState.meta.plugins?.[plugin.id]?.enabled" class="btn-row">
                <input type="checkbox" :checked="!hiddenPlugins[plugin.id]" @change="hidePlugin(plugin.id, !$event.target.checked)" />
                在本机显示{{ plugin.name }}
              </label>
            </template>
          </div>
          <div class="card settings-card">
            <div class="section-heading"><div><h2>会话保护</h2></div><Settings2 :size="22" /></div>
            <div class="security-list">
              <div><Check :size="15" /><span><strong>HttpOnly 会话 Cookie</strong><small>登录令牌不会暴露给页面脚本。</small></span></div>
              <div><Check :size="15" /><span><strong>CSRF Token</strong><small>登录后的网页写请求使用会话级请求令牌。</small></span></div>
              <div><Check :size="15" /><span><strong>登录限流与审计</strong><small>异常频率会受限，身份操作保留审计记录。</small></span></div>
            </div>
          </div>
          <div v-if="isUserAccount" class="card settings-card">
            <div class="section-heading"><div><h2>绑定已有邮箱</h2></div><Mail :size="22" /></div>
            <MailboxClaimForm />
          </div>
        </section>

        <section v-if="activeTab === 'mailbox'" class="settings-section stack">
          <div class="card settings-card">
            <div class="section-heading"><div><h2>邮箱属性</h2></div><Mail :size="22" /></div>
            <label v-if="mailboxes.length" class="field mailbox-select"><span>当前邮箱</span>
              <WrappingSelect :text="activeMailbox?.address">
                <ThemedSelect aria-label="当前邮箱" v-model="activeMailboxId" class="select mono"><option v-for="box in mailboxes" :key="box.id" :value="box.id">{{ box.address }}</option></ThemedSelect>
              </WrappingSelect>
            </label>
            <div v-else class="empty-mini">还没有邮箱。<RouterLink to="/mail">去创建一个</RouterLink></div>
            <template v-if="activeMailbox">
              <div class="mailbox-identity"><span class="mailbox-monogram">{{ (activeMailbox.label || activeMailbox.address).slice(0, 1).toUpperCase() }}</span><div><strong class="mono">{{ activeMailbox.address }}</strong><small>创建于 {{ formatDate(activeMailbox.created_at) }} · {{ permissionLabel(activeMailbox.permission) }}</small></div></div>
              <form v-if="canManageMailbox" class="mailbox-profile-form" @submit.prevent="saveMailbox">
                <div class="mailbox-profile-fields">
                  <label class="field"><span>显示标签</span><input v-model="mailboxForm.label" class="input" maxlength="80" placeholder="例如：产品注册"></label>
                  <label class="field"><span>更换访问密码（可选）</span><input v-model="mailboxForm.password" class="input" type="password" autocomplete="new-password" minlength="4" maxlength="128" placeholder="留空则不修改"><small>修改密码后，该邮箱的专用登录会话会立即失效。</small></label>
                </div>
                <fieldset class="expiry-control">
                  <legend>邮箱有效期</legend>
                  <small v-if="expiryRestricted">邮箱登录只能缩短有效期。需延长时请使用账户登录或联系管理员。</small>
                  <div v-else class="expiry-options">
                    <label><input v-model="mailboxForm.permanent" name="mailbox-expiry" type="radio" :value="true">永久有效</label>
                    <label><input v-model="mailboxForm.permanent" name="mailbox-expiry" type="radio" :value="false">指定到期时间</label>
                  </div>
                  <div v-if="!mailboxForm.permanent" class="expiry-date">
                    <label class="field"><span>到期时间（本地时间）</span><input v-model="mailboxForm.expiresAt" class="input" type="datetime-local" :max="expiryRestricted ? toLocalInput(activeMailbox.expires_at) : undefined" required></label>
                    <div v-if="!expiryRestricted" class="expiry-presets" role="group" aria-label="快捷设置邮箱有效期">
                      <button v-for="days in [1, 7, 30, 90]" :key="days" class="btn sm" type="button" @click="setMailboxExpiry(days)">{{ days }} 天</button>
                    </div>
                  </div>
                </fieldset>
                <div class="mailbox-profile-actions">
                  <label class="check-line"><input v-model="mailboxForm.disabled" type="checkbox"><span>停用邮箱（暂停收信和登录，重新启用后原 Telegram 绑定仍有效）</span></label>
                  <div class="btn-row"><button class="btn primary" type="submit" :disabled="saving === 'mailbox'"><Save :size="15" />{{ saving === 'mailbox' ? '正在保存…' : '保存设置' }}</button><button class="btn danger" type="button" @click="confirmDelete = true"><Trash2 :size="15" />删除邮箱</button></div>
                </div>
              </form>
              <div v-else class="alert"><strong>当前为{{ permissionLabel(activeMailbox.permission) }}访问。</strong>你可以阅读、下载附件和查看绑定状态；修改邮箱属性、别名和 Telegram 联动需要 manage 权限。</div>
            </template>
          </div>

          <div v-if="activeMailbox" class="card settings-card">
            <div class="section-heading"><div><h2>收件别名</h2><p>别名与主邮箱共享收件箱，也可作为发件地址。</p></div><AtSign :size="22" /></div>
            <form v-if="canManageMailbox" class="alias-form" @submit.prevent="addAlias">
              <input v-model.trim="aliasForm.localPart" class="input mono" maxlength="64" aria-label="别名前缀" placeholder="newsletter" required>
              <DomainSelect v-model="aliasForm.domain" :domains="domains" />
              <button class="btn primary" type="submit" :disabled="saving === 'alias'"><Plus :size="14" />添加</button>
            </form>
            <div v-if="canManageMailbox" class="code-block">{{ aliasAddress }}</div>
            <div v-if="aliases.length" class="alias-list">
              <div v-for="alias in aliases" :key="alias.id" class="alias-row"><span class="mono">{{ alias.address }}</span><span class="pill green">启用</span><button v-if="canManageMailbox" class="icon-button" type="button" aria-label="删除别名" @click="removeAlias(alias)"><Trash2 :size="13" /></button></div>
            </div>
            <EmptyState v-else title="还没有别名" text="用独立别名注册不同服务，方便分辨邮件来源。" />
          </div>

          <div v-if="canManageMembers" class="card settings-card">
            <div class="section-heading"><div><h2>协作成员</h2><p>邀请其他账户共同使用这个邮箱。成员操作会写入审计日志。</p></div><Users :size="22" /></div>
            <div v-if="memberOwner" class="member-owner"><span class="member-avatar">{{ (memberOwner.display_name || memberOwner.email).slice(0, 1).toUpperCase() }}</span><div><span>邮箱所有者</span><strong>{{ memberOwner.display_name || memberOwner.email }}</strong><small>{{ memberOwner.email }}</small></div><span class="pill green">所有者</span></div>
            <form class="member-form" @submit.prevent="addMember">
              <label class="field"><span>邀请账户邮箱</span><input v-model.trim="memberForm.email" class="input" type="email" maxlength="320" placeholder="user@example.com" required></label>
              <label class="field"><span>成员权限</span><ThemedSelect v-model="memberForm.permission" class="select"><option v-for="option in permissionOptions" :key="option.value" :value="option.value">{{ option.label }}</option></ThemedSelect></label>
              <button class="btn primary" type="submit" :disabled="saving === 'member-add'"><Plus :size="14" />{{ saving === 'member-add' ? '正在添加…' : '添加成员' }}</button>
            </form>
            <p class="permission-note">read 只能阅读和下载；write 还可整理邮件与发信；manage 可修改邮箱、别名和成员。</p>
            <div v-if="members.length" class="member-list">
              <div v-for="member in members" :key="member.user_id" class="member-row">
                <span class="member-avatar">{{ (member.display_name || member.email).slice(0, 1).toUpperCase() }}</span>
                <div class="member-copy"><strong>{{ member.display_name || member.email }}</strong><small>{{ member.email }} · 加入于 {{ formatDate(member.created_at) }}</small></div>
                <ThemedSelect class="select permission-select" :aria-label="member.email + ' 的成员权限'" :value="member.permission" :disabled="saving === `member-${member.user_id}`" @change="updateMemberPermission(member, $event.target.value)">
                  <option v-for="option in permissionOptions" :key="option.value" :value="option.value">{{ option.label }}</option>
                </ThemedSelect>
                <button class="icon-button danger-hover" type="button" aria-label="移除成员" title="移除成员" @click="memberToRemove = member"><Trash2 :size="14" /></button>
              </div>
            </div>
            <EmptyState v-else title="还没有协作成员" text="添加账户后，对方无需邮箱密码即可在工作台切换到这个邮箱。" />
          </div>
        </section>

        <section v-if="activeTab === 'telegram'" class="settings-section stack">
          <div class="card settings-card telegram-hero">
            <div class="section-heading"><div><h2>Telegram 邮件助手</h2><p>一个 Telegram 账户可绑定多个邮箱，在聊天中切换当前邮箱后收信、查验证码、创建邮箱和发信。</p></div><Bot :size="25" /></div>
            <div class="alert ai-summary-note">
              <strong>AI 摘要仅供参考。</strong> 不要用摘要验证发件人身份，也不要据此确认付款、授权等操作。请查看原邮件，并通过可信渠道独立核实。
            </div>
            <ul class="bot-command-grid" aria-label="常用 Bot 命令">
              <li><code>/bind</code><span>追加绑定邮箱</span></li><li><code>/address</code><span>查看全部绑定</span></li><li><code>/use #2</code><span>切换当前邮箱</span></li><li><code>/code</code><span>查看验证码</span></li><li><code>/inbox</code><span>最近邮件</span></li><li><code>/ai</code><span>AI 总结</span></li><li><code>/send</code><span>发送邮件</span></li><li><code>/unbind</code><span>解除指定绑定</span></li>
            </ul>
            <div class="btn-row"><button v-if="canManageMailbox" class="btn primary" type="button" :disabled="!activeMailbox || saving === 'bind'" @click="createBindCode"><Link2 :size="15" />{{ saving === 'bind' ? '正在生成…' : '生成绑定码' }}</button><a v-if="bindCode?.botUsername" class="btn" :href="`https://t.me/${bindCode.botUsername}`" target="_blank" rel="noopener noreferrer"><ExternalLink :size="15" />打开 @{{ bindCode.botUsername }}</a></div>
            <button v-if="canManageMailbox" class="btn danger" type="button" @click="confirmRevokeClients = true">撤销全部邮箱专用客户端授权</button>
            <div v-if="bindCode" class="bind-code-box"><span>10 分钟内有效</span><strong class="mono">{{ bindCode.code }}</strong><p>在 Telegram Bot 中发送 <code>/bind {{ bindCode.code }}</code></p><button class="btn sm" type="button" @click="copy(`/bind ${bindCode.code}`, '绑定命令')"><Copy :size="13" />复制命令</button></div>
          </div>
          <div class="card settings-card">
            <div class="section-heading"><div><h2>已绑定会话</h2></div><Link2 :size="21" /></div>
            <div v-if="bindings.length" class="binding-list">
              <div v-for="link in bindings" :key="link.id" class="binding-row"><span class="binding-dot"></span><div><strong>{{ link.telegram_username ? `@${link.telegram_username}` : `Chat ${link.telegram_user_id}` }}</strong><small>邮件通知{{ link.notify_enabled ? '已开启' : '已关闭' }} · {{ formatDate(link.updated_at) }}</small></div><button v-if="canManageMailbox" class="btn danger sm" type="button" @click="unlinkTelegram(link)">解除</button></div>
            </div>
            <EmptyState v-else title="尚未绑定 Telegram" text="先生成绑定码，再发送给邮局机器人。之后可继续绑定其他邮箱，并用 /address 与 /use 管理当前邮箱。" />
          </div>
        </section>

        <section v-if="activeTab === 'developer'" class="settings-section stack">
          <div v-if="!isUserAccount" class="card settings-card"><EmptyState title="需要使用账户登录" text="邮箱专用会话不能创建 API Key。请先从账户登录。" /></div>
          <template v-else>
            <div class="card settings-card api-card">
              <div class="section-heading"><div><h2>创建 API 密钥</h2><p>用于脚本、CLI 或自有系统接入。只授予接入所需的权限。</p></div><KeyRound :size="22" /></div>
              <form class="api-key-form" @submit.prevent="createKey">
                <div class="api-key-fields">
                  <label class="field"><span>密钥名称</span><input v-model.trim="keyForm.name" class="input" maxlength="80" placeholder="例如：监控脚本" required></label>
                  <label class="field"><span>限定邮箱</span>
                    <WrappingSelect>
                      <ThemedSelect aria-label="限定邮箱" v-model="keyForm.mailboxId" class="select">
                        <option value="">不限定邮箱</option>
                        <option v-if="invalidKeyTarget" :value="keyForm.mailboxId" disabled>邮箱不可用，请重新选择</option>
                        <option v-for="box in keyMailboxes" :key="box.id" :value="box.id">{{ box.address }}</option>
                      </ThemedSelect>
                    </WrappingSelect>
                    <small>只能绑定本人可用的邮箱。不限定时，密钥也可按权限访问共享邮箱。</small>
                  </label>
                  <label class="field"><span>有效期（天）</span><input v-model.number="keyForm.expiresInDays" class="input" type="number" min="1" max="3650" required></label>
                </div>
                <fieldset class="api-scopes">
                  <legend>权限范围</legend>
                  <div class="api-scope-grid">
                    <label v-for="scope in keyScopes" :key="scope.id" class="api-scope" :class="{ active: keyForm.scopes.includes(scope.id) }">
                      <input type="checkbox" :checked="keyForm.scopes.includes(scope.id)" @change="toggleScope(scope.id)">
                      <span><strong>{{ scope.label }} <code>{{ scope.id }}</code></strong><small>{{ scope.description }}</small></span>
                    </label>
                  </div>
                </fieldset>
                <div class="api-form-footer">
                  <p><ShieldCheck :size="16" />完整密钥仅在创建时显示一次，请妥善保存。</p>
                  <button class="btn primary" type="submit" :disabled="!!saving || !keyForm.scopes.length || invalidKeyTarget"><Plus :size="15" />{{ saving === 'key' ? '正在创建…' : '创建密钥' }}</button>
                </div>
              </form>
            </div>
            <div class="card settings-card api-card">
              <div class="section-heading"><div><h2>已有密钥</h2><p>查看密钥的使用记录与有效期。</p></div><KeyRound :size="21" /></div>
              <ul v-if="apiKeys.length" class="api-key-list">
                <li v-for="key in apiKeys" :key="key.id" class="api-key-item">
                  <div class="api-key-summary"><strong>{{ key.name }}</strong><code>{{ key.prefix }}…</code></div>
                  <dl class="api-key-meta">
                    <div><dt>权限</dt><dd class="api-key-pills"><span v-for="scope in key.scopes" :key="scope" class="pill">{{ scope }}</span></dd></div>
                    <div><dt>邮箱</dt><dd>{{ key.mailbox_address || (key.mailbox_bound ? '原邮箱不可用' : '不限定') }}</dd></div>
                    <div><dt>最后使用</dt><dd>{{ formatDate(key.last_used_at) || '从未' }}</dd></div>
                    <div><dt>到期</dt><dd>{{ formatDate(key.expires_at, { time: false }) || '无期限' }}</dd></div>
                  </dl>
                  <div class="api-key-actions"><span class="pill" :class="{ green: keyStatus(key) === '有效' }">{{ keyStatus(key) }}</span><button v-if="!key.revoked_at" class="btn danger sm" type="button" :aria-label="`撤销密钥 ${key.name}`" @click="keyToRevoke = key">撤销</button></div>
                </li>
              </ul>
              <EmptyState v-else title="还没有 API Key" text="创建后可用于自动化收发信与邮箱管理。" />
            </div>
          </template>
        </section>
    </div>
  </ConsoleFrame>

    <ConfirmDialog v-if="confirmDelete" title="删除这个邮箱？" message="邮箱将移出工作台，专用会话、邮箱 API Key、Telegram 绑定和绑定码将被撤销。已有邮件仍保留并占用入站存储。" confirm-text="删除邮箱" danger :busy="saving === 'delete'" @close="confirmDelete = false" @confirm="removeMailbox" />
    <ConfirmDialog v-if="memberToRemove" title="移除协作成员？" :message="`${memberToRemove.display_name || memberToRemove.email} 将立即失去这个邮箱的访问权限。`" confirm-text="移除成员" danger :busy="saving === 'member-remove'" @close="memberToRemove = null" @confirm="removeMember" />
    <ConfirmDialog v-if="confirmRevokeClients" title="撤销全部邮箱专用客户端授权？" message="将撤销该邮箱的专用登录会话、专用 API Key、Telegram 绑定及未使用的绑定码。不影响账户登录、成员关系和全局管理员通知。" confirm-text="撤销授权" danger :busy="saving === 'revoke-clients'" @close="confirmRevokeClients = false" @confirm="revokeClients" />
    <ConfirmDialog v-if="keyToRevoke" title="撤销这把 API 密钥？" :message="`「${keyToRevoke.name}」将立即失效，撤销后无法恢复。`" confirm-text="撤销密钥" danger :busy="saving === 'revoke-key'" @close="keyToRevoke = null" @confirm="revokeKey(keyToRevoke)" />
    <div v-if="newKey" class="modal-backdrop" @mousedown.self.prevent>
      <section v-dialog-focus class="card key-reveal" role="dialog" aria-modal="true" aria-label="API Key 已创建">
        <div class="section-heading"><div><h2>API Key 已创建</h2></div><KeyRound :size="23" /></div>
        <div class="alert danger"><strong>只显示这一次。</strong>关闭窗口后无法再次查看完整密钥。</div>
        <button class="code-block key-code" type="button" @click="copy(newKey.key, 'API Key')">{{ newKey.key }}</button>
        <div class="btn-row"><button class="btn primary" type="button" @click="copy(newKey.key, 'API Key')"><Copy :size="15" />复制密钥</button><button class="btn" type="button" @click="newKey = null"><X :size="15" />我已保存</button></div>
      </section>
    </div>
</template>

<style scoped>
.settings-nav-note { margin-top: 8px; padding: 12px 10px 5px; display: flex; gap: 7px; border-top: 1px solid var(--line-soft); color: var(--muted); font-size: var(--font-caption); line-height: 1.55; }
.settings-nav-note svg { flex: 0 0 auto; }
.settings-main, .settings-section { min-width: 0; }
.settings-card { padding: var(--panel-padding); }
.section-heading > svg { flex: none; }
.member-form .btn, .alias-form .btn { min-height: var(--control-height); }
.api-key-item, .api-key-form, .telegram-hero, .member-row, .mailbox-profile-form { min-width: 0; }
.settings-card .input, .settings-card .select { max-width: 100%; }
.settings-card .alert { overflow-wrap: anywhere; }
.profile-grid + .alert, .settings-card > .alert + .btn-row { margin-top: var(--space-4); }
.settings-card > .section-heading + .alert { margin-bottom: var(--space-4); }
.settings-card .api-form-footer { flex-wrap: wrap; }
.settings-card .api-form-footer p { min-width: 0; }
.settings-card .api-form-footer svg { flex: none; }
.section-heading { margin-bottom: var(--panel-padding); padding-bottom: 14px; border-bottom: 1px solid var(--line-soft); display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; }
.section-heading h2 { margin: 0; font-size: 20px; line-height: 1.5; font-weight: 700; letter-spacing: -.025em; }
.section-heading p { margin: 5px 0 0; color: var(--muted); font-size: var(--font-control); line-height: 1.6; }
.section-heading > svg { margin-top: 4px; color: var(--primary); }
.profile-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); border: 1px solid var(--line); border-radius: 10px; overflow: hidden; }
.profile-grid > div { padding: 15px; display: grid; gap: 4px; border-right: 1px solid var(--line); border-bottom: 1px solid var(--line); background: var(--surface-2); }
.profile-grid > div:nth-child(2n) { border-right: 0; }
.profile-grid > div:nth-last-child(-n+2) { border-bottom: 0; }
.profile-grid span { color: var(--muted); font-size: var(--font-caption); letter-spacing: .07em; text-transform: uppercase; }
.profile-grid strong { font-size: var(--font-label); overflow-wrap: anywhere; }
.security-list { display: grid; }
.security-list > div { padding: 13px 0; display: flex; gap: 10px; border-bottom: 1px solid var(--line-soft); }
.security-list > div:last-child { border-bottom: 0; }
.security-list svg { flex: 0 0 auto; color: var(--primary); }
.security-list span { display: grid; gap: 3px; }
.security-list strong { font-size: var(--font-control); }
.security-list small { color: var(--muted); font-size: var(--font-caption); }
.mailbox-select { min-width: 0; margin-bottom: 12px; }
.mailbox-identity { margin-bottom: 20px; padding: 15px; display: flex; align-items: center; gap: 13px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface-2); }
.mailbox-monogram { width: 44px; height: 44px; display: grid; place-items: center; flex: 0 0 auto; border-radius: 50%; color: var(--on-primary); background: var(--primary); font-size: 21px; }
.mailbox-identity > div { min-width: 0; display: grid; gap: 4px; }
.mailbox-identity strong { overflow-wrap: anywhere; }
.mailbox-identity small { color: var(--muted); font-size: var(--font-caption); }
.mailbox-profile-form, .mailbox-profile-fields { display: grid; gap: 16px; }
.mailbox-profile-fields { grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; }
.mailbox-profile-form .field { min-width: 0; }
.mailbox-profile-form .field > span, .mailbox-select > span:not(.wrapping-select), .expiry-control legend { font-size: var(--font-label); font-weight: 650; }
.check-line { display: flex; align-items: center; gap: 8px; color: var(--ink-soft); font-size: var(--font-label); }
.check-line input, .expiry-options input { flex: 0 0 auto; margin: 0; accent-color: var(--primary); }
.expiry-control { min-width: 0; margin: 0; padding: 8px 14px 12px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); }
.expiry-control legend { padding: 0 5px; }
.expiry-options, .expiry-presets { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; }
.expiry-options label { display: inline-flex; align-items: center; gap: 7px; min-height: 32px; font-size: var(--font-label); cursor: pointer; }
.expiry-options label:has(input:checked) { color: var(--primary); font-weight: 650; }
.expiry-date { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 9px 14px; margin-top: 9px; }
.expiry-date .field { flex: 1 1 210px; max-width: 320px; }
.expiry-date .input { min-width: 0; }
.expiry-date .field > span { font-size: var(--font-control); }
.expiry-presets { gap: 6px; }
.expiry-presets .btn { min-height: 36px; }
.mailbox-profile-actions { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
.alias-form { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; gap: 8px; align-items: center; }
.alias-form + .code-block { margin-top: 10px; }
.alias-list { margin-top: 14px; border: 1px solid var(--line); border-radius: 9px; overflow: hidden; }
.alias-row { min-height: 43px; padding: 7px 10px; display: flex; align-items: center; gap: 9px; border-bottom: 1px solid var(--line-soft); }
.alias-row:last-child { border-bottom: 0; }
.alias-row > span:first-child { min-width: 0; flex: 1; overflow-wrap: anywhere; }
.member-owner { margin-bottom: 14px; padding: 12px; display: flex; align-items: center; gap: 10px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface-2); }
.member-owner > div, .member-copy { min-width: 0; display: grid; gap: 2px; flex: 1; }
.member-owner > div > span { color: var(--muted); font-size: var(--font-caption); letter-spacing: .06em; text-transform: uppercase; }
.member-owner strong, .member-owner small, .member-copy strong, .member-copy small { overflow-wrap: anywhere; }
.member-owner small, .member-copy small { color: var(--muted); font-size: var(--font-caption); }
.member-avatar { width: 34px; height: 34px; flex: 0 0 auto; display: grid; place-items: center; border-radius: 50%; color: var(--primary); background: var(--primary-soft); font-size: 16px; }
.member-form { display: grid; grid-template-columns: minmax(210px, 1fr) minmax(150px, .55fr) auto; gap: 9px; align-items: end; }
.permission-note { margin: 9px 0 15px; color: var(--muted); font-size: var(--font-caption); line-height: 1.6; }
.member-list { border: 1px solid var(--line); border-radius: 9px; overflow: hidden; }
.member-row { min-height: 58px; padding: 9px 11px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid var(--line-soft); }
.member-row:last-child { border-bottom: 0; }
.member-copy strong { font-size: var(--font-control); }
.permission-select { width: 158px; flex: 0 0 auto; }
.telegram-hero { display: grid; gap: 14px; }
.telegram-hero .section-heading { margin-bottom: 0; }
.telegram-hero .section-heading > svg { flex: 0 0 auto; }
.telegram-hero .section-heading p { font-size: var(--font-label); }
.telegram-hero > .section-heading + .ai-summary-note { margin-bottom: 0; font-size: var(--font-control); }
.bot-command-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin: 0; padding: 0; list-style: none; }
.bot-command-grid li { display: grid; gap: 2px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-2); color: var(--ink-soft); font-size: var(--font-control); }
.bot-command-grid code { color: var(--primary); font-weight: 700; overflow-wrap: anywhere; }
.bind-code-box { padding: 22px; display: grid; justify-items: center; gap: 8px; border: 1px dashed var(--primary); border-radius: 12px; background: var(--primary-soft); text-align: center; }
.bind-code-box strong { font-family: "Cascadia Code", Consolas, monospace; font-size: clamp(28px, 5vw, 46px); letter-spacing: .12em; }
.bind-code-box small { color: var(--muted); font-size: var(--font-caption); }
.binding-list { display: grid; gap: 7px; }
.binding-list > div { padding: 10px 12px; display: flex; align-items: center; gap: 10px; border: 1px solid var(--line); border-radius: 8px; }
.binding-dot { flex: 0 0 8px; height: 8px; border-radius: 50%; background: var(--primary); }
.binding-row > div { min-width: 0; flex: 1; display: grid; gap: 2px; overflow-wrap: anywhere; }
.binding-row small { color: var(--muted); }
.binding-row .btn { flex: 0 0 auto; }
.api-card .section-heading p { font-size: var(--font-label); }
.api-card .section-heading > svg { flex: 0 0 auto; }
.api-key-form { display: grid; gap: 20px; }
.api-key-fields, .api-scope-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.api-key-fields { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(100px, .42fr); }
.api-key-fields .field { min-width: 0; }
.api-scopes { min-width: 0; margin: 0; padding: 0; border: 0; }
.api-scopes legend { margin-bottom: 8px; padding: 0; font-weight: 650; }
.api-scope { display: flex; align-items: flex-start; gap: 9px; padding: 12px; border: 1px solid var(--line); border-radius: 9px; background: var(--surface-2); cursor: pointer; }
.api-scope input { flex: 0 0 auto; margin: 4px 0 0; accent-color: var(--primary); }
.api-scope strong, .api-scope small { display: block; }
.api-scope code { margin-left: 3px; color: var(--muted); font-size: var(--font-control); }
.api-scope small { margin-top: 3px; color: var(--ink-soft); font-size: var(--font-control); }
.api-scope.active { border-color: var(--primary); background: var(--primary-soft); }
.api-form-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
.api-form-footer p { display: flex; align-items: center; gap: 7px; margin: 0; color: var(--muted); font-size: var(--font-label); }
.api-form-footer svg { flex: 0 0 auto; }
.api-key-list { display: grid; gap: 10px; margin: 0; padding: 0; list-style: none; }
.api-key-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: 11px 14px; padding: 13px 15px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface-2); }
.api-key-summary, .api-key-meta > div { min-width: 0; overflow-wrap: anywhere; }
.api-key-summary code { display: block; color: var(--muted); font-size: var(--font-control); }
.api-key-meta { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) repeat(2, minmax(0, 1fr)); gap: 10px; margin: 0; padding-top: 10px; border-top: 1px solid var(--line-soft); }
.api-key-meta dt { color: var(--muted); font-size: var(--font-control); }
.api-key-meta dd { margin: 2px 0 0; font-size: var(--font-label); }
.api-key-pills, .api-key-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.api-key-actions { grid-area: 1 / 2; }
.key-reveal { width: min(680px, 100%); max-height: calc(100dvh - 32px); padding: var(--panel-padding); overflow: auto; }
.key-code { width: 100%; padding: 16px; border: 1px solid var(--primary); color: var(--primary); font-size: var(--font-label); text-align: left; cursor: copy; }
.empty-mini { padding: 20px; border: 1px dashed var(--line); color: var(--muted); text-align: center; }
@container workspace (max-width: 850px) {
  .bot-command-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@container workspace (max-width: 610px) {
  .profile-grid { grid-template-columns: 1fr; }
  .profile-grid > div { border-right: 0; }
  .profile-grid > div:nth-last-child(2) { border-bottom: 1px solid var(--line); }
  .alias-form { grid-template-columns: minmax(0, 1fr); }
  .member-form { grid-template-columns: 1fr; }
  .member-row { align-items: flex-start; flex-wrap: wrap; }
  .member-copy { flex-basis: calc(100% - 46px); }
  .permission-select { width: calc(100% - 42px); margin-left: 44px; }
  .mailbox-profile-fields { grid-template-columns: 1fr; }
  .api-key-fields, .api-scope-grid { grid-template-columns: 1fr; }
  .api-key-meta { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .api-form-footer .btn { width: 100%; }
}
</style>
