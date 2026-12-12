<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Archive, ArrowLeft, Check, ChevronLeft, ChevronRight, CircleAlert, Clock3, Copy,
  Download, ExternalLink, FileText, Inbox, Link2, LoaderCircle, Mail, MailOpen, Plus, RefreshCw,
  Reply, Search, Send, Settings2, ShieldAlert, Sparkles, Star, Trash2,
  WandSparkles
} from 'lucide-vue-next';
import ComposeModal from '../components/ComposeModal.vue';
import BaseModal from '../components/BaseModal.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import EmptyState from '../components/EmptyState.vue';
import MailboxClaimForm from '../components/MailboxClaimForm.vue';
import MailHtmlBody from '../components/MailHtmlBody.vue';
import { api, downloadBlob } from '../lib/api.js';
import { appState, loadAppState } from '../lib/store.js';
import { toast, toastError } from '../lib/toast.js';
import { bytes, formatDate, formatRecipients, relativeTime } from '../lib/format.js';

const route = useRoute();
const router = useRouter();
const folders = [
  { id: 'inbox', label: '收件箱', icon: Inbox },
  { id: 'starred', label: '星标', icon: Star },
  { id: 'sent', label: '已发送', icon: Send },
  { id: 'draft', label: '草稿箱', icon: FileText },
  { id: 'spam', label: '垃圾邮件', icon: ShieldAlert },
  { id: 'trash', label: '回收站', icon: Trash2 }
];
const activeFolder = ref('inbox');
const messages = ref([]);
const messageList = ref(null);
const selected = ref(null);
const selectedKind = ref('mail');
const downloadingMail = ref(false);
const selectedIds = ref([]);
const total = ref(0);
const page = ref(1);
const pageSizes = [10, 30, 100];
const pageSize = ref(30);
const search = ref('');
const appliedSearch = ref('');
const loading = ref(false);
const refreshing = ref(false);
const busy = ref('');
const errorText = ref('');
const compose = ref(null);
const credentials = ref(null);
const confirmAction = ref(null);
const showCreate = ref(false);
const showClaim = ref(false);
const claimBusy = ref(false);
const domains = ref([]);
const createBusy = ref(false);
let timer;
let requestSerial = 0;
let detailSerial = 0;

const form = reactive({ prefix: '', domain: '', ttlHours: 24, permanent: false, password: '', label: '' });
const mailboxes = computed(() => appState.mailboxes || []);
const activeMailbox = computed(() => mailboxes.value.find((box) => box.id === route.params.mailboxId) || mailboxes.value[0] || null);
const isSentFolder = computed(() => ['sent', 'draft'].includes(activeFolder.value));
const isDraftFolder = computed(() => activeFolder.value === 'draft');
const canModify = computed(() => Boolean(
  activeMailbox.value &&
  !activeMailbox.value.disabled &&
  activeMailbox.value.permission !== 'read'
));
const canReceive = computed(() => canModify.value && activeMailbox.value?.can_receive !== false);
const canSend = computed(() => canModify.value && activeMailbox.value?.can_send !== false);
const canClaimMailbox = computed(() => Boolean(appState.session?.userId));
const canCreateMailbox = computed(() => Boolean(appState.session?.userId || !appState.session?.mailboxId));
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)));
const allChecked = computed(() => messages.value.length > 0 && selectedIds.value.length === messages.value.length);
const currentFolder = computed(() => folders.find((item) => item.id === activeFolder.value));
const recipientLabel = computed(() => formatRecipients(selected.value?.to_addresses, { includeNames: true }) || activeMailbox.value?.address || '—');
const ccLabel = computed(() => formatRecipients(selected.value?.cc_addresses, { includeNames: true }));
const emptyCopy = computed(() => {
  if (!activeMailbox.value && canClaimMailbox.value) return { title: '还没有邮箱', text: '在左侧新建邮箱，或绑定一个已有的邮箱。' };
  if (appliedSearch.value) return { title: '没有匹配的邮件', text: '换个关键词试试，或清空搜索条件。' };
  if (!canReceive.value && ['inbox', 'starred'].includes(activeFolder.value)) return { title: '该邮箱已关闭收信', text: '历史邮件仍可阅读；如需接收新邮件，请联系管理员重新开启收信权限。' };
  if (activeFolder.value === 'draft') return { title: '草稿箱是空的', text: '写一半的邮件可以先保存草稿，稍后继续。' };
  if (activeFolder.value === 'sent') return { title: '还没有发件记录', text: '发送第一封邮件后，会在这里看到投递状态。' };
  return { title: `没有${currentFolder.value?.label || '邮件'}`, text: activeFolder.value === 'inbox' ? '新邮件到达后会自动出现在这里。' : '这里暂时没有内容。' };
});

