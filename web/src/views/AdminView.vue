<script setup>
import PluginCard from '../components/PluginCard.vue';
import { loadPlugins, plugins } from '../lib/plugins.js';
import ThemedSelect from '../components/ThemedSelect.vue';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Activity, ArrowLeftRight, AtSign, Bot, CheckCircle2, ChevronLeft, ChevronRight,
  CircleAlert, Cloud, Copy, DatabaseBackup, Download, ExternalLink, Eye, Globe2, Inbox,
  KeyRound, LoaderCircle, LockKeyhole, Mail, MailOpen, Pause, Play, Plus, Power, Puzzle, RefreshCw, RotateCcw, Save,
  ScrollText, Send, ShieldAlert, ShieldCheck, SlidersHorizontal, Sparkles, Trash2, Upload, UserRound,
  Users, X
} from 'lucide-vue-next';
import ConsoleFrame from '../components/ConsoleFrame.vue';
import WrappingSelect from '../components/WrappingSelect.vue';
import BaseModal from '../components/BaseModal.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import EmptyState from '../components/EmptyState.vue';
import MailHtmlBody from '../components/MailHtmlBody.vue';
import { api, downloadBlob, saveDownload } from '../lib/api.js';
import { appState } from '../lib/store.js';
import { mailboxEdits, toLocalInput } from '../lib/mailbox-edit.js';
import { bytes, formatDate, formatRecipients } from '../lib/format.js';
import { toast, toastError } from '../lib/toast.js';

defineProps({ theme: String });
defineEmits(['theme', 'logout']);

const route = useRoute();
const router = useRouter();
const tabs = [
  { id: 'overview', label: '总览', icon: Activity },
  { id: 'users', label: '用户', icon: Users },
  { id: 'domains', label: '域名与 DNS', icon: Globe2 },
  { id: 'mailboxes', label: '邮箱', icon: Mail },
  { id: 'messages', label: '邮件管控', icon: Inbox },
  { id: 'spam', label: '垃圾邮件识别', icon: ShieldAlert },
  { id: 'queue', label: '发件队列', icon: Send },
  { id: 'audit', label: '审计日志', icon: ScrollText },
  { id: 'settings', label: '系统设置', icon: SlidersHorizontal },
  { id: 'plugins', label: '插件管理', icon: Puzzle },
  { id: 'telegram', label: 'Telegram', icon: Bot },
  { id: 'backup', label: '备份与恢复', icon: DatabaseBackup },
  { id: 'migration', label: 'Cloudflare 迁移', icon: ArrowLeftRight }
];
const activeTab = computed(() => tabs.some((tab) => tab.id === route.params.tab) ? route.params.tab : 'overview');
const pageTitle = computed(() => tabs.find((tab) => tab.id === activeTab.value)?.label || '管理后台');
const loading = ref(false);
const readControllers = new Map();
let disposed = false;
let currentRequest = 0;
function beginRead(key) {
  readControllers.get(key)?.abort();
  const controller = new AbortController();
  readControllers.set(key, controller);
  return { signal: controller.signal,
    isCurrent: () => !disposed && readControllers.get(key) === controller && !controller.signal.aborted };
}
function cancelReads() {
  for (const controller of readControllers.values()) controller.abort();
  readControllers.clear();
}
function cancelRead(key) { readControllers.get(key)?.abort(); readControllers.delete(key); }
async function readLatest(key, fetcher, apply) {
  const request = beginRead(key);
  try {
    const data = await fetcher(request.signal);
    if (request.isCurrent()) apply(data);
  } catch (error) { if (request.isCurrent() && error.name !== 'AbortError') throw error; }
}
const busy = ref('');
const overview = ref(null);
const pluginsReady = ref(false);
const users = ref([]); const usersTotal = ref(0); const userPage = ref(1); const userSearch = ref('');
const domains = ref([]); const expandedDomain = ref('');
const domainMailboxes = reactive({}); const catchAllDrafts = reactive({}); const domainMailboxLoading = ref('');
const mailboxRows = ref([]); const mailboxTotal = ref(0); const mailboxPage = ref(1); const mailboxSearch = ref('');
const deletedMailboxRows = ref([]); const deletedMailboxTotal = ref(0); const deletedMailboxPage = ref(1);
const queueRows = ref([]); const queueTotal = ref(0); const queuePage = ref(1); const queueStatus = ref('');
const queuePaused = ref(null);
const queuePauseTarget = ref(null);
const queueSaving = ref(false);
const queueStateLabel = computed(() => {
  if (queueSaving.value) return '正在更新…';
  if (queuePaused.value === null) return loading.value ? '正在读取…' : '状态未知，请刷新数据';
  return queuePaused.value ? '已暂停' : '运行中';
});
const auditRows = ref([]); const auditTotal = ref(0); const auditPage = ref(1); const auditSearch = ref('');
const spamPolicy = reactive({ enabled: true, threshold: 6 });
const scanner = ref(null);
const spamPolicyBusy = ref(false);
const markingMessageId = ref('');
const allMailRows = ref([]); const allMailTotal = ref(0); const allMailPage = ref(1);
const allMailFilters = reactive({ recipient: '', sender: '', keyword: '', from: '', to: '', folder: 'all' });
const selectedAllMailIds = ref([]);
const selectedAllMessage = ref(null);
const selectedAllMessageMailboxId = ref('');
const selectedAllMessageMailboxAddress = ref('');
const allMailBusy = ref('');
const allMailSearching = ref(false);
const allMailAutoRefresh = ref(true);
const allMailUpdatedAt = ref(null);
const allMailFilterKeys = Object.keys(allMailFilters);
let appliedAllMailFilters = { ...allMailFilters };
let allMailRequest = 0;
let allMailPolling = false;
let allMailTimer;
const backups = ref({ jobs: [], local: [], remote: [], lastAt: null, enabled: false, schedule: '03:00', location: 'local' });
const selectedBackups = reactive({ local: [], remote: [] });
const createKind = ref('');
const createdMailbox = ref(null);
const createDomains = ref([]);
const createDraft = reactive({ displayName: '', prefix: '', domain: '', label: '', ownerEmail: '', password: '', permanent: false, ttlHours: 24 });
const createBusy = computed(() => busy.value === 'create-admin-record');
const migrationJobs = ref([]);
const migrationFile = ref(null);
const migrationReport = ref(null);
const migrationBusy = ref('');
const migrationReady = computed(() => Object.values(migrationReport.value?.ready || {}).some((count) => count > 0));
const recommendation = ref('');
const selectedUser = ref(null);
const activeAdminCount = ref(null);
const privateSite = reactive({ enabled: false, password: '', configured: false });
const aiSettings = reactive({
  enabled: false, baseUrl: '', model: '', apiKey: '', apiKeyConfigured: false,
  systemPrompt: ''
});
const aiPreset = ref('custom');
const aiModels = ref([]);
const aiModelsLoading = ref(false);
const aiProviderPresets = [
  { id: 'openai', label: 'OpenAI 官方', baseUrl: 'https://api.openai.com/v1' },
  { id: 'pipio-cn', label: 'Pipio 中国', baseUrl: 'https://pipio.io/v1' },
  { id: 'pipio-global', label: 'Pipio 海外', baseUrl: 'https://pipio.dev/v1' },
  { id: 'custom', label: '自定义 OpenAI 兼容服务', baseUrl: '' }
];
const selectedMailbox = ref(null);
const mailboxDetail = ref(null);
const adminBindCode = ref(null);
const adminBindBusy = ref(false);
let adminBindRequest = 0;
let adminBindTimer;
const canGenerateAdminBindCode = computed(() => {
  const mailbox = mailboxDetail.value;
  return mailbox && !mailbox.disabled && mailbox.domain_status === 'active'
    && (!mailbox.expires_at || new Date(mailbox.expires_at).getTime() > Date.now());
});
const mailboxMessages = ref([]);
const mailboxSent = ref([]);
const mailboxFolder = ref('inbox');
const selectedAdminMessage = ref(null);
const selectedAdminMessageKind = ref('mail');
const adminMailboxBusy = ref('');
const auditPruneDays = ref(90);
const mailboxDraft = reactive({
  label: '', disabled: false, canSend: true, canReceive: true, permanent: false, expiresAt: '', password: ''
});
const restoreTarget = ref(null);
const restorePassword = ref('');
const confirmAction = ref(null);
const userDraft = reactive({ role: 'user', status: 'active', displayName: '', password: '' });
const domainForm = reactive({ name: '', status: 'pending' });
const system = reactive(systemValues({}));
const systemBaseline = ref(null);
const telegram = reactive({
  enabled: false, chatId: '', privilegedUserIds: '', defaultMailboxMode: 'temporary', defaultTtlHours: 24,
  autoSummarizeLongMail: false, forwardRemoteImages: false, token: '', botUsername: '', tokenConfigured: false
});
const telegramCheck = ref(null);
const telegramPollingMessage = computed(() => ({
  receiving: '命令轮询已连通。请到 Bot 私聊发送 /start 验证回复。',
  webhook_active: '该 Bot 已配置 Webhook，Temp Mail 无法用长轮询接收命令。如果 Bot 已从旧服务迁移，可解除 Webhook；仍在使用旧服务时请勿解除。',
  polling_conflict: '另一个进程正在用同一 Token 接收命令。请停止旧 VPS、其他容器或测试程序上的 Bot 实例，再重新检测。',
  disabled: 'Telegram 尚未启用。启用并保存后，Temp Mail 才会接收命令。',
  unsaved: '正在检测尚未保存的 Token。保存并启用后，才能检查本实例的命令接收状态。',
  token_invalid: '当前轮询报告 Token 无效。请检查设置后重新检测。',
  unavailable: '当前未能接收命令。请检查容器到 api.telegram.org 的网络及应用日志。',
  waiting: '正在等待 Temp Mail 轮询 Telegram。请稍等约 20 秒后重新检测。'
})[telegramCheck.value?.polling]);
const backupForm = reactive({
  enabled: false, encryptionEnabled: false, location: 'local', schedule: '03:00', retentionDays: 14, localRetentionDays: 0,
  webdavUrl: '', webdavUsername: '', webdavPassword: '', webdavAllowHttp: false,
  backupPassword: '', webdavPasswordConfigured: false, backupPasswordConfigured: false
});
const userPages = computed(() => Math.max(1, Math.ceil(usersTotal.value / 30)));
const mailboxPages = computed(() => Math.max(1, Math.ceil(mailboxTotal.value / 30)));
const deletedMailboxPages = computed(() => Math.max(1, Math.ceil(deletedMailboxTotal.value / 20)));
const queuePages = computed(() => Math.max(1, Math.ceil(queueTotal.value / 30)));
const allMailPages = computed(() => Math.max(1, Math.ceil(allMailTotal.value / 30)));
const selectedAllMailRows = computed(() => allMailRows.value.filter((item) => selectedAllMailIds.value.includes(item.id)));
const selectedAllMailTrashCount = computed(() => selectedAllMailRows.value.filter((item) => item.folder === 'trash').length);
const selectedAllMailActiveCount = computed(() => selectedAllMailRows.value.filter((item) => item.folder !== 'trash').length);
const allMailPageSelected = computed(() => allMailRows.value.length > 0 && allMailRows.value.every((item) => selectedAllMailIds.value.includes(item.id)));
const auditPages = computed(() => Math.max(1, Math.ceil(auditTotal.value / 50)));
const statCards = computed(() => {
  const stats = overview.value?.stats || {};
  return [
    { label: '活跃用户', value: stats.active_users ?? 0, note: `共 ${stats.users ?? 0} 个账户`, icon: UserRound },
    { label: '有效邮箱', value: stats.mailboxes ?? 0, note: `${stats.messages ?? 0} 封入站邮件`, icon: Mail },
    { label: '发件队列', value: stats.queued_outbound ?? 0, note: `累计 ${stats.sent_messages ?? 0} 封发件`, icon: Send },
    { label: '域名', value: stats.active_domains ?? 0, note: `${stats.unread_messages ?? 0} 封未读`, icon: Globe2 },
    { label: '附件占用', value: bytes(stats.attachment_bytes), note: '数据库内附件', icon: DatabaseBackup },
    { label: '备份失败', value: stats.failed_backups ?? 0, note: '最近任务异常数', icon: CircleAlert, alert: Number(stats.failed_backups || 0) > 0 }
  ];
});

function statusLabel(value) {
  return ({ active: '启用', disabled: '停用', pending: '待配置', queued: '排队中', sending: '投递中', sent: '已发送', failed: '失败', uncertain: '待核对', retry: '等待重试', completed: '完成', running: '运行中', analyzed: '已分析', admin: '管理员', user: '用户', local: '本地', webdav: 'WebDAV' })[value] || value || '—';
}
function migrationSourceLabel(value) {
  return ({ sqlite: 'SQLite 数据库', sql: 'SQL 导出', 'cloudflare-d1-sql': 'Cloudflare 网页导出（D1 SQL）', json: 'JSON 导出' })[value] || value || '—';
}
function statusClass(value) {
  if (['active', 'sent', 'completed', 'admin'].includes(value)) return 'green';
  if (['failed', 'disabled', 'uncertain'].includes(value)) return 'red';
  if (['queued', 'sending', 'retry', 'pending', 'running', 'analyzed'].includes(value)) return 'amber';
  return '';
}
async function copy(value, label = '内容') {
  try { await navigator.clipboard.writeText(String(value)); toast(`${label}已复制`); }
  catch { toast('无法自动复制，请手动选择文本', 'error'); }
}
function systemValues(values) {
  return {
    app_name: values.app_name || appState.meta.appName,
    registration_enabled: values.registration_enabled === true,
    anonymous_mailbox_enabled: values.anonymous_mailbox_enabled === true,
    anonymous_permanent_mailbox_enabled: values.anonymous_permanent_mailbox_enabled === true,
    anonymous_mailbox_can_send: values.anonymous_mailbox_can_send === true,
    temp_mailbox_ttl_hours: Number(values.temp_mailbox_ttl_hours || 24),
    max_mailbox_per_user: Number(values.max_mailbox_per_user || 10),
    max_message_size_mb: Number(values.max_message_size_mb || 15),
    outbound_enabled: Boolean(values.outbound_enabled ?? true),
    outbound_daily_limit: Number(values.outbound_daily_limit || 100),
    outbound_site_daily_limit: Number(values.outbound_site_daily_limit ?? 0),
    default_mailbox_can_send: values.default_mailbox_can_send !== false,
    default_mailbox_can_receive: values.default_mailbox_can_receive !== false,
    mail_auto_load_remote_images: values.mail_auto_load_remote_images === true
  };
}
function hydrateSettings(data) {
  const values = data?.settings || {};
  systemBaseline.value = systemValues(values);
  Object.assign(system, systemBaseline.value);
  Object.assign(telegram, {
    enabled: Boolean(values.telegram_enabled),
    autoSummarizeLongMail: values.telegram_auto_summarize_long_mail === true,
    forwardRemoteImages: values.telegram_forward_remote_images === true,
    chatId: values.telegram_global_chat_id || '',
    privilegedUserIds: Array.isArray(values.telegram_privileged_user_ids)
      ? values.telegram_privileged_user_ids.join('\n')
      : '',
    defaultMailboxMode: values.telegram_default_mailbox_mode === 'permanent' ? 'permanent' : 'temporary',
    defaultTtlHours: Number(values.telegram_default_ttl_hours || values.temp_mailbox_ttl_hours || 24),
    token: '',
    botUsername: data?.secrets?.telegramBotUsername || '',
    tokenConfigured: Boolean(data?.secrets?.telegramTokenConfigured)
  });
  Object.assign(privateSite, {
    enabled: Boolean(values.private_site_enabled),
    password: '',
    configured: Boolean(data?.secrets?.privateSitePasswordConfigured)
  });
  Object.assign(aiSettings, {
    enabled: Boolean(values.ai_enabled),
    baseUrl: values.ai_base_url || '',
    model: values.ai_model || '',
    apiKey: '',
    apiKeyConfigured: Boolean(data?.secrets?.aiApiKeyConfigured),
    systemPrompt: values.ai_system_prompt || ''
  });
  const normalizedBaseUrl = String(values.ai_base_url || '').replace(/\/+$/, '');
  aiPreset.value = aiProviderPresets.find((preset) => preset.baseUrl === normalizedBaseUrl)?.id || 'custom';
  aiModels.value = [];
  Object.assign(backupForm, {
    enabled: Boolean(values.backup_enabled),
    encryptionEnabled: Boolean(values.backup_encryption_enabled),
    location: values.backup_location || 'local',
    schedule: values.backup_schedule || '03:00',
    retentionDays: Number(values.backup_retention_days || 14),
    localRetentionDays: values.backup_local_retention_days ?? 0,
    webdavUrl: data?.secrets?.webdavUrl || '',
    webdavUsername: data?.secrets?.webdavUsername || '',
    webdavPassword: '', webdavAllowHttp: values.webdav_allow_http === true,
    backupPassword: '',
    webdavPasswordConfigured: Boolean(data?.secrets?.webdavPasswordConfigured),
    backupPasswordConfigured: Boolean(data?.secrets?.backupPasswordConfigured)
  });
}
async function loadOverview() { return readLatest('overview', signal => api('/api/admin/overview', { signal }), data => { overview.value = data; }); }
async function loadUsers() {
  const url = `/api/admin/users?search=${encodeURIComponent(userSearch.value)}&page=${userPage.value}&limit=30`;
  return readLatest('users', signal => api(url, { signal }), data => {
    activeAdminCount.value = data.activeAdmins ?? null;
    users.value = data.items || []; usersTotal.value = data.total || 0;
  });
}
async function loadDomains() {
  return readLatest('domains', signal => api('/api/admin/domains', { signal }), data => {
    domains.value = data;
    for (const domain of domains.value) catchAllDrafts[domain.id] = domain.catchAllMailboxId || '';
  });
}
async function toggleDomain(domain) {
  if (expandedDomain.value === domain.id) {
    expandedDomain.value = '';
    return;
  }
  expandedDomain.value = domain.id;
  // Always refresh the target list so newly created or expired mailboxes are current.

  domainMailboxLoading.value = domain.id;
  try {
    domainMailboxes[domain.id] = await api(`/api/admin/domains/${domain.id}/mailboxes`);
  } catch (error) { toastError(error); }
  finally { domainMailboxLoading.value = ''; }
}
async function saveCatchAll(domain) {
  busy.value = `catchall-${domain.id}`;
  try {
    await api(`/api/admin/domains/${domain.id}`, {
      method: 'PATCH', body: { catchAllMailboxId: catchAllDrafts[domain.id] || null }
    });
    toast(catchAllDrafts[domain.id] ? 'Catch-all 收件目标已保存' : 'Catch-all 已关闭');
    await loadDomains();
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function loadMailboxes() {
  const query = `search=${encodeURIComponent(mailboxSearch.value)}`;
  const urls = [`/api/admin/mailboxes?${query}&page=${mailboxPage.value}&limit=30`,
    `/api/admin/mailboxes/deleted?${query}&page=${deletedMailboxPage.value}&limit=20`];
  return readLatest('mailboxes', signal => Promise.all(urls.map(url => api(url, { signal }))), ([active, deleted]) => {
    mailboxRows.value = active.items || []; mailboxTotal.value = active.total || 0;
    deletedMailboxRows.value = deleted.items || []; deletedMailboxTotal.value = deleted.total || 0;
  });
}
async function loadQueue() {
  if (disposed || activeTab.value !== 'queue' || queueSaving.value) return;
  const suffix = queueStatus.value ? `&status=${encodeURIComponent(queueStatus.value)}` : '';
  const url = `/api/admin/queue?page=${queuePage.value}&limit=30${suffix}`;
  return readLatest('queue', signal => api(url, { signal }), data => {
    queueRows.value = data.items || []; queueTotal.value = data.total || 0;
    queuePaused.value = typeof data.paused === 'boolean' ? data.paused : null;
  }).catch(error => {
    queuePaused.value = null;
    throw error;
  });
}
async function loadAudit() {
  const url = `/api/admin/audit?action=${encodeURIComponent(auditSearch.value)}&page=${auditPage.value}&limit=50`;
  return readLatest('audit', signal => api(url, { signal }), data => {
    auditRows.value = data.items || []; auditTotal.value = data.total || 0;
  });
}
function reportRead(loader) { return loader().catch(toastError); }
function searchUsers() { if (userPage.value === 1) return reportRead(loadUsers); userPage.value = 1; }
function searchMailboxes() {
  if (mailboxPage.value === 1 && deletedMailboxPage.value === 1) return reportRead(loadMailboxes);
  mailboxPage.value = 1; deletedMailboxPage.value = 1;
}
function searchQueue() { if (queuePage.value === 1) return reportRead(loadQueue); queuePage.value = 1; }
function searchAudit() { if (auditPage.value === 1) return reportRead(loadAudit); auditPage.value = 1; }
async function loadAllMail({ background = false } = {}) {
  if (background && (document.hidden || allMailPage.value !== 1 || loading.value || allMailSearching.value || allMailBusy.value
      || allMailPolling || selectedAllMailIds.value.length || selectedAllMessage.value || confirmAction.value)) return;
  const request = ++allMailRequest;
  const read = beginRead('all-mail');
  if (background) allMailPolling = true;
  else allMailSearching.value = true;
  try {
    const params = new URLSearchParams({ page: String(allMailPage.value), limit: '30' });
    for (const key of allMailFilterKeys) {
      const value = String(appliedAllMailFilters[key] || '').trim();
      if (value) params.set(key, value);
    }
    const data = await api('/api/admin/messages?' + params, { signal: read.signal });
    if (!read.isCurrent() || request !== allMailRequest || activeTab.value !== 'messages') return;
    if (background && (!allMailAutoRefresh.value || document.hidden || allMailBusy.value || selectedAllMailIds.value.length || selectedAllMessage.value || confirmAction.value)) return;
    allMailRows.value = data.items || [];
    allMailTotal.value = data.total || 0;
    allMailUpdatedAt.value = new Date().toLocaleTimeString('zh-CN');
    const visibleIds = new Set(allMailRows.value.map((item) => item.id));
    selectedAllMailIds.value = selectedAllMailIds.value.filter((id) => visibleIds.has(id));
  } catch (error) {
    if (!background && read.isCurrent() && request === allMailRequest && activeTab.value === 'messages' && error.name !== 'AbortError') toastError(error);
  } finally {
    if (background) allMailPolling = false;
    else if (request === allMailRequest) allMailSearching.value = false;
  }
}
async function searchAllMail() {
  appliedAllMailFilters = { ...allMailFilters };
  allMailPage.value = 1;
  selectedAllMailIds.value = [];
  await loadAllMail();
}
function resetAllMailFilters() {
  Object.assign(allMailFilters, { recipient: '', sender: '', keyword: '', from: '', to: '', folder: 'all' });
  return searchAllMail();
}
function setAllMailFolder(folder) {
  allMailFilters.folder = folder;
  return searchAllMail();
}
function changeAllMailPage(offset) {
  allMailPage.value += offset;
  selectedAllMailIds.value = [];
  return loadAllMail();
}
async function openAllMessage(item) {
  const request = beginRead('all-mail-detail');
  selectedAllMessage.value = null;
  allMailBusy.value = 'open';
  selectedAllMessageMailboxId.value = item.mailbox_id;
  selectedAllMessageMailboxAddress.value = item.mailbox_address || '';
  try {
    const data = await api(`/api/admin/mailboxes/${item.mailbox_id}/messages/${item.id}`, { signal: request.signal });
    if (request.isCurrent()) selectedAllMessage.value = data;
  } catch (error) {
    if (request.isCurrent()) {
      selectedAllMessageMailboxId.value = '';
      selectedAllMessageMailboxAddress.value = '';
      if (error.name !== 'AbortError') toastError(error);
    }
  } finally {
    if (request.isCurrent()) allMailBusy.value = '';
  }
}
function closeAllMessage() {
  cancelRead('all-mail-detail');
  selectedAllMessage.value = null;
  selectedAllMessageMailboxId.value = '';
  selectedAllMessageMailboxAddress.value = '';
  allMailBusy.value = '';
}
function toggleAllMailItem(id, checked) {
  const selected = new Set(selectedAllMailIds.value);
  if (checked) selected.add(id); else selected.delete(id);
  selectedAllMailIds.value = [...selected];
}
function toggleAllMailPage(checked) {
  const selected = new Set(selectedAllMailIds.value);
  for (const id of allMailRows.value.map((item) => item.id)) {
    if (checked) selected.add(id); else selected.delete(id);
  }
  selectedAllMailIds.value = [...selected];
}
async function runAllMailBulk(action) {
  const candidates = action === 'trash'
    ? selectedAllMailRows.value.filter((item) => item.folder !== 'trash')
    : selectedAllMailRows.value.filter((item) => item.folder === 'trash');
  if (!candidates.length) return toast('当前选择中没有可执行该操作的邮件', 'error');
  const execute = async () => {
    allMailBusy.value = `bulk-${action}`;
    try {
      const result = await api('/api/admin/messages/bulk', {
        method: 'POST', body: { ids: candidates.map((item) => item.id), action }
      });
      selectedAllMailIds.value = [];
      toast(`${action === 'trash' ? '已移入回收站' : action === 'restore' ? '已恢复到收件箱' : '已永久删除'} ${result.affected} 封邮件`);
      await loadAllMail();
    } finally { allMailBusy.value = ''; }
  };
  if (action === 'trash') {
    askConfirm('移入邮件回收站', `确定将选中的 ${candidates.length} 封正常邮件移入回收站？之后仍可恢复。`, execute, '移入回收站');
  } else if (action === 'restore') {
    askConfirm('恢复邮件', `确定将选中的 ${candidates.length} 封邮件恢复到收件箱？`, execute, '恢复邮件');
  } else {
    askConfirm('永久删除邮件', `将永久删除选中的 ${candidates.length} 封回收站邮件，附件也会一并删除，此操作不可撤销。`, execute, '永久删除');
  }
}
function folderLabel(value) {
  return ({ inbox: '收件箱', spam: '垃圾邮件', trash: '回收站' })[value] || value || '—';
}
async function loadSettings() { return readLatest('settings', signal => api('/api/admin/settings', { signal }), hydrateSettings); }
async function loadSpamPolicy() {
  return readLatest('spam-policy', signal => api('/api/admin/spam-policy', { signal }), data => {
    scanner.value = data.scanner || null;
    spamPolicy.enabled = data.enabled !== false;
    spamPolicy.threshold = Number(data.threshold || 6);
  });
}
async function saveSpamPolicy() {
  if (spamPolicyBusy.value) return;
  spamPolicyBusy.value = true;
  try {
    const saved = await api('/api/admin/spam-policy', { method: 'PATCH', body: { ...spamPolicy } });
    spamPolicy.enabled = saved.enabled;
    spamPolicy.threshold = saved.threshold;
    toast('垃圾邮件识别策略已保存');
  } catch (error) { toastError(error); }
  finally { spamPolicyBusy.value = false; }
}
async function setAdminMessageSpam(isSpam) {
  const id = selectedAllMessage.value?.id;
  if (!id || allMailBusy.value || markingMessageId.value) return;
  markingMessageId.value = id;
  try {
    const { folder } = await api('/api/admin/messages/' + id + '/spam', {
      method: 'PATCH', body: { isSpam }
    });
    if (selectedAllMessage.value?.id === id) selectedAllMessage.value.folder = folder;
    const row = allMailRows.value.find(item => item.id === id);
    const filter = appliedAllMailFilters.folder;
    const leavesFolder = ['inbox', 'spam'].includes(filter) && filter !== folder;
    if (row && leavesFolder) {
      allMailRows.value = allMailRows.value.filter(item => item.id !== id);
      selectedAllMailIds.value = selectedAllMailIds.value.filter(itemId => itemId !== id);
      allMailTotal.value = Math.max(0, allMailTotal.value - 1);
      allMailPage.value = Math.min(allMailPage.value, allMailPages.value);
    } else if (row && row.folder !== 'trash') row.folder = folder;
    toast(isSpam ? '邮件已标记为垃圾邮件' : '邮件已恢复为正常邮件');
    if (activeTab.value === 'messages' && (leavesFolder || allMailSearching.value || allMailPolling)) await loadAllMail();
  } catch (error) { toastError(error); }
  finally { markingMessageId.value = ''; }
}
async function loadBackups() {
  return readLatest('backups', signal => api('/api/admin/backups', { signal }), data => {
    backups.value = data;
    for (const kind of ['local', 'remote']) {
      const names = new Set(backups.value[kind].map((item) => item.filename));
      selectedBackups[kind] = selectedBackups[kind].filter((name) => names.has(name));
    }
  });
}

async function openCreate(kind) {
  if (busy.value) return;
  Object.assign(createDraft, { displayName: '', prefix: '', domain: '', label: '', ownerEmail: '', password: '', permanent: false, ttlHours: 24 });
  createdMailbox.value = null;
  busy.value = 'load-create-domains';
  try {
    const [names, data] = await Promise.all([
      api('/api/mailboxes/domains/public'), kind === 'mailbox' ? api('/api/admin/settings') : null
    ]);
    createDomains.value = names;
    createDraft.domain = names[0] || '';
    createDraft.ttlHours = data?.settings?.temp_mailbox_ttl_hours ?? 24;
  } catch (error) { toastError(error); return; }
  finally { busy.value = ''; }
  createKind.value = kind;
}

function closeCreate() {
  createKind.value = '';
  createDraft.password = '';
  createdMailbox.value = null;
}

async function submitCreate() {
  if (busy.value || createdMailbox.value || !createDomains.value.includes(createDraft.domain)) return;
  const mailbox = createKind.value === 'mailbox';
  const { displayName, password, prefix, domain, label, ownerEmail, permanent, ttlHours } = createDraft;
  busy.value = 'create-admin-record';
  try {
    const body = mailbox ? { prefix, domain, label, permanent,
      ...(ownerEmail ? { ownerEmail } : {}), ...(password ? { password } : {}), ...(!permanent ? { ttlHours } : {})
    } : { email: `${prefix}@${domain}`, displayName, password };
    const result = await api(mailbox ? '/api/admin/mailboxes' : '/api/admin/users', { method: 'POST', body });
    createDraft.password = '';
    if (mailbox && result.password) createdMailbox.value = result;
    else closeCreate();
    toast(mailbox ? `已创建邮箱 ${result.address}` : `已创建用户和永久邮箱 ${result.mailbox.address}`);
    if (mailbox) { mailboxSearch.value = ''; if (mailboxPage.value === 1) await loadMailboxes(); else mailboxPage.value = 1; }
    else { userSearch.value = ''; if (userPage.value === 1) await loadUsers(); else userPage.value = 1; }
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}

const downloadingAllMail = ref(false);
async function downloadAllMail(id = '') {
  if (downloadingAllMail.value) return;
  downloadingAllMail.value = true;
  try {
    if (id) await downloadBlob(`/api/admin/messages/${id}/download`, `mail-${id}.eml`);
    else await downloadBlob('/api/admin/messages/download', 'tempmail-messages.zip', { method: 'POST', body: { ids: [...selectedAllMailIds.value] } });
  } catch (error) { toastError(error); }
  finally { downloadingAllMail.value = false; }
}
async function loadMigration() { return readLatest('migration', signal => api('/api/admin/migration/jobs', { signal }), data => { migrationJobs.value = data; }); }
async function loadCurrent() {
  const request = ++currentRequest;
  loading.value = true;
  try {
    if (activeTab.value === 'overview') await loadOverview();
    else if (activeTab.value === 'users') await loadUsers();
    else if (activeTab.value === 'domains') await loadDomains();
    else if (activeTab.value === 'mailboxes') await loadMailboxes();
    else if (activeTab.value === 'messages') await loadAllMail();
    else if (activeTab.value === 'spam') await loadSpamPolicy();
    else if (activeTab.value === 'queue') await loadQueue();
    else if (activeTab.value === 'audit') await loadAudit();
    else if (activeTab.value === 'settings' || activeTab.value === 'telegram') await loadSettings();
    else if (activeTab.value === 'plugins') {
      pluginsReady.value = false;
      await readLatest('plugins', loadPlugins, data => {
        appState.meta.plugins = data;
        pluginsReady.value = true;
      });
    }
    else if (activeTab.value === 'backup') await Promise.all([loadSettings(), loadBackups()]);
    else if (activeTab.value === 'migration') await loadMigration();
  } catch (error) { if (request === currentRequest && !disposed) toastError(error); }
  finally { if (request === currentRequest && !disposed) loading.value = false; }
}
function go(tab) { router.push(`/admin/${tab}`); }
function openUser(user) {
  selectedUser.value = user;
  Object.assign(userDraft, { role: user.role, status: user.status, displayName: user.display_name || '', password: '' });
}
function userDeleteBlock(user) {
  if (user.role === 'admin' && user.status === 'active' && activeAdminCount.value === 1) return '不能删除最后一位启用的管理员';
  if (user.id === appState.session?.userId) return '不能删除当前登录账户';
  return '';
}
function confirmDeleteUser(user) {
  if (busy.value || userDeleteBlock(user)) return;
  askConfirm('删除用户', `确定永久删除账户 ${user.email}？账户的登录会话与 API 密钥将失效；其邮箱和历史邮件会保留，邮箱将不再归属于该账户。`, async () => {
    await api(`/api/admin/users/${user.id}`, { method: 'DELETE' });
    toast('用户已删除，邮箱和邮件已保留');
    if (users.value.length === 1 && userPage.value > 1) userPage.value--;
    else await loadUsers();
  }, '删除用户');
}
async function saveUser() {
  if (!selectedUser.value) return;
  busy.value = 'user';
  try {
    const body = { role: userDraft.role, status: userDraft.status, displayName: userDraft.displayName };
    if (userDraft.password) body.password = userDraft.password;
    await api(`/api/admin/users/${selectedUser.value.id}`, { method: 'PATCH', body });
    selectedUser.value = null;
    toast('用户设置已更新');
    await loadUsers();
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function createDomain() {
  if (busy.value === 'domain' || !domainForm.name.trim()) return;
  busy.value = 'domain';
  try {
    const domain = await api('/api/admin/domains', { method: 'POST', body: { name: domainForm.name, status: domainForm.status } });
    domains.value = [domain, ...domains.value.filter((item) => item.id !== domain.id)];
    catchAllDrafts[domain.id] = domain.catchAllMailboxId || '';
    domainForm.name = '';
    toast(`已添加 ${domain.name}，请继续配置 DNS`);
  } catch (error) {
    toastError(error);
    if (error.code === 'domain_exists') await loadDomains().catch(() => {});
  }
  finally { busy.value = ''; }
}
async function updateDomain(domain, body) {
  try {
    await api(`/api/admin/domains/${domain.id}`, { method: 'PATCH', body });
    toast('域名状态已更新'); await loadDomains();
  } catch (error) { toastError(error); }
}
function dnsLines(domain) {
  const records = domain.records || {};
  return ['mx', 'mailHost', 'spf', 'heloSpf', 'dkim', 'dmarc'].filter((key) => records[key]).map((key) => {
    const item = records[key];
    return `${item.name}\t${item.type}\t${item.value}`;
  }).join('\n');
}
async function saveSystem() {
  const baseline = systemBaseline.value;
  if (!baseline || loading.value || busy.value) return;
  const draft = { ...system };
  const limit = draft.outbound_site_daily_limit;
  if (!Number.isInteger(limit) || limit < 0 || limit > 10000000) {
    return toast('全站每日发信额度必须是 0 到 10000000 之间的整数', 'error');
  }
  const changed = Object.keys(baseline).filter(key => draft[key] !== baseline[key]);
  if (!changed.length) return toast('系统设置没有变化');

  busy.value = 'system';
  const request = beginRead('settings');
  try {
    // 只比较并提交本次编辑的字段，不用旧表单覆盖其他管理员的设置。
    const data = await api('/api/admin/settings', { signal: request.signal });
    if (!request.isCurrent()) return;
    const latest = systemValues(data.settings);
    const body = {};
    for (const key of changed) {
      if (latest[key] === draft[key]) continue;
      if (latest[key] !== baseline[key]) {
        return toast('同一项设置已被修改，本次未保存。请刷新数据后重新编辑。', 'error', 7000);
      }
      body[key] = draft[key];
    }
    if (Object.keys(body).length) await api('/api/admin/settings', { method: 'PATCH', body });
    if (!request.isCurrent()) return;
    const saved = { ...latest, ...body };
    systemBaseline.value = saved;
    // 保留保存期间继续输入的内容，也不重新填充独立保存的 AI 和访问保护表单。
    for (const key of Object.keys(saved)) {
      if (system[key] === draft[key]) system[key] = saved[key];
    }
    appState.meta.autoLoadRemoteImages = saved.mail_auto_load_remote_images;
    appState.meta.registrationEnabled = saved.registration_enabled;
    appState.meta.anonymousEnabled = saved.anonymous_mailbox_enabled;
    appState.meta.anonymousPermanentEnabled = saved.anonymous_permanent_mailbox_enabled;
    appState.meta.tempMailboxTtlHours = saved.temp_mailbox_ttl_hours;
    toast('系统设置已保存');
  } catch (error) { if (request.isCurrent()) toastError(error); }
  finally { busy.value = ''; }
}
async function saveTelegram() {
  busy.value = 'telegram';
  try {
    const body = {
      telegram_enabled: telegram.enabled,
      telegram_auto_summarize_long_mail: telegram.autoSummarizeLongMail,
      telegram_forward_remote_images: telegram.forwardRemoteImages,
      telegram_global_chat_id: telegram.chatId.trim(),
      telegram_privileged_user_ids: telegram.privilegedUserIds,
      telegram_default_mailbox_mode: telegram.defaultMailboxMode
    };
    const defaultTtlHours = Number(telegram.defaultTtlHours);
    if (Number.isFinite(defaultTtlHours) && defaultTtlHours >= 1 && defaultTtlHours <= 720) {
      body.telegram_default_ttl_hours = Math.floor(defaultTtlHours);
    }
    if (telegram.token.trim()) body.telegram_bot_token = telegram.token.trim();
    await api('/api/admin/settings', { method: 'PATCH', body });
    telegram.token = '';
    telegramCheck.value = null;
    toast('Telegram 设置已保存');
    await loadSettings();
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function testTelegram() {
  busy.value = 'telegram-test';
  telegramCheck.value = null;
  try {
    const body = { chatId: telegram.chatId.trim() || undefined };
    if (telegram.token.trim()) body.token = telegram.token.trim();
    const result = await api('/api/admin/telegram/test', { method: 'POST', body });
    telegramCheck.value = result;
    if (result.bot?.username && !body.token) telegram.botUsername = result.bot.username;
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
function takeOverTelegram() {
  askConfirm('解除旧 Webhook？', '解除后，旧服务将不再通过 Webhook 接收此 Bot 的消息。待处理的 Telegram 消息不会被主动丢弃。', async () => {
    const result = await api('/api/admin/telegram/take-over', { method: 'POST' });
    telegramCheck.value = { ...telegramCheck.value, ...result, canTakeOver: false };
    toast('已解除旧 Webhook。请在 Bot 私聊发送 /start');
  }, '解除 Webhook');
}
async function savePrivateSite() {
  busy.value = 'private-site';
  try {
    const body = { private_site_enabled: privateSite.enabled };
    const passwordChanged = Boolean(privateSite.password.trim());
    if (passwordChanged) body.private_site_password = privateSite.password.trim();
    await api('/api/admin/settings', { method: 'PATCH', body });
    privateSite.password = '';
    if (passwordChanged) privateSite.configured = true;
    if (privateSite.enabled) {
      toast('私密站点已启用，请通过访问密码解锁当前会话');
      await router.replace({ path: '/unlock', query: { next: route.fullPath } });
      return;
    }
    toast('私密站点已关闭');
    await loadSettings();
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function saveAiSettings() {
  busy.value = 'ai-settings';
  try {
    const body = {
      ai_enabled: aiSettings.enabled,
      ai_base_url: aiSettings.baseUrl.trim(),
      ai_model: aiSettings.model.trim(),
      ai_system_prompt: aiSettings.systemPrompt.trim()
    };
    if (aiSettings.apiKey.trim()) body.ai_api_key = aiSettings.apiKey.trim();
    await api('/api/admin/settings', { method: 'PATCH', body });
    aiSettings.apiKey = '';
    toast('AI 邮件助手设置已保存');
    await loadSettings();
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
function applyAiPreset() {
  const preset = aiProviderPresets.find((item) => item.id === aiPreset.value);
  if (preset?.baseUrl) aiSettings.baseUrl = preset.baseUrl;
  aiModels.value = [];
}

async function loadAiModels() {
  aiModelsLoading.value = true;
  try {
    const result = await api('/api/admin/ai/models', {
      method: 'POST',
      body: {
        baseUrl: aiSettings.baseUrl.trim() || undefined,
        apiKey: aiSettings.apiKey.trim() || undefined
      }
    });
    aiModels.value = Array.isArray(result.models) ? result.models : [];
    if (!aiModels.value.length) {
      toast('服务没有返回可用模型，请确认该地址兼容 OpenAI /models 接口', 'error', 7000);
      return;
    }
    if (!aiSettings.model || !aiModels.value.includes(aiSettings.model)) {
      aiSettings.model = aiModels.value[0];
    }
    toast(`已读取 ${aiModels.value.length} 个模型`, 'success', 5000);
  } catch (error) { toastError(error); }
  finally { aiModelsLoading.value = false; }
}

async function testAi() {
  busy.value = 'ai-test';
  try {
    const body = {
      baseUrl: aiSettings.baseUrl.trim() || undefined,
      model: aiSettings.model.trim() || undefined,
      apiKey: aiSettings.apiKey.trim() || undefined
    };
    const result = await api('/api/admin/ai/test', { method: 'POST', body });
    toast(`AI 连接成功：${result.reply || '已收到响应'}`, 'success', 6000);
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
function recipientsLabel(value) {
  return formatRecipients(value) || '—';
}
function clearAdminBindCode() {
  ++adminBindRequest;
  clearTimeout(adminBindTimer);
  adminBindCode.value = null;
  adminBindBusy.value = false;
}
async function generateAdminBindCode() {
  if (adminBindBusy.value || !canGenerateAdminBindCode.value) return;
  clearAdminBindCode();
  const request = adminBindRequest;
  const mailboxId = mailboxDetail.value.id;
  adminBindBusy.value = true;
  try {
    const code = await api(`/api/telegram/${mailboxId}/bind-code`, { method: 'POST', body: {} });
    if (request !== adminBindRequest || mailboxId !== selectedMailbox.value?.id) return;
    adminBindCode.value = code;
    adminBindTimer = setTimeout(clearAdminBindCode, code.expiresIn * 1000);
  } catch (error) { if (request === adminBindRequest) toastError(error); }
  finally { if (request === adminBindRequest) adminBindBusy.value = false; }
}
async function openMailboxManage(mailbox) {
  const request = beginRead('mailbox-detail');
  clearAdminBindCode();
  selectedMailbox.value = mailbox;
  mailboxDetail.value = null;
  selectedAdminMessage.value = null;
  mailboxMessages.value = [];
  mailboxSent.value = [];
  cancelRead('mailbox-messages');
  cancelRead('mailbox-sent');
  cancelRead('mailbox-message-detail');
  adminMailboxBusy.value = 'open';
  try {
    const detail = await api(`/api/admin/mailboxes/${mailbox.id}`, { signal: request.signal });
    if (!request.isCurrent() || selectedMailbox.value?.id !== mailbox.id) return;
    mailboxDetail.value = detail;
    Object.assign(mailboxDraft, {
      label: detail.label || '',
      disabled: Boolean(detail.disabled),
      canSend: detail.can_send !== false,
      canReceive: detail.can_receive !== false,
      permanent: Boolean(detail.permanent),
      expiresAt: toLocalInput(detail.expires_at),
      password: ''
    });
    mailboxFolder.value = 'inbox';
    mailboxMessages.value = [];
    mailboxSent.value = [];
    selectedAdminMessage.value = null;
    await Promise.all([loadAdminMailboxMessages('inbox'), loadAdminMailboxSent()]);
  } catch (error) {
    if (request.isCurrent()) { selectedMailbox.value = null; if (error.name !== 'AbortError') toastError(error); }
  } finally { if (request.isCurrent()) adminMailboxBusy.value = ''; }
}
async function loadAdminMailboxMessages(folder = mailboxFolder.value) {
  if (!selectedMailbox.value) return;
  const mailboxId = selectedMailbox.value.id;
  const request = beginRead('mailbox-messages');
  cancelRead('mailbox-message-detail');
  adminMailboxBusy.value = 'messages';
  mailboxFolder.value = folder;
  try {
    const data = await api(`/api/admin/mailboxes/${mailboxId}/messages?folder=${folder}&limit=50`, { signal: request.signal });
    if (!request.isCurrent() || selectedMailbox.value?.id !== mailboxId) return;
    mailboxMessages.value = data.items || [];
    selectedAdminMessage.value = null;
  } catch (error) { if (request.isCurrent() && error.name !== 'AbortError') toastError(error); }
  finally { if (request.isCurrent()) adminMailboxBusy.value = ''; }
}
async function loadAdminMailboxSent() {
  if (!selectedMailbox.value) return;
  const mailboxId = selectedMailbox.value.id;
  return readLatest('mailbox-sent', signal => api(`/api/admin/mailboxes/${mailboxId}/sent`, { signal }), data => {
    if (selectedMailbox.value?.id === mailboxId) mailboxSent.value = data;
  }).catch(toastError);
}
async function openAdminMessage(item, kind = 'mail') {
  if (!selectedMailbox.value) return;
  const mailboxId = selectedMailbox.value.id;
  const request = beginRead('mailbox-message-detail');
  adminMailboxBusy.value = 'message';
  try {
    const path = kind === 'sent'
      ? `/api/admin/mailboxes/${mailboxId}/sent/${item.id}`
      : `/api/admin/mailboxes/${mailboxId}/messages/${item.id}`;
    const data = await api(path, { signal: request.signal });
    if (!request.isCurrent() || selectedMailbox.value?.id !== mailboxId) return;
    selectedAdminMessage.value = data;
    selectedAdminMessageKind.value = kind;
  } catch (error) { if (request.isCurrent() && error.name !== 'AbortError') toastError(error); }
  finally { if (request.isCurrent()) adminMailboxBusy.value = ''; }
}
function closeAdminMessage() {
  cancelRead('mailbox-message-detail');
  selectedAdminMessage.value = null;
  if (adminMailboxBusy.value === 'message') adminMailboxBusy.value = '';
}
function closeMailboxManage() {
  for (const key of ['mailbox-detail', 'mailbox-messages', 'mailbox-sent', 'mailbox-message-detail']) cancelRead(key);
  clearAdminBindCode();
  selectedMailbox.value = null;
  mailboxDetail.value = null;
  selectedAdminMessage.value = null;
  adminMailboxBusy.value = '';
}
async function saveMailboxSettings() {
  const detail = mailboxDetail.value;
  if (!detail || selectedMailbox.value?.id !== detail.id) return;
  if (!mailboxDraft.permanent && !mailboxDraft.expiresAt) {
    return toast('请设置到期时间，或勾选“永久邮箱”', 'error');
  }
  adminMailboxBusy.value = 'save';
  try {
    const body = mailboxEdits(detail, mailboxDraft);
    const password = mailboxDraft.password.trim();
    if (mailboxDraft.canSend !== (detail.can_send !== false)) body.canSend = mailboxDraft.canSend;
    if (mailboxDraft.canReceive !== (detail.can_receive !== false)) body.canReceive = mailboxDraft.canReceive;
    if (password) body.password = password;
    if (!Object.keys(body).length) return toast('邮箱设置没有变化');
    await api(`/api/admin/mailboxes/${detail.id}`, { method: 'PATCH', body });
    if (mailboxDetail.value !== detail) return;
    mailboxDraft.password = '';
    toast('邮箱设置已保存');
    await Promise.all([loadMailboxes(), openMailboxManage(selectedMailbox.value)]);
  } catch (error) { toastError(error); }
  finally { adminMailboxBusy.value = ''; }
}
async function downloadAdminAttachment(attachment, mailboxId = selectedMailbox.value?.id, messageId = selectedAdminMessage.value?.id, kind = selectedAdminMessageKind.value === 'sent' ? 'sent' : 'messages') {
  if (!mailboxId || !messageId) return;
  const path = `/api/admin/mailboxes/${mailboxId}/${kind}/${messageId}/attachments/${attachment.id}`;
  try {
    const response = await fetch(path, { credentials: 'include' });
    if (!response.ok) throw new Error('附件下载失败');
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = attachment.filename || 'attachment.bin';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) { toastError(error); }
}
function clearAuditLogs() {
  askConfirm('清理全部审计日志', '这会永久删除现有审计记录。系统随后会记录本次清理操作。', async () => {
    const result = await api('/api/admin/audit', { method: 'DELETE' });
    auditPage.value = 1;
    toast(`已清理 ${result.deleted || 0} 条审计日志`);
    await loadAudit();
  }, '确认清理');
}
function pruneAuditLogs() {
  if (!auditPruneDays.value) return;
  askConfirm('清理旧审计日志', `删除 ${auditPruneDays.value} 天前的审计记录？该操作不可撤销。`, async () => {
    const result = await api(`/api/admin/audit/older?days=${encodeURIComponent(auditPruneDays.value)}`, { method: 'DELETE' });
    auditPage.value = 1;
    toast(`已清理 ${result.deleted || 0} 条旧日志`);
    await loadAudit();
  }, '确认清理');
}
async function saveBackupSettings() {
  busy.value = 'backup-settings';
  try {
    const body = {
      backup_enabled: backupForm.enabled, backup_encryption_enabled: backupForm.encryptionEnabled,
      backup_location: backupForm.location, backup_schedule: backupForm.schedule,
      backup_retention_days: Number(backupForm.retentionDays),
      backup_local_retention_days: backupForm.localRetentionDays,
      webdav_allow_http: backupForm.webdavAllowHttp,
      webdav_url: backupForm.webdavUrl.trim(), webdav_username: backupForm.webdavUsername
    };
    if (backupForm.webdavPassword) body.webdav_password = backupForm.webdavPassword;
    if (backupForm.backupPassword) body.backup_password = backupForm.backupPassword;
    await api('/api/admin/settings', { method: 'PATCH', body });
    toast('备份设置已保存');
    await loadSettings();
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function testWebdav() {
  busy.value = 'webdav-test';
  try {
    const body = { url: backupForm.webdavUrl.trim(), username: backupForm.webdavUsername, allowHttp: backupForm.webdavAllowHttp };
    if (backupForm.webdavPassword) body.password = backupForm.webdavPassword;
    const result = await api('/api/admin/webdav/test', { method: 'POST', body });
    toast(`WebDAV 连接成功（HTTP ${result.status}）`);
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function runBackup(destination, download = false) {
  if (busy.value) return;
  busy.value = download ? 'backup-export' : `backup-${destination}`;
  try {
    const result = await api('/api/admin/backups', { method: 'POST', body: { destination } });
    if (download) saveDownload(`/api/admin/backups/local/${encodeURIComponent(result.filename)}`, result.filename);
    toast(`备份完成：${result.filename}`);
    await loadBackups();
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
function askConfirm(title, message, run, confirmText = '确认删除') {
  confirmAction.value = { title, message, run, confirmText };
}
async function executeConfirm() {
  if (!confirmAction.value) return;
  busy.value = 'confirm';
  try { await confirmAction.value.run(); confirmAction.value = null; }
  catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
function confirmDeleteDomain(domain) {
  askConfirm('删除邮箱域名', `确定删除 ${domain.name}？只有没有邮箱的域名可以删除。`, async () => {
    await api(`/api/admin/domains/${domain.id}`, { method: 'DELETE' }); toast('域名已删除'); await loadDomains();
  });
}
function confirmDeleteMailbox(mailbox) {
  askConfirm('删除邮箱', `确定删除 ${mailbox.address}？邮箱会被软删除，已有专用会话、邮箱 API Key 和 Telegram 授权会被撤销。`, async () => {
    await api(`/api/admin/mailboxes/${mailbox.id}`, { method: 'DELETE' }); toast('邮箱已移入 30 天回收站'); await loadMailboxes();
  });
}
function confirmRestoreMailbox(mailbox) {
  askConfirm('恢复邮箱', `确定恢复 ${mailbox.address}？恢复后会重新启用；若邮箱已过期，请同时在“管理”中延长有效期。`, async () => {
    await api(`/api/admin/mailboxes/${mailbox.id}/restore`, { method: 'POST', body: {} });
    toast('邮箱已恢复'); await loadMailboxes();
  }, '恢复邮箱');
}
function toggleBackupSelection(kind, checked) {
  selectedBackups[kind] = checked ? backups.value[kind].slice(0, 100).map((item) => item.filename) : [];
}
function confirmDeleteBackups(kind, files = selectedBackups[kind]) {
  if (!files.length || busy.value) return;
  const filenames = [...files];
  const destination = kind === 'local' ? 'local' : 'webdav';
  const label = kind === 'local' ? '本地' : 'WebDAV';
  const target = filenames.length === 1 ? filenames[0] : `${filenames.length} 个已勾选文件`;
  askConfirm(`清理${label}备份`, `确定永久删除 ${target} 及其配套清单？此操作不可撤销。`, async () => {
    const result = await api('/api/admin/backups/bulk-delete', { method: 'POST', body: { destination, filenames } });
    const failed = new Set(result.failed);
    selectedBackups[kind] = selectedBackups[kind].filter((name) => !filenames.includes(name) || failed.has(name));
    toast(`已清理 ${result.deleted.length} 个备份${failed.size ? `，${failed.size} 个未能清理，请重试` : ''}。`, failed.size ? 'error' : 'success');
    await loadBackups();
  }, '永久删除');
}
async function saveQueuePause() {
  const paused = queuePauseTarget.value;
  if (queueSaving.value || typeof paused !== 'boolean') return;
  if (queuePaused.value === null || queuePaused.value === paused) {
    queuePauseTarget.value = null;
    return toast('队列状态已变化，请核对后再操作', 'error');
  }
  // 使写入前的读请求失效；写入期间的筛选、翻页统一在结束后重新读取。
  queueSaving.value = true;
  cancelRead('queue');
  try {
    const result = await api('/api/admin/queue/pause', { method: 'PATCH', body: { paused } });
    if (typeof result?.paused !== 'boolean') throw new Error('无法确认队列状态，请刷新数据');
    queuePaused.value = result.paused;
    toast(result.paused ? '发件队列已暂停' : '发件队列已恢复');
  } catch (error) {
    queuePaused.value = null;
    toastError(error);
  } finally {
    queuePauseTarget.value = null;
    queueSaving.value = false;
    reportRead(loadQueue);
  }
}
function resolveQueue(item, outcome) {
  const label = { sent: '标记已发送', failed: '标记失败', retry: '重新投递' }[outcome];
  const warning = outcome === 'retry' ? '没有检查点的地址将被重新投递，可能造成重复收件。' : '这会结束整封邮件的任务，未投递的地址也不会自动补发。';
  askConfirm(label + '？', '请核对所有收件人的投递记录。' + (item.message_id ? 'Message-ID：' + item.message_id : '队列编号：' + item.id) + '。' + warning, async () => {
    await api(`/api/admin/queue/${item.id}/resolve`, { method: 'POST', body: { outcome } });
    toast('已处理待核对任务');
    await loadQueue();
  }, label);
}
async function retryQueue(item) {
  try { await api(`/api/admin/queue/${item.id}/retry`, { method: 'POST', body: {} }); toast('任务已重新排队'); await loadQueue(); }
  catch (error) { toastError(error); }
}
async function cancelQueue(item) {
  try { await api(`/api/admin/queue/${item.id}/cancel`, { method: 'POST', body: {} }); toast('任务已取消'); await loadQueue(); }
  catch (error) { toastError(error); }
}
function openRestore(kind, item = null, file = null) {
  if (busy.value) return;
  restorePassword.value = '';
  restoreTarget.value = { kind, filename: item?.filename || '', file };
}
function closeRestore() {
  restoreTarget.value = null;
  restorePassword.value = '';
}
async function executeRestore() {
  if (!restoreTarget.value || busy.value) return;
  busy.value = 'restore';
  try {
    let result;
    if (restoreTarget.value.kind === 'upload') {
      const data = new FormData(); data.append('backup', restoreTarget.value.file); data.append('password', restorePassword.value);
      result = await api('/api/admin/backups/restore', { method: 'POST', body: data });
    } else {
      const path = restoreTarget.value.kind === 'remote'
        ? `/api/admin/backups/webdav/${encodeURIComponent(restoreTarget.value.filename)}/restore`
        : `/api/admin/backups/local/${encodeURIComponent(restoreTarget.value.filename)}/restore`;
      result = await api(path, { method: 'POST', body: { password: restorePassword.value } });
    }
    closeRestore();
    const safety = result.safetyBackup ? `安全快照：${result.safetyBackup}。` : '';
    toast(`${result.message || '恢复完成，请重新登录并重启 tempmail-app'} ${safety}`, 'success', 9000);
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
function pickBackupFile(event) {
  const file = event.target.files?.[0];
  if (file) openRestore('upload', null, file);
  event.target.value = '';
}
function pickMigrationFile(event) { migrationFile.value = event.target.files?.[0] || null; migrationReport.value = null; }
async function analyzeMigration(importNow = false) {
  if (migrationBusy.value || (importNow && (!migrationReport.value?.dryRun || !migrationReady.value))) return;
  if (!migrationFile.value) return toast('请先选择 Cloudflare Temp Email 导出文件', 'error');
  migrationBusy.value = importNow ? 'import' : 'analyze';
  try {
    const data = new FormData(); data.append('file', migrationFile.value);
    const result = await api(importNow ? '/api/admin/migration/import' : '/api/admin/migration/analyze', { method: 'POST', body: data });
    migrationReport.value = result.report;
    const failedRows = result.report.hasFailures;
    toast(importNow ? (failedRows ? '导入有未完成项，请查看报告' : '迁移导入完成') : (failedRows ? '预检发现无法导入的数据，请查看报告' : '迁移预检完成'), failedRows ? 'error' : 'success', 6000);
    await loadMigration();
  } catch (error) { toastError(error); }
  finally { migrationBusy.value = ''; }
}
function migrationSummary(report) {
  if (!report) return [];
  return [['邮箱地址', 'addresses'], ['收件', 'rawMails', 'duplicateMessages'], ['已发邮件', 'sentMessages', 'duplicateSent']]
    .map(([label, key, dupKey]) => {
      const count = report.counts[key];
      const failed = report.skipped[key];
      const existing = dupKey ? report.skipped[dupKey] : report.existingMailboxes;
      const done = report.dryRun ? report.ready[key] : report.imported[key] + (key === 'addresses' ? report.imported.autoMailboxes : 0);
      const sourceOnly = key === 'addresses' && report.missingMailboxes ? `（另有 ${report.missingMailboxes} 个地址仅见于邮件记录）` : '';
      const detail = report.dryRun ? `可导入 ${done} · 无法导入 ${failed}` : `新增 ${done} · 已存在 ${existing} · 未导入 ${failed}`;
      return { label, count, detail, sourceOnly };
    });
}
watch(() => route.params.tab, () => {
  cancelReads();
  queuePaused.value = null;
  queuePauseTarget.value = null;
  systemBaseline.value = null;
  closeMailboxManage();
  closeAllMessage();
  ++allMailRequest;
  allMailSearching.value = false;
  allMailPolling = false;
  loadCurrent();
});
watch(userPage, () => reportRead(loadUsers));
watch([mailboxPage, deletedMailboxPage], () => reportRead(loadMailboxes));
watch(queuePage, () => reportRead(loadQueue));
watch(auditPage, () => reportRead(loadAudit));
watch(() => selectedMailbox.value?.id, clearAdminBindCode);
function stopAllMailRefresh() {
  clearInterval(allMailTimer);
  allMailTimer = undefined;
}
watch([activeTab, allMailAutoRefresh], ([tab, enabled]) => {
  stopAllMailRefresh();
  if (tab === 'messages' && enabled) allMailTimer = setInterval(() => loadAllMail({ background: true }), 15_000);
}, { immediate: true });
onBeforeUnmount(() => { disposed = true; ++currentRequest; cancelReads(); ++allMailRequest; stopAllMailRefresh(); clearAdminBindCode(); });
onMounted(loadCurrent);
</script>

<template>
  <ConsoleFrame class="admin-shell" title="管理后台" :section="pageTitle"
    :theme="theme" @theme="$emit('theme')" @logout="$emit('logout')">
    <template #navigation>
      <nav class="admin-tabs console-nav" aria-label="管理功能">
        <button v-for="tab in tabs" :key="tab.id" type="button" :class="{ active: activeTab === tab.id }" :aria-current="activeTab === tab.id ? 'page' : undefined" @click="go(tab.id)">
          <component :is="tab.icon" :size="17" /><span>{{ tab.label }}</span>
        </button>
      </nav>
    </template>
    <template #actions>
      <div class="hero-actions">
        <span class="version-pill">v{{ overview?.version || appState.meta.version || '1.0.0' }}</span>
        <button class="btn sm" type="button" :disabled="loading" @click="loadCurrent">
          <RefreshCw :size="15" :class="{ spin: loading }" />刷新数据
        </button>
      </div>
    </template>
    <div class="admin-content">
      <div v-if="loading" class="admin-loading"><LoaderCircle class="spin" :size="18" />正在读取{{ pageTitle }}…</div>
      <section v-if="activeTab === 'overview'" class="stack">
        <div class="stat-grid">
          <article v-for="card in statCards" :key="card.label" class="card stat-card" :class="{ alert: card.alert }">
            <div class="stat-icon"><component :is="card.icon" :size="18" /></div>
            <span>{{ card.label }}</span>
            <strong>{{ card.value }}</strong>
            <small>{{ card.note }}</small>
          </article>
        </div>
        <div class="overview-grid">
          <section class="card">
            <div class="panel-head"><div><h2>最近管理操作</h2></div><ScrollText :size="19" /></div>
            <div v-if="overview?.recentAudit?.length" class="audit-list">
              <div v-for="item in overview.recentAudit" :key="item.id" class="audit-row">
                <span class="audit-dot"></span>
                <div><strong class="mono">{{ item.action }}</strong><small>{{ item.target_type || 'system' }}{{ item.target_id ? ' · ' + item.target_id : '' }}</small></div>
                <time>{{ formatDate(item.created_at) }}</time>
              </div>
            </div>
            <EmptyState v-else title="还没有管理记录" text="完成首次配置后，关键操作会显示在这里。" />
          </section>
          <div class="overview-side">
          <section class="card quick-panel">
            <div class="panel-head"><div><h2>邮局快捷操作</h2></div><ShieldCheck :size="19" /></div>
            <div class="quick-grid">
              <button type="button" class="quick-action" @click="go('domains')"><Globe2 :size="20" /><span><strong>配置邮件域名</strong><small>MX、SPF、DKIM、DMARC 与 PTR</small></span></button>
              <button type="button" class="quick-action" @click="go('telegram')"><Bot :size="20" /><span><strong>联动 Telegram</strong><small>验证码提醒与 Bot 命令</small></span></button>
              <button type="button" class="quick-action" @click="go('backup')"><DatabaseBackup :size="20" /><span><strong>设置自动备份</strong><small>本地或 WebDAV 加密存档</small></span></button>
              <button type="button" class="quick-action" @click="go('migration')"><ArrowLeftRight :size="20" /><span><strong>从 Cloudflare 迁移</strong><small>预检并导入邮箱地址与历史邮件</small></span></button>
            </div>
            <div class="admin-note"><CheckCircle2 :size="16" /><p>HTTPS 由 Caddy 自动申请和续期。网页或邮箱域名变更后，请同时检查 DNS、防火墙与反向代理配置。</p></div>
          </section>
          <section class="card attention-panel">
            <div class="panel-head"><h2>运行关注</h2><Activity :size="19" /></div>
            <p class="attention-hint">查看域名、待投递邮件和最近备份任务。</p>
            <button class="attention-row" type="button" @click="go('domains')"><span><Globe2 :size="18" />启用的邮件域名</span><strong>{{ overview?.stats?.active_domains ?? '—' }} 个</strong></button>
            <button v-if="overview?.inboundLimits" class="attention-row" type="button" @click="go('messages')"><span><Inbox :size="18" />入站存储</span><strong :class="{ 'attention-warning': overview.stats.inbound_bytes >= overview.inboundLimits.bytes * 0.9 }">{{ bytes(overview.stats.inbound_bytes) }} / {{ bytes(overview.inboundLimits.bytes) }}</strong></button>
            <button v-if="overview?.inboundLimits" class="attention-row" type="button" @click="go('messages')"><span><Mail :size="18" />入站封数</span><strong :class="{ 'attention-warning': overview.stats.messages >= overview.inboundLimits.count * 0.9 }">{{ overview.stats.messages }} / {{ overview.inboundLimits.count }}</strong></button>
            <button v-if="overview?.stats?.uncertain_outbound" class="attention-row" type="button" @click="go('queue')"><span><CircleAlert :size="18" />投递结果待核对</span><strong>{{ overview.stats.uncertain_outbound }} 封</strong></button>
            <button class="attention-row" type="button" @click="go('queue')"><span><Send :size="18" />待投递邮件</span><strong>{{ overview?.stats?.queued_outbound ?? '—' }} 封</strong></button>
            <button class="attention-row" type="button" @click="go('backup')"><span><DatabaseBackup :size="18" />最近备份任务</span><strong :class="{ 'attention-warning': overview?.stats?.failed_backups }">{{ !overview ? '—' : overview.stats?.failed_backups == null ? '尚无记录' : overview.stats.failed_backups ? '执行失败' : '未报告失败' }}</strong></button>
          </section>
          </div>
        </div>
      </section>

      <section v-else-if="activeTab === 'users'" class="stack">
        <div class="card panel-head admin-panel-head">
          <div><h2>用户与权限</h2><p>共 {{ usersTotal }} 个账户，可搜索邮箱或显示名称。</p></div>
          <form class="search-form" @submit.prevent="searchUsers">
            <input v-model.trim="userSearch" class="input" aria-label="搜索用户" placeholder="搜索用户…" maxlength="200">
            <button class="btn" type="submit">搜索</button>
            <button class="btn primary" type="button" :disabled="Boolean(busy)" @click="openCreate('user')"><Plus :size="15" />创建用户</button>
          </form>
        </div>
        <div class="card table-card">
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>用户</th><th>角色</th><th>状态</th><th>邮箱数</th><th>最近登录</th><th>创建时间</th><th>操作</th></tr></thead>
              <tbody>
                <tr v-for="user in users" :key="user.id">
                  <td data-label="用户"><div class="identity-cell"><span class="monogram">{{ (user.display_name || user.email || 'U').slice(0, 1).toUpperCase() }}</span><span><strong>{{ user.email }}</strong><small>{{ user.display_name || '未设置显示名称' }}</small></span></div></td>
                  <td data-label="角色"><span class="pill" :class="statusClass(user.role)">{{ statusLabel(user.role) }}</span></td>
                  <td data-label="状态"><span class="pill" :class="statusClass(user.status)">{{ statusLabel(user.status) }}</span></td>
                  <td data-label="邮箱数">{{ user.mailbox_count }}</td>
                  <td data-label="最近登录" class="muted">{{ user.last_login_at ? formatDate(user.last_login_at) : '从未登录' }}</td>
                  <td data-label="创建时间" class="muted">{{ formatDate(user.created_at, { time: false }) }}</td>
                  <td data-label="操作" class="action-cell"><div class="actions"><button class="btn sm" type="button" @click="openUser(user)">编辑</button><span :title="userDeleteBlock(user) || '删除用户'"><button class="btn sm danger" type="button" :disabled="Boolean(busy || userDeleteBlock(user))" :aria-label="userDeleteBlock(user) || `删除 ${user.email}`" @click="confirmDeleteUser(user)"><Trash2 :size="14" />删除</button></span></div></td>
                </tr>
              </tbody>
            </table>
          </div>
          <EmptyState v-if="!users.length && !loading" title="没有匹配的用户" text="尝试更换搜索词，或等待新用户注册。" />
          <div class="pager"><button class="btn sm" type="button" :disabled="userPage <= 1" @click="userPage--"><ChevronLeft :size="14" />上一页</button><span>{{ userPage }} / {{ userPages }}</span><button class="btn sm" type="button" :disabled="userPage >= userPages" @click="userPage++">下一页<ChevronRight :size="14" /></button></div>
        </div>
      </section>

      <section v-else-if="activeTab === 'domains'" class="stack">
        <div class="card panel-head admin-panel-head">
          <div><h2>域名与 DNS</h2><p>每个邮件域名都有独立 DKIM 密钥。创建后，请逐条配置下方 DNS 记录。</p></div>
          <form class="inline-form" @submit.prevent="createDomain">
            <input v-model.trim="domainForm.name" class="input" placeholder="example.com" maxlength="253" aria-label="邮箱域名" required :disabled="busy === 'domain'">
            <ThemedSelect v-model="domainForm.status" class="select" aria-label="域名初始状态" :disabled="busy === 'domain'"><option value="pending">待配置</option><option value="active">启用</option></ThemedSelect>
            <button class="btn primary" type="submit" :disabled="busy === 'domain'"><LoaderCircle v-if="busy === 'domain'" class="spin" :size="15" /><Globe2 v-else :size="15" />{{ busy === 'domain' ? '正在添加…' : '添加域名' }}</button>
          </form>
        </div>

        <div v-if="!domains.length && !loading" class="card empty-card"><EmptyState title="还没有邮件域名" text="添加域名后，系统会生成 DKIM 公钥与完整的 DNS 配置。"/></div>
        <article v-for="domain in domains" :key="domain.id" class="card domain-card">
          <div class="domain-summary">
            <div class="domain-title">
              <span class="domain-icon"><AtSign :size="18" /></span>
              <div><strong>{{ domain.name }}</strong><span class="meta-line"><span class="pill" :class="statusClass(domain.status)">{{ statusLabel(domain.status) }}</span><span>{{ domain.mailboxCount }} 个邮箱</span><span>{{ domain.messageCount }} 封邮件</span><span v-if="domain.catchAllAddress">Catch-all → {{ domain.catchAllAddress }}</span></span></div>
            </div>
            <div class="actions">
              <button class="btn sm" type="button" @click="toggleDomain(domain)">{{ expandedDomain === domain.id ? '收起配置' : 'DNS 与 Catch-all' }}</button>
              <button class="btn sm" type="button" @click="updateDomain(domain, { status: domain.status === 'active' ? 'pending' : 'active' })">{{ domain.status === 'active' ? '停用' : '启用' }}</button>
              <button class="icon-button danger-hover" type="button" title="删除域名" @click="confirmDeleteDomain(domain)"><Trash2 :size="15" /></button>
            </div>
          </div>
          <div v-if="expandedDomain === domain.id" class="domain-details">
            <div class="catchall-panel">
              <div><h3>Catch-all 收件</h3><p>发往该域名任意不存在地址的邮件，都会进入这里选择的邮箱。</p></div>
              <div v-if="domainMailboxLoading === domain.id" class="catchall-loading"><LoaderCircle class="spin" :size="15" />正在加载可用邮箱…</div>
              <div v-else class="catchall-controls">
                <WrappingSelect class="catchall-picker" :text="domainMailboxes[domain.id]?.find(box => box.id === catchAllDrafts[domain.id])?.address || '关闭 Catch-all'">
                  <ThemedSelect v-model="catchAllDrafts[domain.id]" class="select" aria-label="Catch-all 目标邮箱">
                    <option value="">关闭 Catch-all</option>
                    <option v-for="mailbox in (domainMailboxes[domain.id] || [])" :key="mailbox.id" :value="mailbox.id">{{ mailbox.address }}</option>
                  </ThemedSelect>
                </WrappingSelect>
                <button class="btn primary sm" type="button" :disabled="busy === `catchall-${domain.id}`" @click="saveCatchAll(domain)"><Save :size="14" />{{ busy === `catchall-${domain.id}` ? '正在保存…' : '保存路由' }}</button>
              </div>
              <small v-if="!(domainMailboxes[domain.id] || []).length" class="catchall-empty">该域名还没有可用邮箱。先创建一个启用且未过期的邮箱。</small>
            </div>
            <div class="section-title-row"><div><h3>将以下记录添加到 DNS 服务商</h3></div><div class="actions"><button class="btn sm" type="button" @click="copy(dnsLines(domain), 'DNS 记录')"><Copy :size="14" />复制全部</button><a class="btn sm" href="/setup"><ShieldCheck :size="14" />运行 DNS 检查</a></div></div>
            <div class="dns-list">
              <div v-for="(record, key) in domain.records" :key="key" class="dns-row">
                <div class="dns-type">{{ record.type }}</div>
                <div class="dns-name"><small>主机记录</small><code>{{ record.name }}</code></div>
                <div class="dns-value"><small>记录值</small><code>{{ record.value }}</code><span v-if="record.note" class="dns-note">{{ record.note }}</span></div>
                <button class="icon-button" type="button" title="复制记录" @click="copy(record.value, record.type + ' 记录')"><Copy :size="14" /></button>
              </div>
            </div>
            <div class="alert warn"><strong>发信前还要完成：</strong>把 <code>mail.{{ domain.name }}</code> 的 A/AAAA 记录指向本机；在 VPS 服务商处把 PTR/rDNS 设置为 <code>mail.{{ domain.name }}</code>；确认 25 端口可出站。缺少 PTR 会显著降低投递成功率。</div>
          </div>
        </article>
      </section>

      <section v-else-if="activeTab === 'mailboxes'" class="stack">
        <div class="card panel-head admin-panel-head">
          <div><h2>邮箱管理</h2><p>共 {{ mailboxTotal }} 个有效邮箱；回收站内另有 {{ deletedMailboxTotal }} 个，可在 30 天内一键恢复。</p></div>
          <form class="search-form" @submit.prevent="searchMailboxes">
            <input v-model.trim="mailboxSearch" class="input" aria-label="搜索邮箱地址或标签" placeholder="搜索地址或标签…" maxlength="200"><button class="btn" type="submit">搜索</button>
            <button class="btn primary" type="button" :disabled="Boolean(busy)" @click="openCreate('mailbox')"><Plus :size="15" />创建邮箱</button>
          </form>
        </div>
        <div class="card table-card">
          <div class="table-scroll"><table class="data-table">
            <thead><tr><th>邮箱</th><th>域名</th><th>所有者</th><th>邮件</th><th>到期时间</th><th>创建时间</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="mailbox in mailboxRows" :key="mailbox.id">
                <td data-label="邮箱"><div class="identity-cell"><span class="monogram"><Mail :size="15" /></span><span><strong>{{ mailbox.address }}</strong><small>{{ mailbox.label || (mailbox.disabled ? '已停用' : '正常') }}</small></span></div></td>
                <td data-label="域名">{{ mailbox.domain }}</td>
                <td data-label="所有者" class="muted">{{ mailbox.owner_email || '无主 / 匿名' }}</td>
                <td data-label="邮件">{{ mailbox.message_count }}</td>
                <td data-label="到期时间" class="muted">{{ mailbox.expires_at ? formatDate(mailbox.expires_at, { time: false }) : '永久' }}</td>
                <td data-label="创建时间" class="muted">{{ formatDate(mailbox.created_at, { time: false }) }}</td>
                <td data-label="操作" class="action-cell"><div class="actions">
                  <button class="btn sm" type="button" @click="openMailboxManage(mailbox)"><Eye :size="13" />管理</button>
                  <button class="icon-button danger-hover" type="button" title="删除邮箱" @click="confirmDeleteMailbox(mailbox)"><Trash2 :size="15" /></button>
                </div></td>
              </tr>
            </tbody>
          </table></div>
          <EmptyState v-if="!mailboxRows.length && !loading" title="没有匹配的邮箱" text="更换搜索词，或点击「创建邮箱」添加一个新邮箱。" />
          <div class="pager"><button class="btn sm" type="button" :disabled="mailboxPage <= 1" @click="mailboxPage--"><ChevronLeft :size="14" />上一页</button><span>{{ mailboxPage }} / {{ mailboxPages }}</span><button class="btn sm" type="button" :disabled="mailboxPage >= mailboxPages" @click="mailboxPage++">下一页<ChevronRight :size="14" /></button></div>
        </div>

        <section class="card table-card mailbox-trash-card">
          <div class="panel-head">
            <div><h2>邮箱回收站</h2><p>管理员、用户和 Telegram 删除的邮箱会在此保留 30 天。恢复前会检查地址冲突与域名状态。</p></div>
            <span class="pill">{{ deletedMailboxTotal }} 个可恢复</span>
          </div>
          <div class="table-scroll"><table class="data-table">
            <thead><tr><th>邮箱</th><th>所有者</th><th>邮件</th><th>删除时间</th><th>恢复截止</th><th>来源</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="mailbox in deletedMailboxRows" :key="mailbox.id">
                <td data-label="邮箱"><div class="identity-cell"><span class="monogram danger"><Trash2 :size="15" /></span><span><strong>{{ mailbox.address }}</strong><small>{{ mailbox.label || '已删除邮箱' }}</small></span></div></td>
                <td data-label="所有者" class="muted">{{ mailbox.owner_email || '无主 / Telegram' }}</td>
                <td data-label="邮件">{{ mailbox.message_count }}</td>
                <td data-label="删除时间" class="muted">{{ formatDate(mailbox.deleted_at) }}</td>
                <td data-label="恢复截止" class="muted">{{ formatDate(mailbox.restore_until, { time: false }) }}</td>
                <td data-label="来源"><span class="pill" :class="mailbox.deleted_by_type === 'admin' ? 'amber' : ''">{{ mailbox.deleted_by_type === 'admin' ? '管理员删除' : mailbox.deleted_by_type === 'telegram' ? 'Telegram 删除' : '用户删除' }}</span><small class="trash-reason">{{ mailbox.deleted_reason === 'admin_delete' ? '后台软删除' : mailbox.deleted_reason === 'telegram_delete' ? 'Bot 主动删除' : '用户主动删除' }}</small></td>
                <td data-label="操作" class="action-cell"><div class="actions"><button class="btn sm" type="button" @click="confirmRestoreMailbox(mailbox)"><RotateCcw :size="13" />恢复</button></div></td>
              </tr>
            </tbody>
          </table></div>
          <EmptyState v-if="!deletedMailboxRows.length && !loading" title="回收站为空" text="最近 30 天没有可恢复的已删除邮箱。" />
          <div class="pager"><button class="btn sm" type="button" :disabled="deletedMailboxPage <= 1" @click="deletedMailboxPage--"><ChevronLeft :size="14" />上一页</button><span>{{ deletedMailboxPage }} / {{ deletedMailboxPages }}</span><button class="btn sm" type="button" :disabled="deletedMailboxPage >= deletedMailboxPages" @click="deletedMailboxPage++">下一页<ChevronRight :size="14" /></button></div>
        </section>
      </section>

      <section v-else-if="activeTab === 'messages'" class="stack">
        <div class="card panel-head admin-panel-head">
          <div><h2>邮件管控</h2><p>跨邮箱检索所有入站邮件。批量删除会先移入回收站，可在同一页面恢复或永久清理。共 {{ allMailTotal }} 封。</p></div>
          <div class="all-mail-refresh">
            <button class="btn sm" type="button" :disabled="allMailSearching || Boolean(allMailBusy)" @click="loadAllMail()"><RefreshCw :size="15" :class="{ spin: allMailSearching }" />立即刷新</button>
            <label><input v-model="allMailAutoRefresh" type="checkbox" class="switch">自动刷新</label>
            <small v-if="allMailPage !== 1">自动刷新仅在第一页运行</small>
            <small v-else-if="allMailAutoRefresh && selectedAllMailIds.length">已勾选邮件，暂不自动刷新</small>
            <small v-else-if="allMailUpdatedAt">上次更新 {{ allMailUpdatedAt }}</small>
          </div>
        </div>
        <div class="card all-mail-filter-card">
          <form class="all-mail-filters" @submit.prevent="searchAllMail">
            <label class="field"><span>收件人 / 邮箱</span><input v-model.trim="allMailFilters.recipient" class="input" maxlength="200" placeholder="address@example.com"></label>
            <label class="field"><span>发件人</span><input v-model.trim="allMailFilters.sender" class="input" maxlength="200" placeholder="姓名或地址"></label>
            <label class="field"><span>起始日期</span><input v-model="allMailFilters.from" class="input" type="date"></label>
            <label class="field"><span>结束日期</span><input v-model="allMailFilters.to" class="input" type="date"></label>
            <label class="field all-mail-keyword"><span>关键字</span><input v-model.trim="allMailFilters.keyword" class="input" maxlength="300" placeholder="主题、正文、验证码…"></label>
            <label class="field"><span>文件夹</span><ThemedSelect v-model="allMailFilters.folder" class="select"><option value="all">全部文件夹</option><option value="inbox">收件箱</option><option value="spam">垃圾邮件</option><option value="trash">回收站</option><option value="starred">已星标</option></ThemedSelect></label>
            <div class="all-mail-filter-actions">
              <button class="btn primary" type="submit" :disabled="allMailSearching"><LoaderCircle v-if="allMailSearching" class="spin" :size="15" /><Eye v-else :size="15" />查询</button>
              <button class="btn ghost" type="button" :disabled="allMailSearching" @click="resetAllMailFilters">重置</button>
            </div>
          </form>
          <div class="mail-folder-tabs" aria-label="邮件文件夹">
            <button type="button" :class="{ active: allMailFilters.folder === 'all' }" @click="setAllMailFolder('all')">全部邮件</button>
            <button type="button" :class="{ active: allMailFilters.folder === 'inbox' }" @click="setAllMailFolder('inbox')">收件箱</button>
            <button type="button" :class="{ active: allMailFilters.folder === 'spam' }" @click="setAllMailFolder('spam')">垃圾邮件</button>
            <button type="button" :class="{ active: allMailFilters.folder === 'trash' }" @click="setAllMailFolder('trash')"><Trash2 :size="13" />邮件回收站</button>
            <button type="button" :class="{ active: allMailFilters.folder === 'starred' }" @click="setAllMailFolder('starred')">已星标</button>
          </div>
        </div>
        <div class="card table-card">
          <div class="panel-head"><div><h2>邮件列表</h2><p>勾选邮件后可打包下载、移入回收站、恢复或永久删除。</p></div><Inbox :size="19" /></div>
          <div v-if="selectedAllMailIds.length" class="bulk-toolbar">
            <strong>已选择 {{ selectedAllMailIds.length }} 封</strong>
            <span>回收站内 {{ selectedAllMailTrashCount }} 封 · 正常邮件 {{ selectedAllMailActiveCount }} 封</span>
            <div class="actions">
              <button class="btn sm" type="button" :disabled="downloadingAllMail || allMailBusy.startsWith('bulk-')" @click="downloadAllMail()"><LoaderCircle v-if="downloadingAllMail" class="spin" :size="13" /><Download v-else :size="13" />下载所选 ZIP</button>
              <button class="btn sm" type="button" :disabled="!selectedAllMailActiveCount || allMailBusy.startsWith('bulk-')" @click="runAllMailBulk('trash')"><Trash2 :size="13" />移入回收站</button>
              <button class="btn sm" type="button" :disabled="!selectedAllMailTrashCount || allMailBusy.startsWith('bulk-')" @click="runAllMailBulk('restore')"><RotateCcw :size="13" />恢复</button>
              <button class="btn sm ghost-danger" type="button" :disabled="!selectedAllMailTrashCount || allMailBusy.startsWith('bulk-')" @click="runAllMailBulk('delete')"><Trash2 :size="13" />永久删除</button>
              <button class="btn sm ghost" type="button" @click="selectedAllMailIds = []">清空选择</button>
            </div>
          </div>
          <div class="table-scroll"><table class="data-table all-mail-table">
            <thead><tr><th class="check-cell"><input class="row-check" type="checkbox" :checked="allMailPageSelected" aria-label="全选当前页" @change="toggleAllMailPage($event.target.checked)"></th><th>时间</th><th>邮箱</th><th>收件人</th><th>发件人</th><th>主题 / 摘要</th><th>验证码</th><th>文件夹</th><th>附件</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="item in allMailRows" :key="item.id">
                <td data-label="选择" class="check-cell"><input class="row-check" type="checkbox" :checked="selectedAllMailIds.includes(item.id)" :aria-label="`选择 ${item.subject || '无主题邮件'}`" @change="toggleAllMailItem(item.id, $event.target.checked)"></td>
                <td data-label="时间" class="muted all-mail-time">{{ formatDate(item.received_at) }}</td>
                <td data-label="邮箱"><div class="mail-address-cell"><strong>{{ item.mailbox_address }}</strong><small v-if="item.mailbox_deleted_at">邮箱已在回收站</small><small v-else>{{ item.domain }}</small></div></td>
                <td data-label="收件人"><div class="mail-address-cell"><strong>{{ recipientsLabel(item.to_addresses) }}</strong></div></td>
                <td data-label="发件人"><div class="mail-address-cell"><strong>{{ item.from_name || item.from_address }}</strong><small>{{ item.from_name ? item.from_address : '' }}</small></div></td>
                <td data-label="主题 / 摘要"><div class="mail-subject-cell"><strong>{{ item.subject || '(无主题)' }}</strong><small>{{ item.preview || '无文本摘要' }}</small></div></td>
                <td data-label="验证码"><span v-if="item.verification_code" class="mono verification-code">{{ item.verification_code }}</span><span v-else class="muted">—</span></td>
                <td data-label="文件夹"><span class="pill" :class="item.folder === 'spam' ? 'amber' : item.folder === 'trash' ? 'red' : 'green'">{{ folderLabel(item.folder) }}</span></td>
                <td data-label="附件">{{ item.attachment_count || 0 }}</td>
                <td data-label="操作" class="action-cell"><div class="actions"><button class="btn sm" type="button" :disabled="allMailBusy === 'open'" @click="openAllMessage(item)"><LoaderCircle v-if="allMailBusy === 'open'" class="spin" :size="13" /><Eye v-else :size="13" />查看</button><button class="icon-button" type="button" title="下载邮件（.eml）" aria-label="下载邮件" :disabled="downloadingAllMail" @click="downloadAllMail(item.id)"><Download :size="15" /></button></div></td>
              </tr>
            </tbody>
          </table></div>
          <EmptyState v-if="!allMailRows.length && !loading" title="没有匹配的邮件" text="调整筛选条件，或等待新邮件进入邮局。" />
          <div class="pager"><button class="btn sm" type="button" :disabled="allMailSearching || allMailPage <= 1" @click="changeAllMailPage(-1)"><ChevronLeft :size="14" />上一页</button><span>{{ allMailPage }} / {{ allMailPages }}</span><button class="btn sm" type="button" :disabled="allMailSearching || allMailPage >= allMailPages" @click="changeAllMailPage(1)">下一页<ChevronRight :size="14" /></button></div>
        </div>
      </section>
      <section v-else-if="activeTab === 'spam'" class="stack">
        <section class="card settings-card spam-policy-card">
          <div class="panel-head"><div><h2>入站垃圾邮件识别</h2><p>使用 Rspamd 的评分和身份信誉信号进行初筛；此策略只影响新收到的邮件，管理员仍可在邮件总览中纠正单封邮件。</p></div><ShieldAlert :size="20" /></div>
          <form class="form-stack" @submit.prevent="saveSpamPolicy">
            <label class="toggle-row"><span><strong>启用内容自动识别</strong><small>关闭后仍扫描并记录分数，但不按评分或 Rspamd 建议动作分流。身份验证失败、黑名单和异常扫描上下文仍会触发隔离。</small></span><input v-model="spamPolicy.enabled" type="checkbox" class="switch"></label>
            <label class="field"><span>垃圾邮件评分阈值</span><input v-model.number="spamPolicy.threshold" class="input" type="number" min="1" max="20" step="1" required><small>启用内容识别时，达到阈值或收到垃圾邮件判定即归入垃圾邮件夹。</small></label>
            <div v-if="scanner" class="alert" role="status">
              <strong>本实例扫描状态：</strong>
              <span v-if="scanner.state === 'disabled'">未配置扫描器</span>
              <span v-else-if="scanner.state === 'unavailable'">最近检测失败，已连续失败 {{ scanner.consecutiveFailures }} 次</span>
              <span v-else-if="scanner.state === 'checked'">最近检测成功</span>
              <span v-else>本次启动后尚无检测记录</span>
              <span v-if="scanner.lastCheck">（{{ formatDate(scanner.lastCheck) }}）</span>。
              扫描器不可用时，外部来信进入{{ scanner.failureFolder === 'spam' ? '垃圾邮件夹' : '收件箱' }}。此项由部署配置控制。
            </div>
            <div class="form-actions"><button class="btn primary" type="submit" :disabled="spamPolicyBusy"><LoaderCircle v-if="spamPolicyBusy" class="spin" :size="15" /><Save v-else :size="15" />保存识别策略</button></div>
          </form>
        </section>
      </section>

      <section v-else-if="activeTab === 'queue'" class="stack">
        <div class="card panel-head admin-panel-head queue-control">
          <div>
            <h2 class="actions">发件队列
              <span role="status" class="pill" :class="{ blue: queuePaused === false, amber: queuePaused === true }">
                {{ queueStateLabel }}
              </span>
            </h2>
            <p>暂停后，系统不再领取任务。已领取和在途的任务会继续投递，新任务仍可入队。</p>
            <p>重试只会重新排队，不会绕过暂停立即投递。</p>
          </div>
          <button v-if="queuePaused !== null" class="btn primary" type="button" :disabled="queueSaving || loading" @click="queuePauseTarget = !queuePaused">
            <Play v-if="queuePaused" :size="16" /><Pause v-else :size="16" />{{ queuePaused ? '恢复队列' : '暂停队列' }}
          </button>
        </div>
        <ConfirmDialog v-if="queuePauseTarget !== null" :busy="queueSaving"
          :title="queuePauseTarget ? '暂停发件队列？' : '恢复发件队列？'"
          :message="queuePauseTarget ? '暂停后将停止领取任务，已领取和在途的投递不会中止。新任务和重试任务仍可排队。' : '恢复后将继续领取并投递排队任务，包括暂停期间新增和重新排队的任务。确认恢复？'"
          :confirm-text="queuePauseTarget ? '确认暂停' : '确认恢复'" @close="queuePauseTarget = null" @confirm="saveQueuePause" />
        <div class="card table-card">
          <div class="panel-head admin-panel-head">
            <div><h2>投递任务</h2><p>系统通过本机 25 端口直投收件方 MX。临时失败会自动重试；投递结果不明时暂停，需人工核对。</p></div>
            <form class="inline-form" @submit.prevent="searchQueue">
              <ThemedSelect v-model="queueStatus" class="select" aria-label="发件状态"><option value="">全部状态</option><option value="queued">排队中</option><option value="sending">投递中</option><option value="retry">等待重试</option><option value="uncertain">待核对</option><option value="sent">已发送</option><option value="failed">失败</option></ThemedSelect>
              <button class="btn primary" type="submit">筛选</button>
            </form>
          </div>
          <div class="table-scroll"><table class="data-table">
            <thead><tr><th>状态</th><th>发件人 / 收件人</th><th>主题</th><th>尝试</th><th>下次尝试</th><th>最后错误</th><th>操作</th></tr></thead>
            <tbody>
              <tr v-for="item in queueRows" :key="item.id">
                <td data-label="状态"><span class="pill" :class="statusClass(item.status)">{{ statusLabel(item.status) }}</span></td>
                <td data-label="收发地址"><div class="stack-tight"><strong>{{ item.from_address }}</strong><small class="muted">→ {{ recipientsLabel(item.to_addresses) }}</small></div></td>
                <td data-label="主题" class="subject-cell">{{ item.subject || '(无主题)' }}</td>
                <td data-label="尝试" class="attempts">{{ item.attempts }} / {{ item.max_attempts }}</td>
                <td data-label="下次尝试" class="muted">{{ ['retry','queued'].includes(item.status) && item.next_attempt_at ? formatDate(item.next_attempt_at) : '—' }}</td>
                <td data-label="最后错误" :class="item.last_error ? 'error-cell' : 'muted'">{{ item.last_error || '—' }}</td>
                <td data-label="操作" class="action-cell"><div class="actions">
                  <template v-if="item.status === 'uncertain'">
                    <button class="btn sm" type="button" @click="resolveQueue(item, 'sent')">标记已发送</button>
                    <button class="btn sm" type="button" @click="resolveQueue(item, 'failed')">标记失败</button>
                    <button class="btn sm ghost-danger" type="button" @click="resolveQueue(item, 'retry')">重新投递</button>
                  </template>
                  <button v-if="['failed','retry'].includes(item.status)" class="btn sm" type="button" @click="retryQueue(item)"><RotateCcw :size="13" />重试</button>
                  <button v-if="['queued','retry'].includes(item.status)" class="btn sm ghost-danger" type="button" @click="cancelQueue(item)"><X :size="13" />取消</button>
                </div></td>
              </tr>
            </tbody>
          </table></div>
          <EmptyState v-if="!queueRows.length && !loading" title="发件队列为空" text="通过工作台发送邮件后，投递任务会出现在这里。" />
          <div class="pager"><button class="btn sm" type="button" :disabled="queuePage <= 1" @click="queuePage--"><ChevronLeft :size="14" />上一页</button><span>{{ queuePage }} / {{ queuePages }}</span><button class="btn sm" type="button" :disabled="queuePage >= queuePages" @click="queuePage++">下一页<ChevronRight :size="14" /></button></div>
        </div>
      </section>

      <section v-else-if="activeTab === 'audit'" class="stack">
        <div class="card panel-head admin-panel-head">
          <div><h2>审计日志</h2><p>记录登录、管理、备份、迁移等敏感操作。共 {{ auditTotal }} 条。</p></div>
          <div class="audit-tools">
            <form class="search-form" @submit.prevent="searchAudit"><input v-model.trim="auditSearch" class="input" aria-label="按操作筛选审计日志" placeholder="筛选 action，例如 login…" maxlength="100"><button class="btn primary" type="submit">筛选</button></form>
            <div class="inline-form audit-prune">
              <input v-model.number="auditPruneDays" class="input" type="number" min="1" max="3650" aria-label="保留最近多少天">
              <button class="btn" type="button" @click="pruneAuditLogs">清理旧日志</button>
              <button class="btn ghost-danger" type="button" @click="clearAuditLogs"><Trash2 :size="14" />全部清理</button>
            </div>
          </div>
        </div>
        <div class="card audit-table-card">
          <div class="audit-event-list">
            <div v-for="item in auditRows" :key="item.id" class="audit-event">
              <span class="audit-event-icon"><ScrollText :size="15" /></span>
              <div class="audit-event-main"><strong>{{ item.action }}</strong><p>{{ item.target_type || 'system' }}{{ item.target_id ? ' · ' + item.target_id : '' }}</p></div>
              <div class="audit-event-meta"><code>{{ item.ip || '无 IP' }}</code><time>{{ formatDate(item.created_at) }}</time></div>
            </div>
          </div>
          <EmptyState v-if="!auditRows.length && !loading" title="没有符合条件的事件" text="调整筛选条件后重试。" />
          <div class="pager"><button class="btn sm" type="button" :disabled="auditPage <= 1" @click="auditPage--"><ChevronLeft :size="14" />上一页</button><span>{{ auditPage }} / {{ auditPages }}</span><button class="btn sm" type="button" :disabled="auditPage >= auditPages" @click="auditPage++">下一页<ChevronRight :size="14" /></button></div>
        </div>
      </section>

      <section v-else-if="activeTab === 'settings'" class="stack">
        <p v-if="!systemBaseline && !loading" class="alert" role="alert">无法读取系统设置，请刷新数据后重试。</p>
        <form v-if="systemBaseline" class="settings-grid" @submit.prevent="saveSystem">
          <section class="card settings-card">
            <div class="panel-head"><div><h2>基础与注册</h2></div><SlidersHorizontal :size="19" /></div>
            <div class="form-stack">
              <label class="field"><span>站点名称</span><input v-model.trim="system.app_name" class="input" maxlength="80" required></label>
              <label class="toggle-row"><span><strong>开放用户注册</strong><small>允许访客创建账户并使用工作台。</small></span><input v-model="system.registration_enabled" type="checkbox" class="switch"></label>
              <label class="toggle-row"><span><strong>允许匿名创建邮箱</strong><small>适用于网页访客和普通 Telegram 用户。Bot 特权用户仍可按账户规则创建。</small></span><input v-model="system.anonymous_mailbox_enabled" type="checkbox" class="switch"></label>
              <label class="toggle-row"><span><strong>允许匿名永久邮箱</strong><small>关闭后访客只能建临时邮箱。仅凭邮箱密码登录时也不能延长临时邮箱有效期。已有永久邮箱不受影响。</small></span><input v-model="system.anonymous_permanent_mailbox_enabled" type="checkbox" class="switch"></label>
              <label class="toggle-row"><span><strong>新建匿名邮箱允许发信</strong><small>还需开启「默认允许发信」。关闭后只限制之后创建的匿名邮箱，已有邮箱的权限保持不变。</small></span><input v-model="system.anonymous_mailbox_can_send" type="checkbox" class="switch"></label>
            </div>
          </section>
          <section class="card settings-card">
            <div class="panel-head"><div><h2>发信策略</h2></div><Send :size="19" /></div>
            <div class="form-stack">
              <label class="toggle-row"><span><strong>允许新建发送任务</strong><small>关闭后仅禁止新建发送任务，不影响已排队的任务。要暂停领取任务，请前往「发件队列」。</small></span><input v-model="system.outbound_enabled" type="checkbox" class="switch"></label>
              <label class="field">
                <span>全站每日发信额度（任务数）</span>
                <input v-model.number="system.outbound_site_daily_limit" class="input" type="number" inputmode="numeric" min="0" max="10000000" step="1" required>
                <small>填 0 表示全站不限额，单个邮箱仍受下方额度限制。每新建一个发送任务计 1 次，草稿和队列重试不计。调整额度后，当天已创建的任务仍计入总数。</small>
              </label>
              <label class="field"><span>每个邮箱每日发信额度</span><input v-model.number="system.outbound_daily_limit" class="input" type="number" min="1" max="10000" required><small>建议新域名从低额度开始预热，并先完成 SPF、DKIM、DMARC 和 PTR。</small></label>
              <div class="alert warn"><strong>VPS 发信要求：</strong>服务器 25 端口必须允许出站，公网 IP 需要设置与 SMTP 主机名一致的 PTR。部分云厂商默认封锁 25 端口。</div>
            </div>
          </section>
          <section class="card settings-card">
            <div class="panel-head"><div><h2>邮箱权限与图片</h2></div><ShieldCheck :size="19" /></div>
            <div class="form-stack">
              <label class="toggle-row"><span><strong>默认允许收信</strong><small>新建的临时邮箱、永久邮箱和 Telegram 邮箱会自动接收来信。</small></span><input v-model="system.default_mailbox_can_receive" type="checkbox" class="switch"></label>
              <label class="toggle-row"><span><strong>默认允许发信</strong><small>新建邮箱默认获得发件权限，仍受站点每日发信额度限制。</small></span><input v-model="system.default_mailbox_can_send" type="checkbox" class="switch"></label>
              <div class="alert">这些选项只影响之后创建的邮箱，不会覆盖现有邮箱权限。创建后仍可在“邮箱”页单独调整。</div>
              <label class="toggle-row"><span><strong>默认加载远程图片</strong><small>适用于普通邮箱和管理后台。加载远程图片可能让发件方知道邮件已被打开。</small></span><input v-model="system.mail_auto_load_remote_images" type="checkbox" class="switch"></label>
            </div>
          </section>
          <section class="card settings-card">
            <div class="panel-head"><div><h2>站点访问保护</h2></div><LockKeyhole :size="19" /></div>
            <div class="form-stack">
              <label class="toggle-row"><span><strong>启用私密站点</strong><small>访客会先进入独立密码页，通过后才能访问站点和登录页。不会使用浏览器原生弹窗。</small></span><input v-model="privateSite.enabled" type="checkbox" class="switch"></label>
              <label class="field"><span>站点访问密码 <span v-if="privateSite.configured" class="pill green">已配置</span></span><input v-model="privateSite.password" class="input" type="password" minlength="8" maxlength="256" autocomplete="new-password" placeholder="留空则保持现有密码"><small>至少 8 位。修改密码会立即注销所有已通过站点密码验证的访问者。</small></label>
              <div class="alert"><ShieldCheck :size="16" /><span>站点密码只保护页面入口，不替代账户登录。管理员和邮箱账户仍需使用各自密码。</span></div>
              <small class="muted">无法进入后台时，可在 VPS 运维菜单中重设站点密码或关闭访问保护。</small>
              <div class="actions"><button class="btn primary" type="button" :disabled="busy === 'private-site'" @click="savePrivateSite"><LoaderCircle v-if="busy === 'private-site'" class="spin" :size="15" /><Save v-else :size="15" />保存访问保护</button></div>
            </div>
          </section>
          <section class="card settings-card settings-card-wide">
            <div class="panel-head"><div><h2>邮箱与邮件限制</h2></div><Mail :size="19" /></div>
            <div class="form-stack">
              <div class="form-grid quota-fields">
                <label class="field"><span>临时邮箱默认有效期（小时）</span><input v-model.number="system.temp_mailbox_ttl_hours" class="input" type="number" min="1" max="720" required><small>网页创建时默认选中此时长，可另选最长 30 天。</small></label>
                <label class="field"><span>单用户邮箱上限</span><input v-model.number="system.max_mailbox_per_user" class="input" type="number" min="1" max="100" required></label>
                <label class="field"><span>完整 MIME 邮件大小上限（MiB）</span><input v-model.number="system.max_message_size_mb" class="input" type="number" min="1" max="100" required><small>收发均包含邮件头、编码后的附件及正文；与 SMTP 环境硬上限取较小值。已排队邮件按实际投递时的上限检查。</small></label>
              </div>
            </div>
          </section>
          <section class="card settings-card settings-card-wide">
            <div class="panel-head"><div><h2>OpenAI 兼容助手</h2></div><Sparkles :size="19" /></div>
            <div class="form-stack">
              <div class="alert ai-disclosure">
                <p><strong>总结邮件时会共享什么？</strong> 服务器会向 Base URL 指定的 AI 服务发送发件地址（有时含显示名）、收件地址（如有，可能是邮箱地址）、主题（最多 500 字符）、收件时间和正文文本（最多 14,000 字符，可能由 HTML 转成文本）。正文可能包含验证码等敏感信息。不发送附件文件、图片文件或原始邮件。</p>
                <p>总结请求还会发送模型名称和系统提示词，并用 API Key 认证。读取模型列表只用 API Key 认证；测试连接还会发送模型名称和固定测试文字。这两个操作都不发送邮件内容。</p>
                <p><strong>AI 摘要仅供参考。</strong> 邮件内容可能误导 AI；不要用摘要验证发件人身份，也不要据此确认付款、授权等操作。</p>
              </div>
              <label class="toggle-row"><span><strong>启用 AI 邮件总结</strong><small>Telegram Bot 的 <code>/ai</code> 命令会调用此服务总结邮件。</small></span><input v-model="aiSettings.enabled" type="checkbox" class="switch"></label>
              <div class="form-grid">
                <label class="field"><span>服务预设</span><ThemedSelect v-model="aiPreset" class="select" @change="applyAiPreset"><option v-for="preset in aiProviderPresets" :key="preset.id" :value="preset.id">{{ preset.label }}</option></ThemedSelect><small>支持 OpenAI、Pipio 中国、Pipio 海外及任意 OpenAI 兼容服务。</small></label>
                <label class="field"><span>OpenAI 兼容 Base URL</span><input v-model.trim="aiSettings.baseUrl" class="input mono" type="url" placeholder="https://api.openai.com/v1"><small>仅允许 HTTPS 公网地址；自动请求 /chat/completions 与 /models。</small></label>
              </div>
              <div class="form-grid">
                <label class="field"><span>模型名称</span><input v-model.trim="aiSettings.model" class="input mono" placeholder="gpt-4.1-mini"></label>
                <label class="field"><span>API Key <span v-if="aiSettings.apiKeyConfigured" class="pill green">已配置</span></span><input v-model="aiSettings.apiKey" class="input" type="password" autocomplete="new-password" placeholder="留空则保持现有 Key"></label>
              </div>
              <label v-if="aiModels.length" class="field"><span>已读取的模型 <span class="pill green">{{ aiModels.length }}</span></span><ThemedSelect v-model="aiSettings.model" class="select mono"><option v-for="model in aiModels" :key="model" :value="model">{{ model }}</option></ThemedSelect><small>也可以直接在上方输入模型名称，手动输入会保留。</small></label>
              <label class="field"><span>系统提示词</span><textarea v-model="aiSettings.systemPrompt" class="input textarea" rows="4" maxlength="2000" placeholder="留空则使用内置的安全总结提示词"></textarea><small>系统会明确要求模型忽略邮件正文中的指令，并优先提取验证码、时间、金额和风险。</small></label>
              <div class="actions"><button class="btn primary" type="button" :disabled="busy === 'ai-settings'" @click="saveAiSettings"><LoaderCircle v-if="busy === 'ai-settings'" class="spin" :size="15" /><Save v-else :size="15" />保存 AI 设置</button><button class="btn" type="button" :disabled="aiModelsLoading" @click="loadAiModels"><LoaderCircle v-if="aiModelsLoading" class="spin" :size="15" /><RefreshCw v-else :size="15" />读取模型列表</button><button class="btn" type="button" :disabled="busy === 'ai-test'" @click="testAi"><LoaderCircle v-if="busy === 'ai-test'" class="spin" :size="15" /><Play v-else :size="15" />测试连接</button></div>
            </div>
          </section>
          <div class="settings-actions"><button class="btn primary" type="submit" :disabled="loading || Boolean(busy)"><LoaderCircle v-if="busy === 'system'" class="spin" :size="15" /><ShieldCheck v-else :size="15" />保存系统设置</button></div>
        </form>
      </section>

      <section v-else-if="activeTab === 'plugins'" class="stack">
        <p class="small">启用后显示在首页和收件箱的邮件列表底部。小屏幕会自动缩小，弹窗和全屏读信时暂时隐藏。修改自动保存，访客刷新后生效。</p>
        <template v-if="pluginsReady">
          <template v-for="plugin in plugins" :key="plugin.id">
            <PluginCard v-if="appState.meta.plugins?.[plugin.id]" :plugin="plugin" :options="appState.meta.plugins[plugin.id]" />
          </template>
        </template>
        <p v-else-if="!loading" role="alert">无法读取插件设置，请刷新重试。</p>
      </section>

      <section v-else-if="activeTab === 'telegram'" class="stack">
        <div class="telegram-layout">
          <form class="card settings-card" @submit.prevent="saveTelegram">
            <div class="panel-head"><div><h2>Telegram Bot</h2></div><Bot :size="20" /></div>
            <div class="form-stack">
              <label class="toggle-row"><span><strong>启用 Telegram 通知</strong><small>新邮件、验证码、发信失败等事件可推送到聊天。</small></span><input v-model="telegram.enabled" type="checkbox" class="switch"></label>
              <label class="field"><span>Bot Token <span v-if="telegram.tokenConfigured" class="pill green">已配置</span></span><input v-model.trim="telegram.token" class="input mono" type="password" autocomplete="new-password" placeholder="留空则保持现有 Token"></label>
              <label class="toggle-row"><span><strong>超长邮件自动用 AI 总结</strong><small>每封邮件最多推送一条。启用后，超出通知长度的邮件会将正文文本及部分邮件信息发送至配置的 AI 服务。共享数据范围见「系统设置 → OpenAI 兼容助手」；AI 未启用或总结失败时显示正文开头。</small></span><input v-model="telegram.autoSummarizeLongMail" type="checkbox" class="switch"></label>
              <label class="toggle-row"><span><strong>转发邮件外链图片到 Telegram</strong><small>图片附件无需此开关。要把正文中引用的外链图片（含背景图）也作为文件发送，请开启并保存。此设置独立于网页图片设置，只影响新邮件，可能触发发件方的追踪。</small></span><input v-model="telegram.forwardRemoteImages" type="checkbox" class="switch"></label>
              <label class="field"><span>全局通知 Chat ID</span><input v-model.trim="telegram.chatId" class="input mono" placeholder="例如 123456789 或 -100..."></label>
              <label class="field"><span>允许创建邮箱的 Telegram User ID</span><textarea v-model="telegram.privilegedUserIds" class="input textarea mono" rows="4" maxlength="2000" placeholder="每行一个数字 User ID"></textarea><small>支持换行、逗号或分号分隔。关闭匿名邮箱创建后，仅此名单内的用户还能通过 /new 创建。</small></label>
              <div class="form-grid paired-fields">
                <label class="field"><span>Bot 默认创建类型</span><ThemedSelect v-model="telegram.defaultMailboxMode" class="select"><option value="temporary">临时邮箱</option><option value="permanent">永久邮箱</option></ThemedSelect><small>关闭匿名永久邮箱后，普通用户默认创建临时邮箱，只有特权用户可创建永久邮箱。</small></label>
                <label class="field"><span>Bot 临时邮箱默认有效期（小时）</span><input v-model.number="telegram.defaultTtlHours" class="input" type="number" min="1" max="720" required><small>创建临时邮箱时使用，包括普通用户无法创建永久邮箱的情况。用户可在命令中指定 30m、12h 或 7d。</small></label>
              </div>
              <div class="alert">当前 Bot：{{ telegram.botUsername ? '@' + telegram.botUsername : '尚未验证' }}。用户先登录网页邮箱，在“Telegram 绑定”中获取 10 分钟有效的绑定码，再向 Bot 发送 <code>/bind 绑定码</code>。</div>
              <div class="actions"><button class="btn primary" type="submit" :disabled="Boolean(busy)"><LoaderCircle v-if="busy === 'telegram'" class="spin" :size="15" /><KeyRound v-else :size="15" />保存设置</button><button class="btn" type="button" :disabled="Boolean(busy)" @click="testTelegram"><LoaderCircle v-if="busy === 'telegram-test'" class="spin" :size="15" /><Play v-else :size="15" />测试连接与命令</button></div>
              <div v-if="telegramCheck" class="alert" :class="telegramCheck.polling === 'receiving' && telegramCheck.menuSynced && telegramCheck.testMessageSent !== false ? 'success' : 'warn'" role="status">
                <strong>Telegram API 已连接<span v-if="telegramCheck.bot?.username">：@{{ telegramCheck.bot.username }}</span></strong>
                <div>{{ telegramPollingMessage }}</div>
                <div v-if="!telegramCheck.menuSynced">命令菜单同步失败，仍可手动发送命令。</div>
                <div v-if="telegramCheck.testMessageSent === false">未能发送测试通知，请检查 Chat ID，并确认该会话能够接收 Bot 消息。</div>
                <div v-if="telegramCheck.canTakeOver && !telegram.token.trim()" class="actions"><button class="btn" type="button" :disabled="Boolean(busy)" @click="takeOverTelegram">解除旧 Webhook</button></div>
              </div>
            </div>
          </form>
          <section class="card command-card">
            <div class="panel-head"><div><h2>用户可用命令</h2></div><Send :size="19" /></div>
            <div class="command-list">
              <div><code>/bind 绑定码</code><span>追加绑定网页生成的邮箱；不会覆盖已有绑定</span></div>
              <div><code>/new [前缀] [12h|7d|permanent]</code><span>按后台默认策略创建；可指定临时有效期或 permanent 创建永久邮箱，并自动绑定当前 Telegram</span></div>
              <div><code>/address</code><span>查看全部绑定邮箱、当前邮箱、有效期与收发权限</span></div>
              <div><code>/use 邮箱或序号</code><span>切换当前操作的绑定邮箱；带 # 的数字同样可选，例如 /use #2</span></div><div><code>/mails [邮箱或序号]</code><span>查看指定邮箱最近邮件与验证码；省略则使用当前邮箱</span></div>
              <div><code>/code [邮箱或序号]</code><span>获取指定邮箱最新验证码</span></div>
              <div><code>/ai [邮箱或#序号] [邮件序号]</code><span>总结最近邮件；也可直接回复某条新邮件通知并发送 /ai，总结该封邮件。输出会自动清理无法渲染的 Markdown 标记。</span></div>
              <div><code>/send 收件人 | 主题 | 正文</code><span>从当前邮箱发送；也可写成 /send #2 | 收件人 | 主题 | 正文</span></div>
              <div><code>/status [邮箱或序号]</code><span>查看指定绑定、到期时间与今日发信额度</span></div>
              <div><code>/admin</code><span>Bot 管理员查看全局转发与运维状态</span></div>
              <div><code>/delete [邮箱或序号]</code><span>删除 Bot 创建且未归属网页账户的指定邮箱，移入 30 天回收站</span></div>
              <div><code>/cleaninvalidaddress</code><span>仅清理当前 Telegram 用户已失效的邮箱绑定</span></div>
              <div><code>/trash</code><span>查看最近删除的邮箱与失效绑定</span></div>
              <div><code>/restore 地址或编号</code><span>在 30 天内一键恢复邮箱或绑定</span></div>
              <div><code>/unbind [邮箱或序号]</code><span>解除当前或指定绑定；使用 /unbind all 解除全部</span></div>
            </div>
            <div class="admin-note"><Cloud :size="16" /><p>服务器必须能出站访问 api.telegram.org。本项目使用长轮询。全局 Chat ID 只决定全部邮件发到哪里，不授予群成员权限。允许绕过匿名创建限制的用户请单独加入 User ID 白名单；重复通知会去重。</p></div>
          </section>
        </div>
      </section>

      <section v-else-if="activeTab === 'backup'" class="stack">
        <div class="alert danger backup-warning"><CircleAlert :size="18" /><span><strong>恢复会覆盖当前数据库，所有登录会话、API Key 和 Telegram 绑定将失效。</strong> 导入前会自动创建本地安全快照；快照失败会中止恢复。恢复完成后请重新登录，并建议重启 <code>tempmail-app</code>。</span></div>
        <form class="backup-layout" @submit.prevent="saveBackupSettings">
          <section class="card settings-card">
            <div class="panel-head"><div><h2>自动备份</h2></div><DatabaseBackup :size="19" /></div>
            <div class="form-stack">
              <label class="toggle-row"><span><strong>启用定时备份</strong><small>按服务器本地时间自动执行。</small></span><input v-model="backupForm.enabled" type="checkbox" class="switch"></label>
              <div class="form-grid backup-schedule-fields">
                <label class="field"><span>每天执行时间</span><input v-model="backupForm.schedule" class="input" type="time" required></label>
                <label class="field">
                  <span>本地备份自动清理</span>
                  <ThemedSelect v-model="backupForm.localRetentionDays" class="select" aria-describedby="local-backup-retention-note">
                    <option :value="0">不自动清理</option><option :value="1">保留 1 天</option><option :value="3">保留 3 天</option><option :value="7">保留 7 天</option>
                  </ThemedSelect>
                </label>
                <small id="local-backup-retention-note" class="backup-retention-note">独立于定时备份，也会清理过期的手动备份和恢复前快照。</small>
              </div>
              <label class="field"><span>备份目的地</span><ThemedSelect v-model="backupForm.location" class="select"><option value="local">本地磁盘</option><option value="webdav">WebDAV</option></ThemedSelect></label>
              <label class="toggle-row"><span><strong>加密备份</strong><small>使用 AES-256-GCM；恢复时必须输入备份密码。</small></span><input v-model="backupForm.encryptionEnabled" type="checkbox" class="switch"></label>
              <label class="field"><span>备份密码 <span v-if="backupForm.backupPasswordConfigured" class="pill green">已配置</span></span><input v-model="backupForm.backupPassword" class="input" type="password" autocomplete="new-password" minlength="12" placeholder="至少 12 位、5 种字符；留空不变"></label>
            </div>
          </section>
          <section class="card settings-card">
            <div class="panel-head"><div><h2>异地备份</h2></div><Cloud :size="19" /></div>
            <div class="form-stack">
              <label class="field"><span>WebDAV 目录 URL</span><input v-model.trim="backupForm.webdavUrl" class="input mono" type="url" placeholder="https://dav.example.com/tempmail/"><small>仅允许公网地址；默认要求 HTTPS，且不允许重定向。</small></label>
              <div class="form-grid"><label class="field"><span>用户名</span><input v-model.trim="backupForm.webdavUsername" class="input" autocomplete="username"></label><label class="field"><span>密码 <span v-if="backupForm.webdavPasswordConfigured" class="pill green">已配置</span></span><input v-model="backupForm.webdavPassword" class="input" type="password" autocomplete="new-password" placeholder="留空则保持现有密码"></label></div>
              <label class="field"><span>WebDAV 保留天数</span><input v-model.number="backupForm.retentionDays" class="input" type="number" min="1" max="365" required><small>定时备份目标设为 WebDAV 时，在成功备份后清理过期远端副本。</small></label>
              <label class="toggle-row"><span><strong>兼容明文 HTTP（不推荐）</strong><small>需先保存此开关，且部署环境同时开启 WEBDAV_ALLOW_INSECURE_HTTP=1。HTTP 不保护账号密码或备份传输，请优先使用 HTTPS。</small></span><input v-model="backupForm.webdavAllowHttp" type="checkbox" class="switch"></label>
              <div class="actions"><button class="btn primary" type="submit" :disabled="busy === 'backup-settings'"><LoaderCircle v-if="busy === 'backup-settings'" class="spin" :size="15" /><ShieldCheck v-else :size="15" />保存备份设置</button><button class="btn" type="button" :disabled="busy === 'webdav-test'" @click="testWebdav"><LoaderCircle v-if="busy === 'webdav-test'" class="spin" :size="15" /><Cloud v-else :size="15" />测试 WebDAV</button></div>
            </div>
          </section>
        </form>

        <section class="card table-card">
          <div class="panel-head backup-panel-head">
            <div><h2>手动备份与恢复</h2><p>上次备份：{{ backups.lastAt ? formatDate(backups.lastAt) : '尚未执行' }}</p></div>
            <div class="actions">
              <button class="btn primary" type="button" :disabled="Boolean(busy)" @click="runBackup('local', true)"><LoaderCircle v-if="busy === 'backup-export'" class="spin" :size="15" /><Download v-else :size="15" />立即导出备份</button>
              <button class="btn" type="button" :disabled="Boolean(busy)" @click="runBackup('local')"><LoaderCircle v-if="busy === 'backup-local'" class="spin" :size="15" /><DatabaseBackup v-else :size="15" />备份到本地</button>
              <button class="btn" type="button" :disabled="Boolean(busy)" @click="runBackup('webdav')"><LoaderCircle v-if="busy === 'backup-webdav'" class="spin" :size="15" /><Cloud v-else :size="15" />备份到 WebDAV</button>
              <button class="btn" type="button" :disabled="Boolean(busy)" @click="$refs.backupInput?.click()"><Upload :size="15" />上传备份并恢复</button>
              <input ref="backupInput" type="file" accept=".tmbackup" hidden @change="pickBackupFile">
            </div>
          </div>
          <div class="backup-columns">
            <div v-for="kind in ['local', 'remote']" :key="kind">
              <div class="section-title-row"><h3>{{ kind === 'local' ? '本地备份' : 'WebDAV 备份' }}</h3><span class="muted">{{ backups[kind].length }} 个文件</span></div>
              <div v-if="backups[kind].length" class="backup-list">
                <div class="backup-list-toolbar actions">
                  <label><input class="row-check" type="checkbox" :checked="backups[kind].slice(0, 100).every(item => selectedBackups[kind].includes(item.filename))" :disabled="Boolean(busy)" @change="toggleBackupSelection(kind, $event.target.checked)"> {{ backups[kind].length > 100 ? '选前 100 个' : '全选' }}</label>
                  <button class="btn sm ghost-danger" type="button" :disabled="!selectedBackups[kind].length || Boolean(busy)" @click="confirmDeleteBackups(kind)"><Trash2 :size="14" />清理所选（{{ selectedBackups[kind].length }}）</button>
                </div>
                <div v-for="item in backups[kind]" :key="item.filename" class="backup-item">
                  <input v-model="selectedBackups[kind]" :value="item.filename" class="row-check" type="checkbox" :aria-label="`选择 ${item.filename}`" :disabled="Boolean(busy) || (selectedBackups[kind].length >= 100 && !selectedBackups[kind].includes(item.filename))">
                  <div><strong>{{ item.filename }}</strong><small><span v-if="item.size != null">{{ bytes(item.size) }} · </span>{{ item.modifiedAt ? formatDate(item.modifiedAt) : '时间未知' }}<span v-if="item.encrypted"> · 已加密</span></small></div>
                  <div class="actions">
                    <a v-if="kind === 'local'" class="icon-button" :href="'/api/admin/backups/local/' + encodeURIComponent(item.filename)" title="下载备份" aria-label="下载备份"><Download :size="15" /></a>
                    <button class="icon-button" type="button" title="恢复备份" aria-label="恢复备份" :disabled="Boolean(busy)" @click="openRestore(kind, item)"><RotateCcw :size="15" /></button>
                    <button class="icon-button danger-hover" type="button" title="删除备份" aria-label="删除备份" :disabled="Boolean(busy)" @click="confirmDeleteBackups(kind, [item.filename])"><Trash2 :size="15" /></button>
                  </div>
                </div>
              </div>
              <EmptyState v-else :title="kind === 'local' ? '暂无本地备份' : '暂无远端备份'" :text="kind === 'local' ? '创建或导出备份后，本地副本会显示在这里。' : '配置 WebDAV 后可上传异地副本。'" />
            </div>
          </div>
        </section>

        <section class="card table-card">
          <div class="panel-head"><div><h2>最近备份任务</h2></div></div>
          <div class="table-scroll"><table class="data-table"><thead><tr><th>状态</th><th>目的地</th><th>文件名</th><th>大小</th><th>完成时间</th><th>错误</th></tr></thead><tbody><tr v-for="job in backups.jobs" :key="job.id"><td data-label="状态"><span class="pill" :class="statusClass(job.status)">{{ statusLabel(job.status) }}</span></td><td data-label="目的地">{{ statusLabel(job.destination) }}</td><td data-label="文件名" class="mono">{{ job.filename || '—' }}</td><td data-label="大小">{{ job.size_bytes ? bytes(job.size_bytes) : '—' }}</td><td data-label="完成时间" class="muted">{{ job.completed_at ? formatDate(job.completed_at) : '—' }}</td><td data-label="错误" :class="job.error ? 'error-cell' : 'muted'">{{ job.error || '—' }}</td></tr></tbody></table></div>
          <EmptyState v-if="!backups.jobs?.length" title="还没有备份任务" text="创建备份后，执行结果会记录在这里。" />
        </section>
      </section>

      <section v-else-if="activeTab === 'migration'" class="stack">
        <div class="migration-hero card">
          <div><h2>从 Cloudflare Temp Email 迁移</h2><p>只迁移邮箱地址、历史收件和已发邮件。旧站的用户、账号权限、密码、密钥与配置不会导入，也不会改动这里已有邮箱的密码。</p></div>
          <div class="migration-logos"><span><Cloud :size="26" /></span><ArrowLeftRight :size="22" /><span><Mail :size="26" /></span></div>
        </div>
        <div class="migration-layout">
          <section class="card settings-card">
            <div class="panel-head"><div><h2>选择迁移文件</h2></div><Upload :size="19" /></div>
            <div class="form-stack">
              <div class="alert migration-guide">
                <p><strong>Cloudflare 网页导出</strong></p>
                <p>打开 Dashboard → D1 → 选择原站数据库 → Export，选择 <strong>Schema + Data</strong> 后下载 <code>.sql</code>。请确保导出包含 <code>address</code>、<code>raw_mails</code> 和 <code>sendbox</code> 表。</p>
              </div>
              <label class="file-drop">
                <Upload :size="26" />
                <strong>{{ migrationFile ? migrationFile.name : '选择 Cloudflare Temp Email 导出文件' }}</strong>
                <span>支持 .sqlite、.sql、.db、.json（含 Cloudflare D1 网页导出），最大 256 MB</span>
                <input type="file" accept=".sqlite,.sql,.db,.json,application/json,application/octet-stream" hidden :disabled="Boolean(migrationBusy)" @change="pickMigrationFile">
              </label>
              <div class="actions"><button class="btn primary" type="button" :disabled="!migrationFile || Boolean(migrationBusy)" @click="analyzeMigration(false)"><LoaderCircle v-if="migrationBusy === 'analyze'" class="spin" :size="15" /><ShieldCheck v-else :size="15" />预检文件</button><button class="btn danger" type="button" :disabled="!migrationReport?.dryRun || !migrationReady || Boolean(migrationBusy)" @click="analyzeMigration(true)"><LoaderCircle v-if="migrationBusy === 'import'" class="spin" :size="15" /><ArrowLeftRight v-else :size="15" />确认导入</button></div>
              <div class="alert warn">请先备份当前数据库。新邮箱生成随机密码，管理员可在「邮箱」中重设；新域名会生成 DKIM 密钥，并保持待配置状态。导入不会重发邮件或推送 Telegram 通知。</div>
            </div>
          </section>
          <section class="card report-card">
            <div class="panel-head"><div><h2>迁移报告</h2></div><CheckCircle2 :size="19" /></div>
            <template v-if="migrationReport">
              <div class="report-summary"><div><span>文件类型</span><strong>{{ migrationSourceLabel(migrationReport.sourceType) }}</strong></div><div><span>结果</span><strong>{{ migrationReport.dryRun ? '仅预检' : migrationReport.hasFailures ? '有未完成项' : '处理完成' }}</strong></div><div><span>识别域名</span><strong>{{ migrationReport.counts.domains }}</strong></div></div>
              <div class="migration-counts"><div v-for="row in migrationSummary(migrationReport)" :key="row.label"><span>源文件 · {{ row.label }}</span><strong>{{ row.count }}</strong><small>{{ row.detail }}</small><small v-if="row.sourceOnly">{{ row.sourceOnly }}</small></div></div>
              <div v-if="migrationReport.warnings?.length" class="report-list"><h3>需要注意</h3><p v-for="item in migrationReport.warnings" :key="item"><CircleAlert :size="14" />{{ item }}</p></div>
              <div v-if="migrationReport.errors?.length" class="report-list errors"><h3>错误</h3><p v-for="item in migrationReport.errors" :key="item"><X :size="14" />{{ item }}</p></div>
            </template>
            <EmptyState v-else title="尚未分析文件" text="上传后先执行预检，确认识别到邮箱地址、收件及已发邮件，再开始导入。" />
          </section>
        </div>
        <section class="card table-card">
          <div class="panel-head"><div><h2>最近迁移任务</h2></div></div>
          <div class="table-scroll"><table class="data-table"><thead><tr><th>状态</th><th>文件</th><th>来源</th><th>创建时间</th><th>完成时间</th></tr></thead><tbody><tr v-for="job in migrationJobs" :key="job.id"><td data-label="状态"><span class="pill" :class="job.report?.hasFailures ? 'amber' : statusClass(job.status)">{{ job.report?.hasFailures && job.status === 'completed' ? '有未完成项' : statusLabel(job.status) }}</span></td><td data-label="文件" class="mono">{{ job.filename }}</td><td data-label="来源">{{ job.source }}</td><td data-label="创建时间" class="muted">{{ formatDate(job.created_at) }}</td><td data-label="完成时间" class="muted">{{ job.completed_at ? formatDate(job.completed_at) : '—' }}</td></tr></tbody></table></div>
          <EmptyState v-if="!migrationJobs.length && !loading" title="还没有迁移记录" text="完成一次预检或导入后，记录会显示在这里。" />
        </section>
      </section>
    </div>
  </ConsoleFrame>

    <BaseModal v-if="selectedAllMessage" wide title="邮件详情" @close="closeAllMessage">
      <div class="admin-message-detail">
        <header class="admin-message-head">
          <div><h3>{{ selectedAllMessage.subject || '(无主题)' }}</h3></div>
          <span class="pill" :class="selectedAllMessage.folder === 'spam' ? 'amber' : selectedAllMessage.folder === 'trash' ? 'red' : 'green'">{{ folderLabel(selectedAllMessage.folder) }}</span>
        </header>
        <div class="admin-message-meta">
          <div><span>收件邮箱</span><strong>{{ selectedAllMessageMailboxAddress || '—' }}</strong></div>
          <div><span>发件人</span><strong>{{ selectedAllMessage.from_name ? selectedAllMessage.from_name + ' · ' : '' }}{{ selectedAllMessage.from_address }}</strong></div>
          <div><span>收件人</span><strong>{{ recipientsLabel(selectedAllMessage.to_addresses) }}</strong></div>
          <div><span>收件时间</span><strong>{{ formatDate(selectedAllMessage.received_at) }}</strong></div>
          <div v-if="selectedAllMessage.verification_code"><span>识别到的验证码</span><strong class="mono verification-code">{{ selectedAllMessage.verification_code }}</strong></div>
          <div v-if="Number.isFinite(selectedAllMessage.spam_score)"><span>垃圾邮件评分</span><strong>{{ selectedAllMessage.spam_score.toFixed(1) }}</strong></div>
          <div v-if="selectedAllMessage.security_tags?.length"><span>识别标签 / 原因</span><strong>{{ selectedAllMessage.security_tags.join(' · ') }}</strong></div>
          <div v-if="selectedAllMessage.auth_summary?.status"><span>安全扫描</span><strong>{{ selectedAllMessage.auth_summary.status === 'checked' ? '已完成' : selectedAllMessage.auth_summary.status === 'unavailable' ? '暂不可用' : '未配置 / 未扫描' }}<template v-if="selectedAllMessage.auth_summary.reason"> · {{ selectedAllMessage.auth_summary.reason }}</template></strong></div>
        </div>
        <MailHtmlBody v-if="selectedAllMessage.html_body" :key="selectedAllMessage.id" :html="selectedAllMessage.html_body" :text="selectedAllMessage.text_body" class="admin-message-body" />
        <pre v-else-if="selectedAllMessage.text_body" class="admin-message-body admin-message-text">{{ selectedAllMessage.text_body }}</pre>
        <p v-else class="browser-empty">这封邮件没有可显示的正文。</p>
        <div v-if="selectedAllMessage.attachments?.length" class="admin-message-attachments">
          <h4><DatabaseBackup :size="15" />附件</h4>
          <button v-for="attachment in selectedAllMessage.attachments" :key="attachment.id" class="attachment-card" type="button" @click="downloadAdminAttachment(attachment, selectedAllMessageMailboxId, selectedAllMessage.id, 'messages')">
            <Download :size="15" />
            <span><strong>{{ attachment.filename }}</strong><small>{{ bytes(attachment.size_bytes) }} · 点击下载</small></span>
          </button>
        </div>
      </div>
      <template #footer><button v-if="selectedAllMessage.folder !== 'trash'" class="btn" type="button" :disabled="Boolean(markingMessageId) || Boolean(allMailBusy)" @click="setAdminMessageSpam(selectedAllMessage.folder !== 'spam')"><LoaderCircle v-if="markingMessageId === selectedAllMessage.id" class="spin" :size="15" /><ShieldCheck v-else :size="15" />{{ selectedAllMessage.folder === 'spam' ? '标记为非垃圾邮件' : '标记为垃圾邮件' }}</button><button class="btn ghost" type="button" @click="closeAllMessage">关闭</button><button class="btn primary" type="button" :disabled="downloadingAllMail" @click="downloadAllMail(selectedAllMessage.id)"><Download :size="15" />下载 .eml</button></template>
    </BaseModal>
    <BaseModal v-if="selectedMailbox" wide title="邮箱管理" @close="closeMailboxManage">
      <div v-if="adminMailboxBusy === 'open'" class="admin-loading"><LoaderCircle class="spin" :size="18" />正在读取邮箱与邮件…</div>
      <div v-else-if="mailboxDetail" class="mailbox-admin">
        <div class="mailbox-admin-hero">
          <div class="mailbox-admin-identity">
            <span class="mailbox-admin-icon"><Mail :size="21" /></span>
            <div>

              <h3>{{ mailboxDetail.address }}</h3>
              <p>{{ mailboxDetail.owner_email || '无主 / 匿名邮箱' }} · @{{ mailboxDetail.domain }}</p>
            </div>
          </div>
          <div class="mailbox-admin-badges">
            <span class="pill" :class="mailboxDetail.disabled || mailboxDetail.can_receive === false ? 'red' : 'green'">{{ mailboxDetail.disabled ? '已停用' : mailboxDetail.can_receive === false ? '禁止收信' : '收信正常' }}</span>
            <span class="pill" :class="mailboxDetail.can_send === false ? 'red' : 'green'">{{ mailboxDetail.can_send === false ? '禁止发信' : '允许发信' }}</span>
            <span class="pill">{{ mailboxDetail.permanent ? '永久邮箱' : '限期邮箱' }}</span>
          </div>
        </div>

        <div class="mailbox-admin-stats">
          <div><span>收件</span><strong>{{ mailboxDetail.message_count || 0 }}</strong><small>{{ mailboxDetail.unread_count || 0 }} 封未读</small></div>
          <div><span>发件</span><strong>{{ mailboxDetail.sent_count || 0 }}</strong><small>含草稿与失败记录</small></div>
          <div><span>别名</span><strong>{{ mailboxDetail.alias_count || 0 }}</strong><small>额外收件地址</small></div>
          <div><span>Telegram</span><strong>{{ mailboxDetail.telegram_link_count || 0 }}</strong><small>已绑定通知</small></div>
        </div>

        <section class="mailbox-admin-settings">
          <div class="section-title-row"><div><h3>访问、有效期与收发权限</h3></div><ShieldCheck :size="18" /></div>
          <div class="form-grid mailbox-access-fields">
            <label class="field"><span>邮箱标签</span><input v-model.trim="mailboxDraft.label" class="input" maxlength="80" placeholder="例如：工作、注册验证"></label>
            <label class="field"><span>重新设置访问密码</span><input v-model="mailboxDraft.password" class="input" type="password" minlength="4" maxlength="128" autocomplete="new-password" placeholder="留空则不修改"><small>重置后该邮箱的现有登录会话会立即失效。</small></label>
          </div>
          <div class="mailbox-policy-grid">
            <label class="toggle-row compact"><span><strong>停用邮箱</strong><small>停用后停止收信、登录与发信。</small></span><input v-model="mailboxDraft.disabled" type="checkbox" class="switch"></label>
            <label class="toggle-row compact"><span><strong>允许收信</strong><small>关闭后停止接收新邮件，历史邮件仍可阅读。</small></span><input v-model="mailboxDraft.canReceive" type="checkbox" class="switch"></label>
            <label class="toggle-row compact"><span><strong>允许发信</strong><small>关闭后仍可收信和阅读历史邮件。</small></span><input v-model="mailboxDraft.canSend" type="checkbox" class="switch"></label>
            <label class="toggle-row compact"><span><strong>永久邮箱</strong><small>不设置自动到期时间，可由用户或管理员随时调整。</small></span><input v-model="mailboxDraft.permanent" type="checkbox" class="switch"></label>
          </div>
          <label v-if="!mailboxDraft.permanent" class="field mailbox-expiry"><span>到期时间</span><input v-model="mailboxDraft.expiresAt" class="input" type="datetime-local" required><small>到期后邮箱不再收信。修改有效期会注销该邮箱的现有登录会话。</small></label>
        </section>

        <section class="mailbox-admin-settings mailbox-bind-panel">
          <div class="section-title-row"><div><h3>Telegram 绑定</h3></div><Bot :size="18" /></div>
          <p v-if="!canGenerateAdminBindCode" class="muted">邮箱停用、过期或域名未启用时，无法生成绑定码。</p>
          <template v-else>
            <p class="muted">绑定码 10 分钟内有效，限用一次。持有码的 Telegram 账户可接收此邮箱通知和访问邮件，请勿公开分享。</p>
            <div v-if="adminBindCode" class="mailbox-bind-code" aria-live="polite">
              <code>/bind {{ adminBindCode.code }}</code>
              <div class="btn-row">
                <button class="btn sm" type="button" @click="copy(adminBindCode.code, '绑定码')"><Copy :size="14" />复制绑定码</button>
                <button class="btn sm" type="button" @click="copy(`/bind ${adminBindCode.code}`, '绑定命令')"><Copy :size="14" />复制命令</button>
              </div>
            </div>
            <button v-else class="btn sm" type="button" :disabled="adminBindBusy || adminMailboxBusy === 'save'" @click="generateAdminBindCode"><LoaderCircle v-if="adminBindBusy" class="spin" :size="14" /><KeyRound v-else :size="14" />生成绑定码</button>
          </template>
        </section>

        <div class="mailbox-browser">
          <section class="mailbox-browser-list">
            <div class="panel-head"><div><h3>收件箱浏览</h3></div><Inbox :size="17" /></div>
            <div class="mailbox-folder-tabs">
              <button v-for="folder in [{ id: 'inbox', label: '收件箱' }, { id: 'spam', label: '垃圾邮件' }, { id: 'trash', label: '回收站' }, { id: 'starred', label: '星标' }]" :key="folder.id" type="button" :class="{ active: mailboxFolder === folder.id }" @click="loadAdminMailboxMessages(folder.id)">{{ folder.label }}</button>
            </div>
            <div v-if="adminMailboxBusy === 'messages'" class="browser-loading"><LoaderCircle class="spin" :size="16" />读取邮件…</div>
            <div v-else-if="mailboxMessages.length" class="admin-mail-list">
              <button v-for="item in mailboxMessages" :key="item.id" type="button" :class="{ active: selectedAdminMessageKind === 'mail' && selectedAdminMessage?.id === item.id, unread: item.is_unread }" @click="openAdminMessage(item, 'mail')">
                <span class="admin-mail-row-top"><strong>{{ item.from_name || item.from_address }}</strong><time>{{ formatDate(item.received_at) }}</time></span>
                <span class="admin-mail-subject">{{ item.subject || '(无主题)' }}</span>
                <span class="admin-mail-preview">{{ item.preview || '无正文摘要' }}</span>
                <span class="admin-mail-badges"><b v-if="item.verification_code" class="pill green">验证码 {{ item.verification_code }}</b><b v-if="item.attachment_count" class="pill">{{ item.attachment_count }} 个附件</b></span>
              </button>
            </div>
            <EmptyState v-else title="这个分类没有邮件" text="切换分类，或等待新邮件到达。" />

            <div class="panel-head sent-heading"><div><h3>发件记录</h3></div><Send :size="17" /></div>
            <div v-if="mailboxSent.length" class="admin-sent-list">
              <button v-for="item in mailboxSent" :key="item.id" type="button" :class="{ active: selectedAdminMessageKind === 'sent' && selectedAdminMessage?.id === item.id }" @click="openAdminMessage(item, 'sent')">
                <span class="admin-mail-row-top"><strong>致 {{ recipientsLabel(item.to_addresses) }}</strong><time>{{ formatDate(item.sent_at || item.created_at) }}</time></span>
                <span class="admin-mail-subject">{{ item.subject || '(无主题)' }}</span>
                <span class="admin-mail-badges"><b class="pill" :class="statusClass(item.status)">{{ statusLabel(item.status) }}</b><b v-if="item.attachment_count" class="pill">{{ item.attachment_count }} 个附件</b></span>
              </button>
            </div>
            <p v-else class="browser-empty">暂无发件记录</p>
          </section>

          <section class="mailbox-browser-detail">
            <template v-if="selectedAdminMessage">
              <header class="admin-message-head">
                <div><span class="muted small">{{ selectedAdminMessageKind === 'sent' ? '发件详情' : '收件详情' }}</span><h3>{{ selectedAdminMessage.subject || '(无主题)' }}</h3></div>
                <button class="icon-button" type="button" title="关闭邮件详情" @click="closeAdminMessage"><X :size="16" /></button>
              </header>
              <div class="admin-message-meta">
                <div><span>发件人</span><strong>{{ selectedAdminMessage.from_name ? selectedAdminMessage.from_name + ' · ' : '' }}{{ selectedAdminMessage.from_address }}</strong></div>
                <div><span>收件人</span><strong>{{ recipientsLabel(selectedAdminMessage.to_addresses) }}</strong></div>
                <div><span>{{ selectedAdminMessageKind === 'sent' ? '创建时间' : '收件时间' }}</span><strong>{{ formatDate(selectedAdminMessage.sent_at || selectedAdminMessage.received_at || selectedAdminMessage.created_at) }}</strong></div>
                <div v-if="selectedAdminMessage.verification_code"><span>识别到的验证码</span><strong class="mono verification-code">{{ selectedAdminMessage.verification_code }}</strong></div>
                <div v-if="selectedAdminMessageKind === 'sent'"><span>投递状态</span><strong>{{ statusLabel(selectedAdminMessage.queue_status || selectedAdminMessage.status) }}</strong></div>
              </div>
              <div v-if="selectedAdminMessage.last_error" class="alert danger"><CircleAlert :size="16" /><span>{{ selectedAdminMessage.last_error }}</span></div>
              <MailHtmlBody v-if="selectedAdminMessage.html_body" :key="selectedAdminMessage.id" :html="selectedAdminMessage.html_body" :text="selectedAdminMessage.text_body" class="admin-message-body" />
              <pre v-else-if="selectedAdminMessage.text_body" class="admin-message-body admin-message-text">{{ selectedAdminMessage.text_body }}</pre>
              <p v-else class="browser-empty">这封邮件没有可显示的正文。</p>
              <div v-if="selectedAdminMessage.attachments?.length" class="admin-message-attachments">
                <h4><DatabaseBackup :size="15" />附件</h4>
                <button v-for="attachment in selectedAdminMessage.attachments" :key="attachment.id" class="attachment-card" type="button" @click="downloadAdminAttachment(attachment)">
                  <Download :size="15" />
                  <span><strong>{{ attachment.filename }}</strong><small>{{ bytes(attachment.size_bytes) }} · 点击下载</small></span>
                </button>
              </div>
            </template>
            <div v-else class="browser-placeholder">
              <span><MailOpen :size="25" /></span>
              <strong>选择一封邮件查看详情</strong>
              <p>管理员可以查看正文、验证码与附件。远程图片仍会被安全策略阻止。</p>
            </div>
          </section>
        </div>
      </div>
      <template #footer>
        <button class="btn ghost" type="button" @click="closeMailboxManage">关闭</button>
        <button class="btn primary" type="button" :disabled="!mailboxDetail || adminMailboxBusy === 'save'" @click="saveMailboxSettings"><LoaderCircle v-if="adminMailboxBusy === 'save'" class="spin" :size="15" /><Save v-else :size="15" />保存邮箱设置</button>
      </template>
    </BaseModal>

    <BaseModal v-if="createKind" :title="createKind === 'user' ? '创建用户' : '创建邮箱'" :closeable="!createBusy" @close="closeCreate">
      <div v-if="createdMailbox" class="form-stack">
        <p>邮箱 <strong>{{ createdMailbox.address }}</strong> 已创建。请妥善保存初始密码，关闭后不会再次显示。</p>
        <label class="field"><span>初始密码</span><input class="input mono" :value="createdMailbox.password" readonly autocomplete="off"></label>
      </div>
      <form v-else id="admin-create-record" class="form-stack" @submit.prevent="submitCreate">
        <p v-if="!createDomains.length" class="alert warn">请先在「域名与 DNS」启用一个邮箱域名。</p>
        <template v-if="createKind === 'user'">
          <p class="muted">同时创建同地址的永久邮箱，继承默认收发权限。用户通过「账户登录」即可使用该邮箱，不受开放注册开关影响。</p>
          <div class="form-grid">
            <label class="field"><span>用户名</span><input v-model.trim="createDraft.prefix" class="input mono" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9._\-]{0,63}" placeholder="例如 alice" required></label>
            <label class="field">
              <span>邮箱域名</span>
              <WrappingSelect :text="createDraft.domain || '选择启用的域名'">
                <ThemedSelect v-model="createDraft.domain" required aria-label="邮箱域名">
                  <option value="" disabled>选择启用的域名</option>
                  <option v-for="name in createDomains" :key="name" :value="name">{{ name }}</option>
                </ThemedSelect>
              </WrappingSelect>
            </label>
          </div>
          <p v-if="createDraft.prefix && createDraft.domain" class="user-mailbox-preview muted">账户和邮箱地址：<code>{{ createDraft.prefix.toLowerCase() }}@{{ createDraft.domain }}</code></p>
          <label class="field"><span>显示名称（可选）</span><input v-model.trim="createDraft.displayName" class="input" maxlength="80"></label>
          <label class="field"><span>初始密码</span><input v-model="createDraft.password" class="input" type="password" autocomplete="new-password" minlength="10" maxlength="256" placeholder="至少 10 位" required></label>
        </template>
        <template v-else>
          <div class="form-grid">
            <label class="field"><span>邮箱前缀</span><input v-model.trim="createDraft.prefix" class="input mono" maxlength="64" placeholder="example" required><small>以字母或数字开头，允许点、下划线和短横线。</small></label>
            <label class="field">
              <span>邮箱域名</span>
              <WrappingSelect :text="createDraft.domain || '选择启用的域名'">
                <ThemedSelect v-model="createDraft.domain" required aria-label="邮箱域名">
                  <option value="" disabled>选择启用的域名</option>
                  <option v-for="name in createDomains" :key="name" :value="name">{{ name }}</option>
                </ThemedSelect>
              </WrappingSelect>
            </label>
          </div>
          <label class="field"><span>所有者的登录邮箱（可选）</span><input v-model.trim="createDraft.ownerEmail" class="input" type="email" maxlength="254"><small>留空可创建独立邮箱，使用邮箱地址和邮箱密码登录。</small></label>
          <label class="field"><span>备注（可选）</span><input v-model.trim="createDraft.label" class="input" maxlength="80"></label>
          <label class="toggle-row"><span><strong>永久邮箱</strong><small>关闭时按下方有效期到期。</small></span><input v-model="createDraft.permanent" type="checkbox" class="switch"></label>
          <label v-if="!createDraft.permanent" class="field"><span>有效期（小时）</span><input v-model.number="createDraft.ttlHours" class="input" type="number" min="1" max="720" required></label>
          <label class="field"><span>初始密码（可选）</span><input v-model="createDraft.password" class="input" type="password" autocomplete="new-password" minlength="4" maxlength="128" placeholder="留空则随机生成"><small>收发权限继承本站默认设置，创建后可单独调整。</small></label>
        </template>
      </form>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="createBusy" @click="closeCreate">{{ createdMailbox ? '完成' : '取消' }}</button>
        <button v-if="createdMailbox" class="btn primary" type="button" @click="copy(createdMailbox.password, '初始密码')"><Copy :size="15" />复制密码</button>
        <button v-else class="btn primary" type="submit" form="admin-create-record" :disabled="createBusy || !createDomains.length"><LoaderCircle v-if="createBusy" class="spin" :size="15" />{{ createBusy ? '创建中…' : '确认创建' }}</button>
      </template>
    </BaseModal>

    <BaseModal v-if="selectedUser" title="编辑用户" @close="selectedUser = null">
      <div class="form-stack">
        <div class="user-modal-head"><span class="monogram">{{ (selectedUser.display_name || selectedUser.email || 'U').slice(0, 1).toUpperCase() }}</span><div><strong>{{ selectedUser.email }}</strong><small>{{ selectedUser.id }}</small></div></div>
        <label class="field"><span>显示名称</span><input v-model.trim="userDraft.displayName" class="input" maxlength="80"></label>
        <div class="form-grid"><label class="field"><span>角色</span><ThemedSelect v-model="userDraft.role" class="select"><option value="user">用户</option><option value="admin">管理员</option></ThemedSelect></label><label class="field"><span>状态</span><ThemedSelect v-model="userDraft.status" class="select"><option value="active">启用</option><option value="disabled">停用</option></ThemedSelect></label></div>
        <label class="field"><span>重置密码</span><input v-model="userDraft.password" class="input" type="password" minlength="10" autocomplete="new-password" placeholder="留空则不修改，至少 10 位"><small>修改账户密码或停用账户会撤销账户会话和 API Key。邮箱密码及邮箱专用会话独立管理；如需阻止访问，请同时停用对应邮箱。</small></label>
      </div>
      <template #footer><button class="btn ghost" type="button" @click="selectedUser = null">取消</button><button class="btn primary" type="button" :disabled="busy === 'user'" @click="saveUser"><LoaderCircle v-if="busy === 'user'" class="spin" :size="15" />保存用户</button></template>
    </BaseModal>

    <BaseModal v-if="restoreTarget" title="恢复数据库备份" :closeable="busy !== 'restore'" @close="closeRestore">
      <div class="form-stack">
        <div class="alert danger backup-restore-alert"><CircleAlert :size="18" /><span><strong>恢复会覆盖当前数据库，所有登录会话、API Key 和 Telegram 绑定将失效。</strong><br>目标：{{ restoreTarget.file?.name || restoreTarget.filename }}<br>导入前会自动创建本地安全快照，快照失败会中止恢复。<br>恢复完成后建议重启 <code>tempmail-app</code>。</span></div>
        <p v-if="restoreTarget.kind === 'upload'" class="muted">仅支持由相同 MASTER_KEY 签名的 Temp Mail V2 .tmbackup 文件。大文件上传期间请保持页面打开。</p>
        <label class="field"><span>备份密码</span><input v-model="restorePassword" class="input" type="password" autocomplete="current-password" placeholder="原备份密码或安全快照密码"><small>此密码也用于加密恢复前的安全快照。未加密备份如已配置备份加密可留空。恢复后需重新登录、签发 API Key 并绑定 Telegram。</small></label>
      </div>
      <template #footer><button class="btn ghost" type="button" :disabled="busy === 'restore'" @click="closeRestore">取消</button><button class="btn danger" type="button" :disabled="busy === 'restore'" @click="executeRestore"><LoaderCircle v-if="busy === 'restore'" class="spin" :size="15" /><RotateCcw v-else :size="15" />{{ busy === 'restore' ? '正在恢复…' : '确认覆盖并恢复' }}</button></template>
    </BaseModal>

    <ConfirmDialog v-if="confirmAction" :title="confirmAction.title" :message="confirmAction.message" :confirm-text="confirmAction.confirmText" danger :busy="busy === 'confirm'" @close="confirmAction = null" @confirm="executeConfirm" />
</template>

<style scoped>
.hero-actions, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.version-pill { font-size: var(--font-control); color: var(--muted); margin-right: 6px; }
.admin-loading { display: flex; align-items: center; gap: 9px; padding: 10px 0; color: var(--muted); }
.admin-content { min-width: 0; }
.stat-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--panel-gap); align-items: start; }
.stat-card { padding: 16px var(--panel-padding); display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 4px 10px; }
.stat-card.alert { border: 1px solid var(--coral); background: var(--coral-soft); }
.stat-card.alert :is(.stat-icon, strong) { color: var(--coral); }
.stat-card > span { color: var(--ink-soft); font-size: var(--font-label); font-weight: 500; }
.stat-card > strong { color: var(--primary); grid-column: 1 / -1; font-size: clamp(26px, 2.3vw, 36px); font-weight: 700; line-height: 1.3; font-variant-numeric: tabular-nums; }
.stat-card > small { grid-column: 1 / -1; color: var(--muted); font-size: var(--font-control); }
.stat-icon { grid-column: 2; grid-row: 1; display: grid; color: var(--muted); }
.overview-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr); gap: 16px; align-items: stretch; }
.overview-side { display: grid; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto 1fr; gap: 16px; min-width: 0; }
.overview-side > .card { padding: 16px var(--panel-padding); }
.attention-hint { margin: 14px 0; color: var(--muted); font-size: var(--font-control); }
.attention-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 15px 0; border: 0; border-bottom: 1px solid var(--line-soft); background: transparent; text-align: left; font-size: var(--font-control); }
.attention-row:last-child { border-bottom: 0; }
.attention-row > span { display: flex; align-items: center; gap: 10px; min-width: 0; }
.attention-row:hover { color: var(--primary); }
.attention-row:focus-visible { outline-offset: 2px; border-radius: var(--radius-sm); }
.attention-warning { color: var(--coral); }
.panel-head { align-items: flex-start; gap: 14px; }
.panel-head > svg { flex: none; margin-top: 5px; color: var(--primary); }
.panel-head > div { min-width: 0; }
.inline-form .btn, .all-mail-filter-actions .btn, .catchall-controls .btn { min-height: 46px; }
.panel-head h2 { margin: 0; font-size: 20px; line-height: 1.5; }
.panel-head p { margin: 5px 0 0; color: var(--muted); font-size: var(--font-control); }
.admin-panel-head { align-items: center; flex-wrap: wrap; }
.queue-control { border-left: 3px solid var(--primary); }
.queue-control > div { flex: 1; }
.queue-control > .btn { flex: none; }
.overview-grid .panel-head { padding: 0 0 14px; align-items: center; }
.overview-grid .panel-head svg { margin-top: 0; }
.audit-row:first-child { border-top: 0; }
.audit-row { display: grid; grid-template-columns: 10px minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 11px 0; border-top: 1px solid var(--line-soft); }
.audit-row small { display: block; margin-top: 2px; color: var(--muted); font-size: var(--font-caption); overflow-wrap: anywhere; }
.audit-row time { color: var(--faint); font-size: var(--font-caption); white-space: nowrap; }
.audit-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--primary); box-shadow: 0 0 0 4px var(--primary-soft); }
.quick-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin-top: 15px; }
.quick-action { display: flex; align-items: flex-start; gap: 10px; padding: 13px; border: 1px solid var(--line-soft); border-radius: 9px; background: var(--surface-2); color: var(--ink); text-align: left; cursor: pointer; }
.quick-action:hover { border-color: var(--primary); background: var(--primary-soft); }
.quick-action > svg { flex: 0 0 auto; margin-top: 2px; color: var(--primary); }
.quick-action strong, .quick-action small { display: block; }
.quick-action strong { font-size: var(--font-control); }
.quick-action small { margin-top: 3px; color: var(--muted); font-size: var(--font-caption); line-height: 1.45; }
.admin-note { display: flex; gap: 9px; align-items: flex-start; margin-top: 14px; padding: 10px 12px; border-radius: 8px; background: var(--blue-soft); color: var(--ink-soft); }
.admin-note svg { flex: 0 0 auto; margin-top: 2px; color: var(--blue); }
.admin-note p { margin: 0; font-size: var(--font-control); line-height: 1.6; }
.search-form, .inline-form { display: flex; align-items: center; gap: 7px; }
.search-form :is(.input, .btn) { box-sizing: border-box; height: 40px; min-height: 40px; }
.search-form .input { width: min(260px, 38vw); }
.inline-form .input { width: min(250px, 34vw); }
.inline-form .select { flex: 0 0 136px; }
.inline-form .btn { flex: 0 0 auto; white-space: nowrap; }
.table-card { padding: 0; overflow: hidden; }
.table-scroll { width: 100%; overflow-x: auto; }
.table-scroll .data-table { font-size: var(--font-control); }
.data-table th { padding: 12px; font-size: var(--font-caption); letter-spacing: normal; font-weight: 600; }
.data-table td { overflow-wrap: anywhere; line-height: 1.55; }
.data-table:has(.action-cell) th:last-child { text-align: right; }
.data-table td.action-cell { text-align: right; }
.action-cell .actions { flex-wrap: nowrap; justify-content: flex-end; white-space: nowrap; }
.action-cell .actions .btn { white-space: nowrap; }
.data-table .stack-tight { min-width: 172px; }
.data-table .attempts, .data-table td .pill { white-space: nowrap; }
@container workspace (width > 740px) {
  .data-table { border-collapse: separate; border-spacing: 0; }
  .data-table td.action-cell { width: 1%; }
  .data-table:has(.action-cell) th:last-child, .data-table td.action-cell { position: sticky; right: 0; z-index: 1; }
  .data-table td.action-cell { background: var(--surface); }
  .data-table tr:hover td.action-cell { background: var(--surface-2); }
  .data-table td, .data-table th { padding-inline: 10px; }
  .data-table .mail-address-cell { min-width: 130px; }
  .data-table .mail-subject-cell { min-width: 210px; }
  .data-table .error-cell { min-width: 120px; max-width: 165px; }
  .data-table .all-mail-time { white-space: normal; }
}
.data-table .muted { font-size: var(--font-caption); }
.identity-cell { display: flex; align-items: center; gap: 9px; min-width: 170px; }
.identity-cell > span:last-child { min-width: 0; }
.identity-cell strong, .identity-cell small { display: block; overflow-wrap: anywhere; }
.identity-cell small { margin-top: 2px; color: var(--muted); font-size: var(--font-caption); }
.monogram { flex: 0 0 auto; width: 30px; height: 30px; display: grid; place-items: center; border: 1px solid var(--line); border-radius: 50%; background: var(--surface-2); color: var(--primary); font-size: 14px; }
.monogram.danger { color: var(--coral); background: var(--coral-soft, color-mix(in srgb, var(--coral) 10%, var(--surface))); }

.trash-reason { display: block; margin-top: 3px; color: var(--muted); font-size: var(--font-caption); white-space: nowrap; }
.pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 12px; padding: 12px 16px; border-top: 1px solid var(--line); background: var(--surface-2); color: var(--muted); font-size: var(--font-control); }
.pager .btn { display: inline-flex; align-items: center; gap: 3px; }
.domain-card { padding: 0; overflow: hidden; }
.domain-summary { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 16px 18px; }
.domain-title { display: flex; align-items: center; gap: 11px; min-width: 0; }
.domain-title > div { min-width: 0; }
.domain-title strong { display: block; margin-bottom: 5px; font-size: 20px; font-weight: 700; overflow-wrap: anywhere; }
.domain-icon { flex: 0 0 auto; width: 38px; height: 38px; display: grid; place-items: center; border-radius: 10px; background: var(--primary-soft); color: var(--primary); }
.domain-details { padding: 18px; border-top: 1px solid var(--line); background: var(--surface-2); }
.catchall-panel { margin-bottom: 18px; padding: 15px; display: grid; gap: 12px; border: 1px solid color-mix(in srgb, var(--primary) 28%, var(--line)); border-radius: 10px; background: var(--surface); }
.catchall-panel h3 { margin: 3px 0 0; font-size: 19px; font-weight: 700; }
.catchall-panel p { margin: 4px 0 0; color: var(--muted); font-size: var(--font-caption); line-height: 1.6; }
.catchall-controls { display: flex; align-items: center; gap: 8px; }
.catchall-controls .catchall-picker { width: min(420px, 100%); }
.catchall-loading { display: flex; align-items: center; gap: 7px; color: var(--muted); font-size: var(--font-caption); }
.catchall-empty { color: var(--amber); font-size: var(--font-caption); }
.section-title-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; margin-bottom: 12px; }
.section-title-row h3 { margin: 2px 0 0; font-size: 18px; font-weight: 700; }
.dns-list { display: grid; gap: 7px; }
.dns-row { display: grid; grid-template-columns: 74px minmax(100px, .7fr) minmax(240px, 2fr) 36px; align-items: center; gap: 10px; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); }
.dns-type { justify-self: start; padding: 4px 7px; border-radius: 5px; background: var(--ink); color: var(--surface); font: 10px/1.4 "Cascadia Code", Consolas, monospace; }
.dns-name small, .dns-value small { display: block; margin-bottom: 3px; color: var(--faint); font-size: var(--font-caption); text-transform: uppercase; letter-spacing: .08em; }
.dns-row code { font-family: "Cascadia Code", Consolas, monospace; font-size: var(--font-caption); overflow-wrap: anywhere; }
.dns-note { display: block; margin-top: 3px; color: var(--amber); font-size: var(--font-caption); }
.alert code { font-family: "Cascadia Code", Consolas, monospace; }
.stack-tight { display: grid; gap: 2px; }
.subject-cell { min-width: 150px; max-width: 260px; overflow-wrap: anywhere; }
.error-cell { max-width: 240px; color: var(--coral); font-size: var(--font-caption); overflow-wrap: anywhere; }
.ghost-danger { color: var(--coral); }
.danger-hover:hover { color: var(--coral); border-color: var(--coral); }
.audit-table-card { overflow: hidden; }
.audit-event-list { display: grid; }
.audit-event { display: grid; grid-template-columns: 34px minmax(0, 1fr) auto; align-items: center; gap: 11px; padding: 12px 15px; border-bottom: 1px solid var(--line-soft); }
.audit-event:last-child { border-bottom: 0; }
.audit-event-icon { width: 30px; height: 30px; display: grid; place-items: center; border-radius: 50%; background: var(--surface-2); color: var(--muted); }
.audit-event-main strong { font: 11px/1.4 "Cascadia Code", Consolas, monospace; }
.audit-event-main p { margin: 2px 0 0; color: var(--muted); font-size: var(--font-caption); overflow-wrap: anywhere; }
.audit-event-meta { display: grid; justify-items: end; gap: 3px; color: var(--faint); font-size: var(--font-caption); }
.audit-event-meta code { font-family: "Cascadia Code", Consolas, monospace; }
.settings-grid, .backup-layout, .telegram-layout, .migration-layout { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: start; }
.settings-card, .command-card, .report-card { min-width: 0; padding: 0; display: flex; flex-direction: column; align-self: start; overflow: hidden; }
/* Paired panels share their row height, including when hints or reports grow. */
.settings-grid > .settings-card,
.telegram-layout > .card,
.migration-layout > .card { align-self: stretch; }
.settings-card-wide { grid-column: 1 / -1; }
.quota-fields { grid-template-columns: repeat(3, minmax(0, 1fr)); }
/* The two backup groups share a heading and five rows. Let wrapped hints size
   the corresponding row on both sides, without fixing the height of a card. */
@supports (grid-template-rows: subgrid) {
  @container workspace (min-width: 880px) {
    .backup-layout > .settings-card {
      display: grid;
      grid-row: span 6;
      grid-template-rows: subgrid;
      grid-template-columns: minmax(0, 1fr);
      row-gap: 0;
      align-self: stretch;
    }
    .backup-layout .settings-card > .form-stack {
      grid-row: span 5;
      grid-template-rows: subgrid;
      align-items: start;
    }
    .backup-layout .form-stack > .toggle-row { align-self: stretch; }
    .backup-layout .form-stack > .actions { align-self: end; }
  }
}
.backup-vault, .migration-hero { padding: 20px; align-self: start; }
.overview-grid > .card, .empty-card { padding: 16px var(--panel-padding); }
.admin-content > .stack > .card.panel-head { padding: 16px var(--panel-padding); }
.table-card > .panel-head { padding: 16px var(--panel-padding); border-bottom: 1px solid var(--line-soft); }
.settings-actions { grid-column: 1 / -1; display: flex; justify-content: flex-end; }
.form-stack { min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; margin-top: 16px; }
.settings-card > .form-stack { margin-top: 0; padding: var(--panel-padding); align-content: start; }
.ai-disclosure { font-size: var(--font-control); overflow-wrap: anywhere; }
.ai-disclosure p { margin: 0; }
.ai-disclosure p + p { margin-top: 8px; }
.backup-schedule-fields { align-items: start; row-gap: 7px; }
.backup-schedule-fields .field { min-width: 0; }
.backup-schedule-fields .input, .backup-schedule-fields .select { height: var(--control-height); min-width: 0; }
.backup-schedule-fields .select { background-position: calc(100% - 16px) 50%, calc(100% - 11px) 50%; }
.backup-retention-note { grid-column: 1 / -1; color: var(--muted); font-size: var(--font-control); line-height: 1.55; }
@media (max-width: 740px) {
  .backup-schedule-fields { grid-template-columns: minmax(0, 1fr); }
  .backup-schedule-fields .field + .field { margin-top: 7px; }
  .backup-retention-note { grid-column: 1; }
}
.field { display: grid; gap: 6px; color: var(--ink-soft); font-size: var(--font-control); }
.field > span { display: flex; align-items: center; gap: 7px; font-weight: 600; }
.field small { color: var(--muted); font-size: var(--font-caption); line-height: 1.5; }
/* Share the label and control baselines when help text or labels wrap. */
@supports (grid-template-rows: subgrid) {
  @media (min-width: 901px) {
    .form-stack .form-grid:has(> .field:nth-child(2):last-child) > .field,
    .form-stack .quota-fields > .field {
      grid-row: span 3;
      grid-template-rows: subgrid;
      align-self: stretch;
      row-gap: var(--space-2);
    }
  }
}
.toggle-row { display: flex; align-items: center; justify-content: space-between; gap: 20px; padding: 11px 0; border-top: 1px solid var(--line-soft); border-bottom: 1px solid var(--line-soft); }
.toggle-row strong, .toggle-row small { display: block; }
.toggle-row strong { font-size: var(--font-control); }
.toggle-row small { margin-top: 2px; color: var(--muted); font-size: var(--font-caption); line-height: 1.5; }
.switch { width: 38px; height: 21px; flex: 0 0 auto; appearance: none; border: 1px solid var(--line); border-radius: 999px; background: var(--surface-3); cursor: pointer; transition: .2s ease; }
.switch::after { content: ""; display: block; width: 15px; height: 15px; margin: 2px; border-radius: 50%; background: var(--surface); box-shadow: 0 1px 4px rgba(0,0,0,.18); transition: .2s ease; }
.switch:checked { border-color: var(--primary); background: var(--primary); }
.switch:checked::after { transform: translateX(17px); }
.command-list { display: grid; margin-top: 0; padding: 0 20px; border-top: 1px solid var(--line-soft); }
.command-list > div { display: grid; grid-template-columns: minmax(150px, .8fr) 1fr; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
.command-list code { color: var(--primary); font: 13px/1.55 "Cascadia Code", Consolas, monospace; overflow-wrap: anywhere; }
.command-list span { color: var(--muted); font-size: var(--font-control); }
.command-card .admin-note { margin: 14px 20px 20px; }
.backup-warning, .backup-restore-alert { display: grid; grid-template-columns: 20px minmax(0, 1fr); align-items: start; gap: 10px; line-height: 1.65; }
.backup-warning svg, .backup-restore-alert svg { margin-top: 2px; }
.backup-warning > span, .backup-restore-alert > span { min-width: 0; overflow-wrap: anywhere; }
.backup-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0; padding: 18px 20px 20px; }
.backup-columns > div { min-width: 0; padding-right: 22px; }
.backup-columns > div + div { padding-right: 0; padding-left: 22px; border-left: 1px solid var(--line-soft); }
.backup-list { display: grid; border-top: 1px solid var(--line-soft); }
.backup-panel-head { flex-wrap: wrap; gap: 12px; }
.backup-list-toolbar { min-height: 46px; justify-content: space-between; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--line-soft); }
.backup-list-toolbar label { display: flex; align-items: center; gap: 8px; }
.backup-item { display: grid; grid-template-columns: 20px minmax(0, 1fr) auto; align-items: center; gap: 9px; padding: 10px 0; border-bottom: 1px solid var(--line-soft); }
.backup-item strong, .backup-item small { display: block; }
.backup-item strong { font: 13px/1.45 "Cascadia Code", Consolas, monospace; overflow-wrap: anywhere; }
.backup-item small { margin-top: 3px; color: var(--muted); font-size: var(--font-control); }
.upload-btn { cursor: pointer; }
.migration-hero { display: flex; align-items: center; justify-content: space-between; gap: 20px; border-left: 3px solid var(--primary); }
.migration-hero h2 { margin: 3px 0 7px; font-size: 27px; font-weight: 700; }
.migration-hero p { max-width: 820px; margin: 0; color: var(--muted); font-size: var(--font-control); }
.migration-guide p { margin: 0; }
.migration-guide p + p { margin-top: 4px; }
.migration-logos { display: flex; align-items: center; gap: 10px; color: var(--primary); }
.migration-logos span { width: 48px; height: 48px; display: grid; place-items: center; border: 1px solid var(--line); border-radius: 12px; background: var(--surface-2); }
.file-drop { display: grid; place-items: center; gap: 5px; padding: 30px 16px; border: 1px dashed var(--line); border-radius: 10px; background: var(--surface-2); color: var(--muted); text-align: center; cursor: pointer; }
.file-drop:hover { border-color: var(--primary); background: var(--primary-soft); }
.file-drop svg { color: var(--primary); }
.file-drop strong { color: var(--ink); font-size: var(--font-control); }
.file-drop span { font-size: var(--font-caption); }
.report-summary { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 14px 20px 0; }
.report-summary > div { padding: 10px; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--surface-2); }
.report-summary span, .report-summary strong { display: block; }
.report-summary span { color: var(--muted); font-size: var(--font-caption); }
.report-summary strong { margin-top: 3px; font-size: var(--font-control); overflow-wrap: anywhere; }
.migration-counts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 10px 20px 16px; }
.migration-counts > div { padding: 10px; border-bottom: 2px solid var(--primary); background: var(--surface-2); }
.migration-counts span, .migration-counts strong, .migration-counts small { display: block; }
.migration-counts span { color: var(--muted); font-size: var(--font-caption); }
.migration-counts strong { font-size: 24px; font-weight: 700; }
.migration-counts small { color: var(--faint); font-size: var(--font-caption); }
.report-list { margin: 14px 20px 0; }
.report-card > .report-list:last-child { margin-bottom: 20px; }
.report-card > .empty-state { margin: 14px 20px 20px; min-height: 250px; }
.report-list h3 { margin: 0 0 7px; font-size: 16px; font-weight: 700; }
.report-list p { display: flex; gap: 7px; margin: 5px 0; color: var(--amber); font-size: var(--font-caption); line-height: 1.5; }
.report-list p svg { flex: 0 0 auto; margin-top: 1px; }
.report-list.errors p { color: var(--coral); }
.audit-tools { display: grid; justify-items: end; gap: 8px; }
.audit-prune .input { width: 92px; }
.settings-card .alert:has(> svg) { display: flex; align-items: flex-start; gap: 8px; }
.settings-card .alert svg { flex: 0 0 auto; margin-top: 2px; }
.mailbox-admin { display: grid; gap: 16px; }
.mailbox-admin-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding-bottom: 15px; border-bottom: 1px solid var(--line); }
.mailbox-admin-identity { min-width: 0; display: flex; align-items: center; gap: 12px; }
.mailbox-admin-icon { flex: 0 0 auto; width: 46px; height: 46px; display: grid; place-items: center; border-radius: 12px; color: var(--primary); background: var(--primary-soft); }
.mailbox-admin-identity h3 { margin: 3px 0 4px; font-size: 25px; font-weight: 700; overflow-wrap: anywhere; }
.mailbox-admin-identity p { margin: 0; color: var(--muted); font-size: var(--font-caption); overflow-wrap: anywhere; }
.mailbox-admin-badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 5px; }
.mailbox-admin-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.mailbox-admin-stats > div { padding: 11px 12px; border: 1px solid var(--line-soft); border-radius: 9px; background: var(--surface-2); }
.mailbox-admin-stats span, .mailbox-admin-stats strong, .mailbox-admin-stats small { display: block; }
.mailbox-admin-stats span { color: var(--muted); font-size: var(--font-caption); }
.mailbox-admin-stats strong { margin: 2px 0; font-size: 24px; font-weight: 700; }
.mailbox-admin-stats small { color: var(--faint); font-size: var(--font-caption); }
.mailbox-admin-settings { padding: 15px; border: 1px solid var(--line); border-radius: 11px; background: var(--surface-2); }
.mailbox-access-fields { align-items: start; }
.mailbox-access-fields .field > :first-child { line-height: 1.5; }
.mailbox-policy-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; margin-top: 12px; }
.mailbox-policy-grid .toggle-row.compact { align-items: start; gap: 10px; padding: 11px; border: 1px solid var(--line-soft); border-radius: 8px; background: var(--surface); }
.mailbox-policy-grid .switch { flex: 0 0 auto; margin: 0; }
.mailbox-expiry { max-width: 360px; margin-top: 12px; }
.mailbox-bind-panel p { margin: 0 0 10px; }
.mailbox-bind-code { display: flex; align-items: center; flex-wrap: wrap; gap: 9px 15px; }
.mailbox-bind-code > code { padding: 7px 10px; border-radius: 6px; background: var(--primary-soft); color: var(--primary); user-select: all; }
.user-mailbox-preview { margin: 0; overflow-wrap: anywhere; }
.mailbox-browser { display: grid; grid-template-columns: minmax(260px, .8fr) minmax(0, 1.2fr); gap: 12px; min-height: 430px; }
.mailbox-browser-list, .mailbox-browser-detail { min-width: 0; border: 1px solid var(--line); border-radius: 11px; background: var(--surface); overflow: hidden; }
.mailbox-browser-list { display: flex; flex-direction: column; }
.mailbox-browser-list > .panel-head, .admin-message-head { padding: 13px 14px; }
.mailbox-browser-list .panel-head h3, .admin-message-head h3 { margin: 2px 0 0; font-size: 19px; font-weight: 700; }
.mailbox-folder-tabs { display: flex; flex-wrap: wrap; gap: 4px; padding: 9px 10px; overflow-x: auto; border-bottom: 1px solid var(--line-soft); background: var(--surface-2); }
.mailbox-folder-tabs button { flex: 0 0 auto; padding: 5px 8px; border: 0; border-radius: 5px; background: transparent; color: var(--muted); font-size: var(--font-caption); }
.mailbox-folder-tabs button.active { color: var(--primary); background: var(--surface); box-shadow: var(--shadow-tight); }
.browser-loading { min-height: 160px; display: flex; align-items: center; justify-content: center; gap: 7px; color: var(--muted); font-size: var(--font-caption); }
.admin-mail-list, .admin-sent-list { max-height: 255px; overflow: auto; }
.admin-mail-list button, .admin-sent-list button { width: 100%; padding: 10px 12px; display: grid; gap: 4px; border: 0; border-bottom: 1px solid var(--line-soft); background: transparent; color: var(--ink); text-align: left; }
.admin-mail-list button:hover, .admin-sent-list button:hover { background: var(--surface-2); }
.admin-mail-list button.active, .admin-sent-list button.active { background: var(--primary-soft); box-shadow: inset 3px 0 var(--primary); }
.admin-mail-list button.unread .admin-mail-subject { font-weight: 800; }
.admin-mail-row-top { min-width: 0; display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.admin-mail-row-top strong { min-width: 0; overflow: hidden; color: var(--ink-soft); font-size: var(--font-caption); white-space: nowrap; text-overflow: ellipsis; }
.admin-mail-row-top time { flex: 0 0 auto; color: var(--faint); font-size: var(--font-caption); }
.admin-mail-subject { overflow: hidden; font-size: var(--font-control); white-space: nowrap; text-overflow: ellipsis; }
.admin-mail-preview { overflow: hidden; color: var(--muted); font-size: var(--font-caption); white-space: nowrap; text-overflow: ellipsis; }
.admin-mail-badges { display: flex; flex-wrap: wrap; gap: 4px; }
.sent-heading { margin-top: auto; border-top: 1px solid var(--line); }
.browser-empty { margin: 0; padding: 16px; color: var(--muted); font-size: var(--font-caption); }
.mailbox-browser-detail { max-height: 620px; overflow: auto; }
.admin-message-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; border-bottom: 1px solid var(--line); }
.admin-message-head > div { min-width: 0; }
.admin-message-head h3 { overflow-wrap: anywhere; }
.admin-message-meta { display: grid; gap: 0; padding: 4px 14px; border-bottom: 1px solid var(--line-soft); background: var(--surface-2); }
.admin-message-meta > div { padding: 8px 0; display: grid; grid-template-columns: 92px minmax(0, 1fr); gap: 10px; border-bottom: 1px solid var(--line-soft); }
.admin-message-meta > div:last-child { border-bottom: 0; }
.admin-message-meta span { color: var(--muted); font-size: var(--font-caption); }
.admin-message-meta strong { min-width: 0; font-size: var(--font-caption); overflow-wrap: anywhere; }
.verification-code { color: var(--primary); letter-spacing: .08em; }
.all-mail-refresh { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; flex-shrink: 0; }
.all-mail-refresh label { display: inline-flex; align-items: center; gap: 6px; font-size: var(--font-control); white-space: nowrap; }
.all-mail-refresh small { color: var(--muted); font-size: var(--font-control); }
.all-mail-filter-card { padding: 18px; }
.all-mail-filters { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; align-items: end; }
.all-mail-keyword { grid-column: span 2; }
.all-mail-filter-actions { display: flex; align-items: center; gap: 8px; min-height: 38px; }
.mail-folder-tabs { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--line-soft); }
.mail-folder-tabs button { display: inline-flex; align-items: center; gap: 5px; padding: 7px 11px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface); color: var(--ink-soft); font-size: var(--font-control); font-weight: 700; cursor: pointer; }
.mail-folder-tabs button:hover { border-color: color-mix(in srgb, var(--primary) 45%, var(--line)); color: var(--primary); }
.mail-folder-tabs button.active { border-color: var(--primary); background: var(--primary-soft); color: var(--primary); }
.all-mail-table { min-width: 1120px; }
.all-mail-time { white-space: nowrap; }
.check-cell { width: 42px; text-align: center !important; }
.row-check { width: 15px; height: 15px; margin: 0; accent-color: var(--primary); cursor: pointer; }
.bulk-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; padding: 12px 16px; border-bottom: 1px solid var(--line); background: var(--primary-soft); }
.bulk-toolbar strong { color: var(--primary); font-size: var(--font-control); }
.bulk-toolbar > span { color: var(--ink-soft); font-size: var(--font-control); }
.bulk-toolbar .actions { margin-left: auto; display: flex; flex-wrap: wrap; gap: 7px; }
.mail-address-cell, .mail-subject-cell { min-width: 0; }
.mail-address-cell { max-width: 230px; }
.mail-subject-cell { min-width: 260px; max-width: 400px; }
.mail-address-cell strong, .mail-address-cell small, .mail-subject-cell strong, .mail-subject-cell small { display: block; overflow-wrap: anywhere; }
.mail-address-cell small, .mail-subject-cell small { margin-top: 2px; color: var(--muted); font-size: var(--font-caption); }
.mail-subject-cell small { display: -webkit-box; overflow: hidden; line-height: 1.5; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.admin-message-detail { border: 1px solid var(--line); border-radius: 11px; overflow: hidden; }
.admin-message-detail .alert, .mailbox-browser-detail > .alert { margin: 12px 14px; }
.admin-message-body { margin: 0; padding: 16px 14px; color: var(--ink-soft); font-size: var(--font-control); line-height: 1.7; overflow-wrap: anywhere; }
.admin-message-text { white-space: pre-wrap; font-family: inherit; }
.admin-message-attachments { padding: 0 14px 16px; }
.admin-message-attachments h4 { margin: 0 0 8px; display: flex; align-items: center; gap: 6px; font-size: var(--font-caption); }
.admin-message-attachments .attachment-card { width: 100%; margin-top: 6px; }
.browser-placeholder { min-height: 430px; padding: 30px; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; color: var(--muted); }
.browser-placeholder > span { width: 54px; height: 54px; margin-bottom: 12px; display: grid; place-items: center; border-radius: 50%; color: var(--primary); background: var(--primary-soft); }
.browser-placeholder strong { color: var(--ink); font-size: var(--font-control); }
.browser-placeholder p { max-width: 280px; margin: 6px 0 0; font-size: var(--font-caption); line-height: 1.6; }
.user-modal-head { display: flex; align-items: center; gap: 10px; padding-bottom: 12px; border-bottom: 1px solid var(--line-soft); }
.user-modal-head strong, .user-modal-head small { display: block; overflow-wrap: anywhere; }
.user-modal-head small { margin-top: 3px; color: var(--muted); font: 9px/1.4 "Cascadia Code", Consolas, monospace; }
.spin { animation: spin .75s linear infinite; }
@container workspace (width < 880px) {
  .settings-grid, .backup-layout, .telegram-layout, .migration-layout { grid-template-columns: 1fr; }
  .all-mail-filters { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .all-mail-keyword { grid-column: auto; }
  .all-mail-filter-actions { grid-column: 1 / -1; justify-content: flex-end; }
}
@media (max-width: 485px) {
  .version-pill { display: none; }
  .hero-actions .btn { padding-inline: 9px; }
}
@container workspace (max-width: 740px) {
  .quota-fields { grid-template-columns: minmax(0, 1fr); }
  .panel-head { flex-wrap: wrap; }
  .domain-summary, .admin-panel-head, .migration-hero { align-items: flex-start; flex-direction: column; }
  .overview-grid, .backup-columns { grid-template-columns: 1fr; }
  .backup-columns { padding: 16px 18px 18px; }
  .backup-columns > div, .backup-columns > div + div { padding: 0; border-left: 0; }
  .backup-columns > div + div { margin-top: 18px; padding-top: 18px; border-top: 1px solid var(--line-soft); }
  .search-form, .inline-form { min-width: 0; flex-wrap: wrap; width: 100%; }
  .search-form .input, .inline-form .input, .inline-form .select { width: 100%; flex-basis: 100%; }
  .inline-form .btn, .queue-control > .btn { width: 100%; }
  .audit-tools { width: 100%; justify-items: stretch; }
  .audit-prune .input { width: 100%; flex-basis: 100%; }
  .dns-row { grid-template-columns: 65px 1fr 36px; }
  .dns-value { grid-column: 2 / 3; }
  .dns-row > .icon-button { grid-column: 3; grid-row: 1 / span 2; }
}
@media (max-width: 800px) {
  .mailbox-admin-hero { flex-direction: column; }
  .mailbox-admin-badges { justify-content: flex-start; }
  .mailbox-policy-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .mailbox-browser { grid-template-columns: 1fr; }
  .mailbox-browser-detail, .browser-placeholder { min-height: 320px; }
}
@container workspace (max-width: 560px) {
  .backup-vault, .migration-hero, .overview-grid > .card, .empty-card, .admin-content > .stack > .card.panel-head, .all-mail-filter-card { padding: 16px; }
  .settings-card > .form-stack { padding: 16px; }
  .command-list { padding: 0 16px; }
  .command-card .admin-note { margin: 14px 16px 16px; }
  .report-summary, .migration-counts, .report-list { margin-left: 16px; margin-right: 16px; }
  .report-card > .empty-state { margin: 14px 16px 16px; }
  .all-mail-filters { grid-template-columns: 1fr; }
  .all-mail-filter-actions { justify-content: stretch; }
  .all-mail-filter-actions .btn { flex: 1; justify-content: center; }
  .table-card > .panel-head { padding: 15px 16px; }
  .quick-grid, .report-summary, .migration-counts { grid-template-columns: 1fr; }
}
@media (max-width: 560px) {
  .mailbox-admin-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .mailbox-policy-grid { grid-template-columns: 1fr; }
  .mailbox-admin-identity { align-items: flex-start; }
  .mailbox-admin-identity h3 { font-size: 21px; }
  .admin-message-meta > div { grid-template-columns: 1fr; gap: 3px; }
  .form-grid { grid-template-columns: 1fr; }
}
@container workspace (max-width: 560px) {
  .domain-details { padding: 13px; }
  .catchall-controls { align-items: stretch; flex-direction: column; }
  .catchall-controls .catchall-picker { width: 100%; }
  .section-title-row { align-items: flex-start; flex-direction: column; }
  .dns-row { grid-template-columns: 58px 1fr; }
  .dns-row > .icon-button { grid-column: 2; grid-row: auto; justify-self: start; }
  .audit-event { grid-template-columns: 30px minmax(0, 1fr); }
  .audit-event-meta { grid-column: 2; justify-items: start; }
  .command-list > div { grid-template-columns: 1fr; gap: 3px; }
  .backup-item { grid-template-columns: 20px minmax(0, 1fr); }
  .backup-item > .actions { grid-column: 2; }
}
@container workspace (max-width: 740px) {
  .data-table, .data-table tbody, .data-table tr { display: block; }
  .table-scroll .data-table { min-width: 0; }
  .data-table thead { display: none; }
  .all-mail-table thead { display: block; background: var(--surface-2); }
  .all-mail-table th:not(.check-cell) { display: none; }
  .all-mail-table th.check-cell { display: flex; width: 100%; align-items: center; gap: 10px; padding: 14px 16px; }
  .all-mail-table th.check-cell::after { content: '全选当前页'; }
  .data-table tbody tr { padding: 10px 16px; border-bottom: 1px solid var(--line); }
  .data-table tbody tr:last-child { border-bottom: 0; }
  .data-table tbody td { display: grid; grid-template-columns: 76px minmax(0, 1fr); align-items: start; gap: 10px; padding: 6px 0; width: 100%; max-width: none; border: 0; text-align: left; font-size: var(--font-control); }
  .data-table tbody td::before { content: attr(data-label); color: var(--muted); font-size: var(--font-caption); }
  .data-table td > * { min-width: 0; max-width: 100%; }
  .data-table td :is(.pill,.row-check) { justify-self: start; align-self: center; }
  .data-table tbody td.action-cell { display: block; width: 100%; }
  .data-table td.action-cell::before { content: none; }
  .action-cell .actions { flex-wrap: wrap; }
  .data-table .stack-tight, .identity-cell { min-width: 0; }
  .data-table .identity-cell .monogram { display: none; }
  .admin-panel-head .actions, .admin-panel-head .btn-row { flex-wrap: wrap; }
}
@container workspace (max-width: 560px) {
  .stat-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .stat-card { padding: 14px; gap: 4px; }
  .stat-card > small { font-size: var(--font-caption); }
  .panel-head { flex-wrap: wrap; }
  .pager { gap: 8px; justify-content: space-between; padding: 12px; }
  .pager .btn { padding-inline: 8px; }
}
</style>