function statusLabel(status) {
  return ({ queued: '排队中', sending: '投递中', sent: '已发出', failed: '失败', retry: '等待重试', draft: '草稿' })[status] || status || '未知';
}
function shortAddress(value) {
  if (!value) return '';
  return String(value).length > 28 ? `${String(value).slice(0, 25)}…` : String(value);
}
async function copy(value, label = '内容') {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(String(value));
    toast(`${label}已复制`);
  } catch { toast('浏览器不允许自动复制，请手动选择文本', 'error'); }
}
async function loadMailboxes() {
  await loadAppState(true);
  if (!activeMailbox.value) return;
  if (!route.params.mailboxId) await router.replace(`/mail/${activeMailbox.value.id}`);
}
async function loadMessages({ silent = false, autoOpen = false, resetScroll = false } = {}) {
  const mailboxId = activeMailbox.value?.id;
  const folder = activeFolder.value;
  const size = pageSize.value;
  const keyword = appliedSearch.value;
  const serial = ++requestSerial;
  const isCurrent = () => serial === requestSerial && mailboxId === activeMailbox.value?.id;
  if (!mailboxId) {
    messages.value = [];
    total.value = 0;
    loading.value = false;
    refreshing.value = false;
    return;
  }
  refreshing.value = silent;
  loading.value = !silent;
  errorText.value = '';
  let loaded = false;
  try {
    const collection = isSentFolder.value ? 'sent' : 'messages';
    const fetchPage = (number) => {
      const params = new URLSearchParams({ folder, page: String(number), limit: String(size) });
      if (keyword) params.set('search', keyword);
      return api(`/api/${mailboxId}/${collection}?${params}`);
    };
    let requestedPage = page.value;
    let data = await fetchPage(requestedPage);
    if (!isCurrent()) return;
    let lastPage = Math.max(1, Math.ceil(data.total / size));
    while (requestedPage > lastPage) {
      requestedPage = lastPage;
      data = await fetchPage(requestedPage);
      if (!isCurrent()) return;
      lastPage = Math.max(1, Math.ceil(data.total / size));
      resetScroll = true;
    }
    if (requestedPage !== page.value) closeDetail();
    page.value = requestedPage;
    messages.value = data.items;
    total.value = data.total;
    const visibleIds = new Set(messages.value.map((item) => item.id));
    selectedIds.value = silent ? selectedIds.value.filter((id) => visibleIds.has(id)) : [];
    if (resetScroll && messageList.value) messageList.value.scrollTop = 0;
    loaded = true;
  } catch (error) {
    if (isCurrent()) {
      errorText.value = error.message;
      toastError(error);
    }
  } finally {
    if (isCurrent()) {
      loading.value = false;
      refreshing.value = false;
    }
  }
  const autoTarget = messages.value[0];
  if (loaded && autoOpen && autoTarget && !isDraftFolder.value && window.matchMedia('(min-width: 901px)').matches) {
    await openMessage(autoTarget);
  }
}
async function switchFolder(id) {
  activeFolder.value = id;
  await openListPage(1, { resetTotal: true });
}
async function switchMailbox(id) {
  if (id === activeMailbox.value?.id) return;
  closeDetail();
  selectedIds.value = [];
  await router.push(`/mail/${id}`);
}
async function openMessage(item) {
  const box = activeMailbox.value;
  if (!box) return;
  const serial = ++detailSerial;
  const folder = activeFolder.value;
  const kind = isSentFolder.value ? 'sent' : 'mail';
  const path = `/api/${box.id}/${kind === 'sent' ? 'sent' : 'messages'}/${item.id}`;
  const isCurrent = () => serial === detailSerial && activeMailbox.value?.id === box.id && activeFolder.value === folder;
  try {
    const detail = await api(path);
    if (!isCurrent()) return;
    selectedKind.value = kind;
    selected.value = detail;
    if (kind === 'sent' && item.status === 'draft' && canSend.value) {
      compose.value = { mode: 'draft', draft: detail };
    } else if (kind === 'mail' && item.is_unread && canModify.value) {
      await api(path, { method: 'PATCH', body: { isUnread: false } });
      if (item.is_unread) {
        item.is_unread = false;
        if (box.unread > 0) box.unread -= 1;
      }
    }
  } catch (error) { if (isCurrent()) toastError(error); }
}
function closeDetail() {
  detailSerial++;
  selected.value = null;
}
async function patchMessage(body, quiet = false) {
  if (!canModify.value || !selected.value || selectedKind.value !== 'mail') return;
  busy.value = 'message-action';
  try {
    await api(`/api/${activeMailbox.value.id}/messages/${selected.value.id}`, { method: 'PATCH', body });
    Object.assign(selected.value, body);
    await loadMessages({ silent: true });
    if (!quiet) toast('邮件状态已更新');
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function toggleStar(item) {
  if (!canModify.value) return;
  try {
    const next = !item.is_starred;
    await api(`/api/${activeMailbox.value.id}/messages/${item.id}`, { method: 'PATCH', body: { isStarred: next } });
    item.is_starred = next;
    if (selected.value?.id === item.id) selected.value.is_starred = next;
  } catch (error) { toastError(error); }
}
async function moveMessage(folder) {
  if (!canModify.value || !selected.value || selectedKind.value !== 'mail') return;
  try {
    await api(`/api/${activeMailbox.value.id}/messages/${selected.value.id}`, { method: 'PATCH', body: { folder } });
    toast(folder === 'trash' ? '邮件已移入回收站' : '邮件已移入垃圾邮件');
    closeDetail();
    await loadMessages({ silent: true });
  } catch (error) { toastError(error); }
}
function askDelete() {
  if (!canModify.value || !selected.value) return;
  confirmAction.value = {
    title: activeFolder.value === 'trash' ? '永久删除邮件？' : '移入回收站？',
    message: activeFolder.value === 'trash' ? '永久删除后无法恢复，附件也会一并消失。' : '你可以稍后从回收站恢复或永久删除。',
    confirmText: activeFolder.value === 'trash' ? '永久删除' : '移入回收站',
    danger: true,
    run: async () => {
      const path = `/api/${activeMailbox.value.id}/messages/${selected.value.id}${activeFolder.value === 'trash' ? '?permanent=true' : ''}`;
      await api(path, { method: 'DELETE' });
      closeDetail();
      toast(activeFolder.value === 'trash' ? '邮件已永久删除' : '邮件已移入回收站');
      await loadMessages({ silent: true });
    }
  };
}
function toggleSelect(id) {
  if (!canModify.value) return;
  selectedIds.value = selectedIds.value.includes(id) ? selectedIds.value.filter((x) => x !== id) : [...selectedIds.value, id];
}
function toggleAll() {
  if (!canModify.value) return;
  selectedIds.value = allChecked.value ? [] : messages.value.map((item) => item.id);
}
async function bulk(action) {
  if (!canModify.value || !selectedIds.value.length) return;
  busy.value = 'bulk';
  try {
    await api(`/api/${activeMailbox.value.id}/messages/bulk`, { method: 'POST', body: { ids: selectedIds.value, action } });
    toast({ read: '已标记为已读', unread: '已标记为未读', trash: '已移入回收站', spam: '已标记为垃圾邮件', delete: '邮件已永久删除' }[action]);
    selectedIds.value = [];
    closeDetail();
    await loadMessages({ silent: true });
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function openListPage(next, { resetTotal = false } = {}) {
  closeDetail();
  selectedIds.value = [];
  messages.value = [];
  page.value = next;
  if (resetTotal) total.value = 0;
  await loadMessages({ autoOpen: true, resetScroll: true });
}
function searchNow() {
  appliedSearch.value = search.value.trim();
  return openListPage(1, { resetTotal: true });
}
function changePage(next) {
  if (loading.value || next < 1 || next > totalPages.value || next === page.value) return;
  return openListPage(next);
}
function changePageSize(size) {
  if (size === pageSize.value || !pageSizes.includes(size)) return;
  pageSize.value = size;
  return openListPage(1);
}
async function resend() {
  if (!canSend.value || !selected.value) return;
  busy.value = 'resend';
  try {
    await api(`/api/${activeMailbox.value.id}/sent/${selected.value.id}/resend`, { method: 'POST', body: {} });
    toast('邮件已重新进入发件队列');
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function deleteDraft() {
  if (!canModify.value || !selected.value) return;
  try {
    await api(`/api/${activeMailbox.value.id}/drafts/${selected.value.id}`, { method: 'DELETE' });
    toast('草稿已删除');
    closeDetail();
    await loadMessages({ silent: true });
  } catch (error) { toastError(error); }
}
async function openCreate() {
  if (!canCreateMailbox.value) return;
  showCreate.value = true;
  if (!domains.value.length) {
    try { domains.value = await api('/api/mailboxes/domains/public'); } catch (error) { toastError(error); }
  }
  if (!form.domain && domains.value.length) form.domain = domains.value[0];
}
function openClaim() {
  if (canClaimMailbox.value) showClaim.value = true;
}
async function mailboxClaimed(mailbox) {
  showClaim.value = false;
  if (!canClaimMailbox.value || !mailboxes.value.some((box) => box.id === mailbox.id)) return;
  appliedSearch.value = '';
  search.value = '';
  activeFolder.value = 'inbox';
  try { await router.push(`/mail/${mailbox.id}`); }
  catch (error) { toastError(error); }
}
async function createMailbox() {
  createBusy.value = true;
  try {
    const body = {
      prefix: form.prefix,
      domain: form.domain,
      password: form.password || undefined
    };
    if (form.permanent) body.permanent = true;
    else body.ttlHours = Number(form.ttlHours);
    const data = await api('/api/auth/temp', { method: 'POST', body });
    if (data.csrf) localStorage.setItem('tm_csrf', data.csrf);
    credentials.value = { ...data.mailbox, password: data.password };
    showCreate.value = false;
    Object.assign(form, { prefix: '', domain: domains.value[0] || '', ttlHours: 24, permanent: false, password: '', label: '' });
    await loadMailboxes();
    await switchFolder('inbox');
  } catch (error) { toastError(error); }
  finally { createBusy.value = false; }
}
async function continueAfterCreate() {
  const box = credentials.value;
  credentials.value = null;
  await loadAppState(true);
  const found = appState.mailboxes.find((item) => item.id === box.id);
  if (found) await router.push(`/mail/${found.id}`);
}
async function downloadSelectedMail() {
  const id = selected.value?.id;
  const mailboxId = activeMailbox.value?.id;
  if (!id || !mailboxId || downloadingMail.value) return;
  downloadingMail.value = true;
  try {
    const collection = selectedKind.value === 'sent' ? 'sent' : 'messages';
    await downloadBlob(`/api/${mailboxId}/${collection}/${id}/download`, `mail-${id}.eml`);
  } catch (error) { toastError(error); }
  finally { downloadingMail.value = false; }
}

async function downloadAttachment(attachment) {
  try {
    const collection = selectedKind.value === 'sent' ? 'sent-attachments' : 'attachments';
    const response = await fetch(`/api/${activeMailbox.value.id}/${collection}/${attachment.id}`, { credentials: 'include' });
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
function composeSent() {
  compose.value = null;
  loadMessages({ silent: true });
}
function composeSaved() {
  compose.value = null;
  if (activeFolder.value === 'draft') loadMessages({ silent: true });
}
function openReply() { if (canSend.value && selected.value) compose.value = { mode: 'reply', source: selected.value }; }
function openForward() { if (canSend.value && selected.value) compose.value = { mode: 'forward', source: selected.value }; }
function openNew() { if (canSend.value && activeMailbox.value) compose.value = { mode: 'new' }; }
async function runConfirm() {
  const action = confirmAction.value;
  if (!action) return;
  busy.value = 'confirm';
  try {
    await action.run();
    confirmAction.value = null;
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
watch(() => route.params.mailboxId, async () => {
  if (!route.params.mailboxId && activeMailbox.value) await router.replace(`/mail/${activeMailbox.value.id}`);
  else await openListPage(1, { resetTotal: true });
});
watch(search, () => { if (!search.value && appliedSearch.value) searchNow(); });
onMounted(async () => {
  await loadMailboxes();
  await loadMessages({ autoOpen: true });
  timer = window.setInterval(() => {
    if (page.value === 1 && !loading.value && !refreshing.value && !selectedIds.value.length && !document.hidden
      && ['inbox', 'starred', 'spam', 'trash'].includes(activeFolder.value)) loadMessages({ silent: true });
  }, 30000);
});
onBeforeUnmount(() => { window.clearInterval(timer); requestSerial++; detailSerial++; });
</script>
<template>
  <div class="mail-shell reader-active">
    <aside class="mail-sidebar">
      <div class="sidebar-heading">
        <div><span class="eyebrow">MAILBOXES</span><h1>邮局工作台</h1></div>
        <button v-if="canCreateMailbox" class="icon-button" type="button" aria-label="新建邮箱" @click="openCreate"><Plus :size="17" /></button>
      </div>

      <div class="mailbox-stack">
        <button v-for="box in mailboxes" :key="box.id" class="mailbox-item" :class="{ active: box.id === activeMailbox?.id }" type="button" @click="switchMailbox(box.id)">
          <span class="mailbox-avatar">{{ (box.label || box.address || 'M').slice(0, 1).toUpperCase() }}</span>
          <span class="mailbox-copy"><strong>{{ box.label || shortAddress(box.address) }}</strong><small>{{ box.label ? shortAddress(box.address) : (box.expires_at ? `到期 ${formatDate(box.expires_at)}` : '永久有效') }}</small></span>
          <b v-if="box.unread" class="unread-count">{{ box.unread }}</b>
        </button>
        <button v-if="!mailboxes.length && canCreateMailbox" class="mailbox-empty" type="button" @click="openCreate">
          <Sparkles :size="17" /><span>创建第一个邮箱</span>
        </button>
      </div>
      <button v-if="canClaimMailbox" class="btn sm sidebar-claim" type="button" @click="openClaim"><Link2 :size="14" />绑定邮箱</button>

      <nav class="folder-nav" aria-label="邮件分类">
        <button v-for="folder in folders" :key="folder.id" :class="{ active: activeFolder === folder.id }" type="button" @click="switchFolder(folder.id)">
          <component :is="folder.icon" :size="16" />
          <span>{{ folder.label }}</span>
          <b v-if="folder.id === 'inbox' && activeMailbox?.unread">{{ activeMailbox.unread }}</b>
        </button>
      </nav>

      <div class="sidebar-foot">
        <RouterLink to="/settings" class="sidebar-link"><Settings2 :size="15" />邮箱与账户设置</RouterLink>
        <div v-if="activeMailbox" class="usage-note">
          <Clock3 :size="14" />
          <span>{{ activeMailbox?.expires_at ? `此邮箱将于 ${formatDate(activeMailbox.expires_at)} 到期` : '永久邮箱，不会自动到期' }}</span>
        </div>
        <button v-if="canCreateMailbox" class="btn primary create-wide" type="button" @click="openCreate"><WandSparkles :size="15" />新建邮箱</button>
      </div>
    </aside>

    <section class="message-panel" :class="{ 'reader-open': selected }">
      <header class="message-toolbar">
        <button class="icon-button mobile-back" type="button" aria-label="返回邮箱列表" @click="router.back()"><ArrowLeft :size="17" /></button>
        <div class="toolbar-title">
          <span class="eyebrow">{{ activeFolder === 'sent' ? 'OUTBOUND' : activeFolder === 'draft' ? 'DRAFTS' : 'INBOX' }}</span>
          <h2>{{ currentFolder?.label }}</h2>
          <small v-if="activeMailbox" class="mono">{{ activeMailbox.address }}<span v-if="!canReceive" class="pill">禁止收信</span><span v-if="!canModify" class="pill">只读</span><span v-else-if="!canSend" class="pill">禁止发信</span></small>
        </div>
        <div class="toolbar-actions">
          <button class="icon-button" type="button" aria-label="刷新邮件" :disabled="loading" @click="loadMessages()"><RefreshCw :size="16" :class="{ spin: loading || refreshing }" /></button>
          <button v-if="canSend && !isDraftFolder" class="btn primary sm" type="button" @click="openNew"><Send :size="14" />写信</button>
        </div>
      </header>

      <div class="search-bar">
        <Search :size="15" />
        <input v-model="search" type="search" maxlength="200" :placeholder="isSentFolder ? '搜索主题、发件人或收件人…' : '搜索主题、发件人或正文摘要…'" @keydown.enter="searchNow">
        <button v-if="search" type="button" @click="search = ''">清除</button>
      </div>

      <div v-if="canModify && !isSentFolder && selectedIds.length" class="bulk-bar">
        <strong>已选择 {{ selectedIds.length }} 封</strong>
        <button type="button" @click="bulk('read')"><MailOpen :size="13" />已读</button>
        <button type="button" @click="bulk('unread')"><Mail :size="13" />未读</button>
        <button type="button" @click="bulk('spam')"><ShieldAlert :size="13" />垃圾</button>
        <button type="button" @click="bulk('trash')"><Trash2 :size="13" />删除</button>
      </div>

      <div ref="messageList" class="message-list" :class="{ busy: loading }" :aria-busy="loading">
        <div v-if="loading && !messages.length" class="list-loading"><LoaderCircle class="spin" :size="22" /><span>正在取信…</span></div>
        <div v-else-if="errorText" class="list-error"><CircleAlert :size="20" /><span>{{ errorText }}</span><button class="btn sm" @click="loadMessages({ autoOpen: !selected, resetScroll: true })">重试</button></div>
        <EmptyState v-else-if="!messages.length" :title="emptyCopy.title" :text="emptyCopy.text">
          <button v-if="activeFolder === 'inbox' && activeMailbox && canSend" class="btn primary sm" @click="openNew"><Send :size="14" />写第一封邮件</button>
        </EmptyState>
        <template v-else>
          <div v-if="!isSentFolder" class="list-head">
            <label v-if="canModify" class="check-wrap"><input type="checkbox" :checked="allChecked" @change="toggleAll"><span>全选本页</span></label>
            <span>{{ total }} 封邮件</span>
          </div>
          <article
            v-for="item in messages" :key="item.id"
            class="message-row"
            :class="{ unread: item.is_unread, active: selected?.id === item.id, checked: selectedIds.includes(item.id) }"
            @click="openMessage(item)"
          >
            <label v-if="canModify && !isSentFolder" class="row-check" @click.stop><input type="checkbox" :checked="selectedIds.includes(item.id)" @change="toggleSelect(item.id)"></label>
            <div class="message-row-main">
              <div class="message-row-top">
                <strong>{{ isSentFolder ? `致：${formatRecipients(item.to_addresses, { includeNames: true })}` : (item.from_name || item.from_address) }}</strong>
                <time>{{ formatDate(item.received_at || item.created_at) }}</time>
              </div>
              <div class="message-subject">
                <span>{{ item.subject || '(无主题)' }}</span>
                <span v-if="item.verification_code" class="code-badge">验证码</span>
                <span v-if="isSentFolder" class="status-badge" :class="`is-${item.status}`">{{ statusLabel(item.status) }}</span>
              </div>
              <p v-if="!isSentFolder">{{ item.preview || '无正文预览' }}</p>
              <div class="message-meta">
                <span v-if="!isSentFolder && item.attachment_count"><FileText :size="11" />{{ item.attachment_count }} 个附件</span>
                <span v-if="isSentFolder">{{ formatDate(item.sent_at || item.created_at) }}</span>
                <span v-if="item.error" class="danger-text">{{ item.error }}</span>
              </div>
            </div>
            <button v-if="canModify && !isSentFolder" class="star-button" :class="{ starred: item.is_starred }" type="button" :aria-label="item.is_starred ? '取消星标' : '添加星标'" @click.stop="toggleStar(item)">
              <Star :size="16" :fill="item.is_starred ? 'currentColor' : 'none'" />
            </button>
          </article>
        </template>
      </div>

      <footer v-if="activeMailbox" class="pagination">
        <label class="page-size">
          <span>每页封数</span>
          <select class="select" :value="pageSize" @change="changePageSize(Number($event.target.value))">
            <option v-for="size in pageSizes" :key="size" :value="size">{{ size }} / 页</option>
          </select>
        </label>
        <nav class="page-navigation" aria-label="邮件列表分页">
          <button class="icon-button" type="button" aria-label="上一页" :disabled="loading || page <= 1" @click="changePage(page - 1)"><ChevronLeft :size="16" /></button>
          <span aria-live="polite">{{ page }} / {{ totalPages }}</span>
          <button class="icon-button" type="button" aria-label="下一页" :disabled="loading || page >= totalPages" @click="changePage(page + 1)"><ChevronRight :size="16" /></button>
        </nav>
      </footer>
    </section>

    <section v-if="selected" class="reader-panel visible">
      <div class="reader-inner">
        <header class="reader-head">
          <div class="reader-primary-actions">
            <button class="icon-button" type="button" aria-label="关闭邮件详情" @click="closeDetail"><ArrowLeft :size="17" /></button>
            <template v-if="canSend && selectedKind === 'mail'">
              <button class="btn primary sm" type="button" @click="openReply"><Reply :size="15" />回复</button>
              <button class="btn sm" type="button" @click="openForward"><ArrowLeft :size="15" class="flip" />转发</button>
            </template>
            <button class="btn sm" type="button" title="下载邮件（.eml）" :disabled="downloadingMail" @click="downloadSelectedMail"><LoaderCircle v-if="downloadingMail" :size="14" class="spin" /><Download v-else :size="14" />下载</button>
          </div>
          <div class="reader-actions">
            <template v-if="canModify && selectedKind === 'mail'">
              <button class="icon-button" type="button" :title="selected.is_starred ? '取消星标' : '加星标'" @click="patchMessage({ isStarred: !selected.is_starred })"><Star :size="16" :fill="selected.is_starred ? 'currentColor' : 'none'" /></button>
              <button class="icon-button" type="button" title="标为未读" @click="patchMessage({ isUnread: true }); closeDetail()"><Mail :size="16" /></button>
              <button class="icon-button" type="button" title="移入垃圾邮件" @click="moveMessage('spam')"><ShieldAlert :size="16" /></button>
              <button class="icon-button danger-icon" type="button" title="删除" @click="askDelete"><Trash2 :size="16" /></button>
            </template>
            <button v-else-if="canSend && selectedKind === 'sent' && selected.status !== 'draft'" class="btn sm" type="button" :disabled="busy === 'resend'" @click="resend"><RefreshCw :size="14" />再次发送</button>
          </div>
        </header>

        <div :key="`${activeMailbox?.id}:${selectedKind}:${selected.id}`" class="reader-content">
          <span class="eyebrow">{{ selectedKind === 'sent' ? 'OUTBOUND MESSAGE' : 'RECEIVED MESSAGE' }}</span>
          <h1>{{ selected.subject || '(无主题)' }}</h1>
          <div class="reader-addresses">
            <div><span>发件人</span><strong>{{ selected.from_name ? `${selected.from_name} <${selected.from_address}>` : selected.from_address }}</strong></div>
            <div><span>收件人</span><strong>{{ recipientLabel }}</strong></div>
            <div v-if="ccLabel"><span>抄送</span><strong>{{ ccLabel }}</strong></div>
            <div><span>时间</span><strong>{{ formatDate(selected.received_at || selected.sent_at || selected.created_at) }}</strong></div>
          </div>

          <div v-if="selected.verification_code" class="code-callout">
            <div><span>自动识别到验证码</span><strong class="mono">{{ selected.verification_code }}</strong></div>
            <button class="btn primary sm" type="button" @click="copy(selected.verification_code, '验证码')"><Copy :size="14" />复制验证码</button>
          </div>
          <div v-if="selected.magic_link" class="magic-callout">
            <div><span>登录链接</span><p class="mono">{{ selected.magic_link }}</p></div>
            <button class="btn sm" type="button" @click="copy(selected.magic_link, '登录链接')"><Copy :size="14" />复制</button>
            <a class="icon-button" :href="selected.magic_link" target="_blank" rel="noopener noreferrer nofollow" aria-label="打开登录链接"><ExternalLink :size="15" /></a>
          </div>

          <div v-if="selectedKind === 'sent'" class="delivery-strip">
            <span class="status-badge" :class="`is-${selected.queue_status || selected.status}`">{{ statusLabel(selected.queue_status || selected.status) }}</span>
            <span>投递尝试 {{ selected.attempts || 0 }} 次</span>
            <span v-if="selected.last_error || selected.error" class="danger-text">{{ selected.last_error || selected.error }}</span>
          </div>

          <MailHtmlBody v-if="selected.html_body" :html="selected.html_body" :text="selected.text_body" class="mail-html" />
          <pre v-else class="mail-text">{{ selected.text_body || '这封邮件没有可显示的正文。' }}</pre>

          <div v-if="selected.attachments?.length" class="attachment-section">
            <h3><FileText :size="15" />附件</h3>
            <div class="attachment-grid">
              <button v-for="attachment in selected.attachments" :key="attachment.id" class="attachment-card" type="button" @click="downloadAttachment(attachment)">
                <FileText :size="18" /><span><strong>{{ attachment.filename }}</strong><small>{{ bytes(attachment.size_bytes) }}</small></span>
              </button>
            </div>
          </div>

          <div v-if="selected.tags?.length" class="tag-row"><span v-for="tag in selected.tags" :key="tag" class="pill">{{ tag }}</span></div>
          <div v-if="canModify && selectedKind === 'sent' && selected.status === 'draft'" class="reader-footer">
            <button v-if="canSend" class="btn primary" type="button" @click="compose = { mode: 'draft', draft: selected }">继续编辑</button>
            <button class="btn danger" type="button" @click="deleteDraft">删除草稿</button>
          </div>
        </div>
      </div>
    </section>
    <section v-else class="reader-panel reader-empty" aria-label="邮件阅读区">
      <div class="reader-empty-inner">
        <div class="empty-mail-art" aria-hidden="true"><MailOpen :size="39" /><Sparkles :size="16" /></div>
        <span class="eyebrow">YOUR NEXT LETTER</span>
        <h2>还没拆信呢</h2>
        <p>从左侧挑一封邮件，故事会在这里展开。</p>
        <small>新邮件到达时，我们会先替你打开第一封。</small>
      </div>
    </section>
  </div>

  <BaseModal v-if="showClaim && canClaimMailbox" title="绑定已有邮箱" :closeable="!claimBusy" @close="showClaim = false">
    <MailboxClaimForm @busy="claimBusy = $event" @claimed="mailboxClaimed" />
  </BaseModal>

  <div v-if="showCreate" class="modal-backdrop" @mousedown.self="showCreate = false">
    <section class="card create-card" role="dialog" aria-modal="true" aria-label="新建邮箱">
      <header class="create-head">
        <div><span class="eyebrow">NEW MAILBOX</span><h2>开一个信箱</h2><p>可按小时到期，也可创建永久邮箱；密码只展示一次。</p></div>
        <button class="icon-button" type="button" @click="showCreate = false"><Plus :size="18" class="close-rotate" /></button>
      </header>
      <form class="stack" @submit.prevent="createMailbox">
        <label class="field"><span>邮箱前缀</span><input v-model.trim="form.prefix" class="input mono" maxlength="64" placeholder="留空则随机生成"><small>仅支持字母、数字、点、下划线和短横线。</small></label>
        <div class="form-grid">
          <label class="field"><span>邮箱域名</span><select v-model="form.domain" class="select" required><option v-for="domain in domains" :key="domain" :value="domain">@{{ domain }}</option></select></label>
          <label class="field"><span>有效时长</span><select v-model="form.ttlHours" class="select" :disabled="form.permanent"><option :value="1">1 小时</option><option :value="24">24 小时</option><option :value="72">3 天</option><option :value="168">7 天</option><option :value="720">30 天</option></select></label>
        </div>
        <label class="check-line"><input v-model="form.permanent" type="checkbox"><span>创建永久邮箱，不自动到期</span></label>
        <label class="field"><span>访问密码（可选）</span><input v-model="form.password" class="input" type="password" minlength="4" maxlength="128" placeholder="留空自动生成强密码"><small>用于以后以邮箱身份登录，请与地址一起保存。</small></label>
        <div class="create-actions"><button class="btn ghost" type="button" @click="showCreate = false">取消</button><button class="btn primary" type="submit" :disabled="createBusy || !form.domain">{{ createBusy ? '正在创建…' : '立即创建' }}<Sparkles v-if="!createBusy" :size="15" /></button></div>
      </form>
    </section>
  </div>

  <div v-if="credentials" class="modal-backdrop">
    <section class="card credential-card" role="dialog" aria-modal="true" aria-label="邮箱创建成功">
      <span class="success-mark"><Check :size="24" /></span>
      <span class="eyebrow">MAILBOX READY</span>
      <h2>{{ credentials.permanent ? '永久邮箱已创建' : '临时邮箱已创建' }}</h2>
      <p>关闭后密码不会再次显示。建议现在复制到密码管理器或 Telegram 已绑定邮箱。</p>
      <button class="credential-line" type="button" @click="copy(credentials.address, '邮箱地址')"><span>邮箱地址</span><strong class="mono">{{ credentials.address }}</strong><Copy :size="15" /></button>
      <button class="credential-line" type="button" @click="copy(credentials.password, '密码')"><span>访问密码</span><strong class="mono">{{ credentials.password }}</strong><Copy :size="15" /></button>
      <div class="alert" :class="{ warn: !credentials.permanent }">{{ credentials.permanent ? '该邮箱永久有效。你可以随时在邮箱设置中调整有效期或重新设置为限期邮箱。' : '临时邮箱到期后将停止收信。若需要长期使用，请在设置中调整为永久邮箱。' }}</div>
      <button class="btn primary create-wide" type="button" @click="continueAfterCreate">进入邮箱</button>
    </section>
  </div>

  <ComposeModal v-if="compose && activeMailbox && canSend" :mailbox="activeMailbox" :mode="compose.mode" :source="compose.source" :draft="compose.draft" @close="compose = null" @sent="composeSent" @saved="composeSaved" />
  <ConfirmDialog v-if="confirmAction" :title="confirmAction.title" :message="confirmAction.message" :confirm-text="confirmAction.confirmText" :danger="confirmAction.danger" :busy="busy === 'confirm'" @close="confirmAction = null" @confirm="runConfirm" />
</template>
<style scoped>
.mail-shell { width: min(1580px, 100%); height: calc(100vh - 68px); min-height: 620px; margin: 0 auto; padding: 16px; display: grid; grid-template-columns: 245px minmax(0, 1fr); gap: 12px; overflow: hidden; }
.mail-shell.reader-active { grid-template-columns: 245px minmax(0, .9fr) minmax(0, 1.25fr); }
.mail-sidebar, .message-panel, .reader-panel { min-width: 0; min-height: 0; border: 1px solid var(--line); border-radius: 14px; background: var(--surface); overflow: hidden; }
.mail-sidebar { padding: 17px 12px; display: flex; flex-direction: column; background: color-mix(in srgb, var(--surface-2) 60%, var(--surface)); }
.sidebar-heading { padding: 0 5px 13px; display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.sidebar-heading h1 { margin: 3px 0 0; font-family: var(--serif); font-size: 23px; font-weight: 400; letter-spacing: -.03em; }
.sidebar-claim { flex: 0 0 auto; margin-top: 8px; }
.mailbox-stack { display: grid; gap: 5px; max-height: 230px; overflow: auto; }
.mailbox-item { width: 100%; padding: 8px; display: flex; align-items: center; gap: 9px; border: 1px solid transparent; border-radius: 9px; background: transparent; text-align: left; }
.mailbox-item:hover { background: var(--surface); }
.mailbox-item.active { border-color: color-mix(in srgb, var(--primary) 25%, var(--line)); background: var(--surface); box-shadow: var(--shadow-tight); }
.mailbox-avatar { width: 31px; height: 31px; flex: 0 0 auto; display: grid; place-items: center; border: 1px solid var(--line); border-radius: 8px; color: var(--primary); background: var(--primary-soft); font-family: var(--serif); font-size: 16px; }
.mailbox-copy { min-width: 0; display: grid; gap: 2px; }
.mailbox-copy strong, .mailbox-copy small { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.mailbox-copy strong { font-size: 12px; }
.mailbox-copy small { color: var(--muted); font-size: 9px; }
.unread-count, .folder-nav b { min-width: 18px; height: 18px; padding: 0 5px; margin-left: auto; display: grid; place-items: center; border-radius: 999px; color: #fff; background: var(--coral); font-size: 9px; }
.mailbox-empty { padding: 15px 10px; display: flex; align-items: center; gap: 8px; border: 1px dashed var(--line); border-radius: 9px; background: transparent; color: var(--muted); font-size: 11px; }
.folder-nav { margin-top: 15px; padding-top: 13px; border-top: 1px solid var(--line); display: grid; gap: 3px; }
.folder-nav button { width: 100%; min-height: 36px; padding: 0 10px; display: flex; align-items: center; gap: 9px; border: 0; border-radius: 8px; background: transparent; color: var(--ink-soft); font-size: 12px; text-align: left; }
.folder-nav button:hover { background: var(--surface); color: var(--ink); }
.folder-nav button.active { color: var(--primary); background: var(--primary-soft); font-weight: 700; }
.sidebar-foot { margin-top: auto; padding: 16px 4px 2px; display: grid; gap: 12px; }
.sidebar-link { display: flex; align-items: center; gap: 7px; color: var(--muted); font-size: 11px; }
.sidebar-link:hover { color: var(--primary); }
.usage-note { padding: 9px 10px; display: flex; gap: 7px; border: 1px solid var(--line-soft); border-radius: 8px; color: var(--muted); background: var(--surface); font-size: 9px; line-height: 1.45; }
.usage-note svg { flex: 0 0 auto; margin-top: 1px; }
.create-wide { width: 100%; }
.message-panel { display: flex; flex-direction: column; }
.message-toolbar { min-height: 76px; padding: 14px 16px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid var(--line); }
.toolbar-title { min-width: 0; }
.toolbar-title h2 { margin: 2px 0 0; font-family: var(--serif); font-size: 24px; font-weight: 400; line-height: 1; }
.toolbar-title small { display: block; margin-top: 5px; color: var(--muted); font-size: 9px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.toolbar-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; }
.mobile-back { display: none; }
.search-bar { height: 48px; margin: 10px 11px 6px; padding: 0 11px; display: flex; align-items: center; gap: 8px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-2); color: var(--muted); }
.search-bar input { flex: 1; min-width: 0; border: 0; outline: 0; background: transparent; color: var(--ink); font-size: 11px; }
.search-bar button { border: 0; background: none; color: var(--primary); font-size: 10px; }
.bulk-bar { min-height: 38px; margin: 2px 11px 6px; padding: 6px 9px; display: flex; align-items: center; flex-wrap: wrap; gap: 6px; border-radius: 7px; background: var(--primary-soft); font-size: 10px; }
.bulk-bar strong { margin-right: auto; color: var(--primary); }
.bulk-bar button { padding: 4px 7px; display: inline-flex; align-items: center; gap: 3px; border: 1px solid color-mix(in srgb, var(--primary) 20%, var(--line)); border-radius: 5px; background: var(--surface); color: var(--ink-soft); font-size: 9px; }
.message-list { flex: 1; min-height: 0; overflow: auto; border-top: 1px solid var(--line-soft); }
.message-list.busy { opacity: .7; }
.list-head { min-height: 34px; padding: 7px 12px; display: flex; align-items: center; justify-content: space-between; color: var(--muted); background: var(--surface-2); font-size: 9px; }
.check-wrap { display: flex; align-items: center; gap: 6px; }
.message-row { position: relative; padding: 12px 11px; display: flex; align-items: flex-start; gap: 9px; border-bottom: 1px solid var(--line-soft); cursor: pointer; transition: .14s ease; }
.message-row:hover { background: var(--surface-2); }
.message-row.active { background: var(--primary-soft); box-shadow: inset 3px 0 var(--primary); }
.message-row.unread { background: color-mix(in srgb, var(--primary-soft) 42%, var(--surface)); }
.message-row.unread .message-subject span:first-child { color: var(--ink); font-weight: 800; }
.row-check { flex: 0 0 auto; margin-top: 5px; }
.row-check input { accent-color: var(--primary); }
.message-row-main { min-width: 0; flex: 1; }
.message-row-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.message-row-top strong { min-width: 0; overflow: hidden; color: var(--ink); font-size: 13px; white-space: nowrap; text-overflow: ellipsis; }
.message-row-top time { flex: 0 0 auto; color: var(--muted); font-size: 11px; }
.message-subject { margin-top: 4px; display: flex; align-items: center; gap: 5px; color: var(--ink-soft); font-size: 14px; }
.message-subject > span:first-child { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.message-row p { margin: 5px 0 0; overflow: hidden; color: var(--muted); font-size: 12px; line-height: 1.45; white-space: nowrap; text-overflow: ellipsis; }
.code-badge, .status-badge { flex: 0 0 auto; padding: 2px 6px; border-radius: 4px; color: var(--primary); background: var(--primary-soft); font-size: 9px; font-weight: 700; }
.status-badge.is-failed { color: var(--coral); background: var(--coral-soft); }
.status-badge.is-queued, .status-badge.is-sending, .status-badge.is-retry { color: var(--amber); background: var(--amber-soft); }
.message-meta { margin-top: 5px; display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 10px; }
.message-meta span { display: inline-flex; align-items: center; gap: 3px; }
.danger-text { color: var(--coral) !important; }
.star-button { flex: 0 0 auto; padding: 3px; border: 0; background: none; color: var(--muted); }
.star-button:hover, .star-button.starred { color: var(--amber); }
.list-loading, .list-error { min-height: 240px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; color: var(--muted); font-size: 11px; }
.list-error { color: var(--coral); }
.pagination { flex: 0 0 auto; padding: 8px 12px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; border-top: 1px solid var(--line); background: var(--surface); color: var(--ink-soft); font-size: 13px; }
.page-size, .page-navigation { display: flex; align-items: center; gap: 8px; }
.page-size .select { width: auto; min-height: 36px; padding: 6px 29px 6px 9px; background-position: calc(100% - 16px) 50%, calc(100% - 11px) 50%; font-size: inherit; }
.page-navigation { margin-left: auto; }
.page-navigation > span { min-width: 3ch; text-align: center; white-space: nowrap; font-variant-numeric: tabular-nums; }
.reader-panel { display: flex; flex-direction: column; }
.reader-empty { position: relative; overflow: hidden; background:
  radial-gradient(circle at 68% 34%, color-mix(in srgb, var(--primary-soft) 72%, transparent), transparent 19rem),
  linear-gradient(155deg, var(--surface), color-mix(in srgb, var(--surface-2) 78%, var(--surface))); }
.reader-empty::before, .reader-empty::after { content: ""; position: absolute; border-radius: 50%; pointer-events: none; }
.reader-empty::before { width: 310px; height: 310px; right: -132px; top: -118px; border: 1px solid color-mix(in srgb, var(--primary) 16%, var(--line)); }
.reader-empty::after { width: 190px; height: 190px; left: -92px; bottom: -105px; background: color-mix(in srgb, var(--primary-soft) 52%, transparent); }
.reader-empty-inner { position: relative; z-index: 1; width: min(430px, 100%); margin: auto; padding: 38px 30px; display: flex; flex-direction: column; align-items: center; text-align: center; }
.empty-mail-art { position: relative; width: 92px; height: 92px; margin-bottom: 23px; display: grid; place-items: center; border: 1px solid color-mix(in srgb, var(--primary) 26%, var(--line)); border-radius: 26px 26px 26px 5px; color: var(--primary); background: color-mix(in srgb, var(--primary-soft) 82%, var(--surface)); box-shadow: 9px 9px 0 color-mix(in srgb, var(--primary-soft) 58%, transparent); transform: rotate(-3deg); }
.empty-mail-art svg:last-child { position: absolute; right: -7px; top: -8px; padding: 3px; border-radius: 50%; color: #fff; background: var(--coral); }
.reader-empty h2 { margin: 12px 0 8px; font-family: var(--serif); font-size: clamp(29px, 3vw, 42px); font-weight: 400; letter-spacing: -.035em; }
.reader-empty p { margin: 0; color: var(--ink-soft); font-size: 15px; line-height: 1.75; }
.reader-empty small { margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--line); color: var(--muted); font-size: 11px; line-height: 1.65; }
.reader-inner { min-height: 0; display: flex; flex-direction: column; height: 100%; }
.reader-head { flex: 0 0 auto; min-height: 54px; padding: 8px 13px; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 12px; border-bottom: 1px solid var(--line); background: var(--surface); }
.reader-primary-actions, .reader-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.reader-actions { margin-left: auto; }
.reader-primary-actions .btn { white-space: nowrap; }
.reader-actions .icon-button { width: 31px; height: 31px; }
.danger-icon { color: var(--coral); }
.reader-content { flex: 1; min-height: 0; padding: clamp(18px, 3vw, 32px); overflow: auto; }
.reader-content h1 { margin: 7px 0 18px; font-family: var(--serif); font-size: clamp(24px, 2.7vw, 37px); font-weight: 400; line-height: 1.16; letter-spacing: -.025em; }
.reader-addresses { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 9px 18px; padding: 13px; border: 1px solid var(--line-soft); border-radius: 9px; background: var(--surface-2); }
.reader-addresses div { min-width: 0; }
.reader-addresses span { display: block; color: var(--muted); font-size: 10px; letter-spacing: .08em; text-transform: uppercase; }
.reader-addresses strong { display: block; margin-top: 3px; font-size: 13px; overflow-wrap: anywhere; }
.code-callout, .magic-callout { margin-top: 14px; padding: 12px 13px; display: flex; align-items: center; gap: 12px; border: 1px solid color-mix(in srgb, var(--primary) 28%, var(--line)); border-radius: 9px; background: var(--primary-soft); }
.code-callout div, .magic-callout div { min-width: 0; flex: 1; }
.code-callout span, .magic-callout span { color: var(--muted); font-size: 9px; }
.code-callout strong { display: block; margin-top: 2px; color: var(--primary); font-size: 20px; letter-spacing: .1em; }
.magic-callout p { margin: 3px 0 0; overflow: hidden; color: var(--primary); font-size: 9px; white-space: nowrap; text-overflow: ellipsis; }
.delivery-strip { margin-top: 14px; padding: 9px 11px; display: flex; align-items: center; gap: 10px; border-radius: 7px; background: var(--surface-2); color: var(--muted); font-size: 9px; }
.mail-html { margin-top: 20px; color: var(--ink-soft); font-size: 15px; line-height: 1.78; overflow-wrap: anywhere; }
.mail-text { margin: 20px 0 0; padding: 0; border: 0; background: transparent; color: var(--ink-soft); font-family: inherit; font-size: 15px; line-height: 1.8; white-space: pre-wrap; overflow-wrap: anywhere; }
.attachment-section { margin-top: 24px; padding-top: 16px; border-top: 1px solid var(--line); }
.attachment-section h3 { margin: 0 0 9px; display: flex; align-items: center; gap: 6px; font-size: 11px; }
.attachment-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }
.attachment-card { min-width: 0; padding: 9px; display: flex; align-items: center; gap: 8px; border: 1px solid var(--line); border-radius: 7px; background: var(--surface-2); color: var(--primary); text-align: left; }
.attachment-card:hover { border-color: var(--primary); }
.attachment-card span { min-width: 0; display: grid; }
.attachment-card strong { overflow: hidden; color: var(--ink-soft); font-size: 10px; white-space: nowrap; text-overflow: ellipsis; }
.attachment-card small { color: var(--muted); font-size: 8px; }
.tag-row { margin-top: 16px; display: flex; flex-wrap: wrap; gap: 5px; }
.reader-footer { margin-top: 26px; padding-top: 16px; display: flex; flex-wrap: wrap; gap: 8px; border-top: 1px solid var(--line); }
.flip { transform: scaleX(-1); }
.create-card, .credential-card { width: min(540px, calc(100vw - 32px)); padding: 24px; border-radius: 15px; box-shadow: 0 28px 90px rgba(0,0,0,.26); }
.create-head { margin-bottom: 18px; display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; }
.create-head h2, .credential-card h2 { margin: 4px 0; font-family: var(--serif); font-size: 27px; font-weight: 400; }
.create-head p, .credential-card > p { margin: 0; color: var(--muted); font-size: 10px; line-height: 1.6; }
.close-rotate { transform: rotate(45deg); }
.form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.create-actions { margin-top: 4px; display: flex; justify-content: flex-end; gap: 8px; }
.credential-card { display: flex; flex-direction: column; align-items: center; text-align: center; }
.success-mark { width: 52px; height: 52px; margin-bottom: 12px; display: grid; place-items: center; border-radius: 50%; color: #fff; background: var(--primary); }
.credential-line { width: 100%; margin-top: 10px; padding: 11px 12px; display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 5px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface-2); color: var(--muted); text-align: left; }
.credential-line span { grid-column: 1 / -1; font-size: 8px; letter-spacing: .08em; text-transform: uppercase; }
.credential-line strong { overflow: hidden; color: var(--ink); font-size: 11px; white-space: nowrap; text-overflow: ellipsis; }
.credential-line svg { color: var(--primary); }
.credential-card .alert { width: 100%; margin: 14px 0; text-align: left; }
.spin { animation: spin .7s linear infinite; }
@media (max-width: 1120px) { .mail-shell { grid-template-columns: 220px minmax(0, 1fr); padding: 12px; gap: 10px; } .mail-shell.reader-active { grid-template-columns: 220px minmax(0, .95fr) minmax(0, 1.05fr); } .reader-content { padding: 20px; } }
@media (max-width: 900px) { .mail-shell, .mail-shell.reader-active { grid-template-columns: 205px minmax(0, 1fr); } .reader-panel { display: none; } .reader-panel.visible { position: fixed; inset: 68px 10px 10px; z-index: 35; border: 1px solid var(--line); border-radius: 14px; display: block; box-shadow: 0 24px 70px rgba(5, 18, 32, .22); } .message-panel.reader-open { visibility: hidden; } }
@media (max-width: 650px) { .mail-shell, .mail-shell.reader-active { height: auto; min-height: calc(100vh - 68px); padding: 14px; grid-template-columns: 1fr; } .mail-sidebar { max-height: 260px; padding: 11px; } .mailbox-stack { max-height: 90px; } .folder-nav { grid-template-columns: repeat(3, 1fr); margin-top: 9px; padding-top: 9px; } .folder-nav button { min-height: 31px; justify-content: center; padding: 0 5px; font-size: 10px; } .folder-nav button b { display: none; } .sidebar-foot { display: none; } .message-panel { min-height: calc(100vh - 330px); } .reader-panel.visible { inset: 68px 10px 10px; } .reader-content { padding: 16px; } .reader-addresses, .attachment-grid, .form-grid { grid-template-columns: 1fr; } .reader-content h1 { font-size: 25px; } .toolbar-title h2 { font-size: 20px; } .toolbar-actions { gap: 4px; flex: 0 0 auto; } .toolbar-actions .btn { min-height: 34px; padding: 0 10px; font-size: 12px; } .mobile-back { display: none; } }
@media (max-width: 650px) { .message-list { max-height: 52svh; } }
</style>
