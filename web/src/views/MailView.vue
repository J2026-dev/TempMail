<script setup>
import ThemedSelect from '../components/ThemedSelect.vue';
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Archive, ArrowLeft, Check, ChevronLeft, ChevronRight, CircleAlert, Clock3, Copy, Download,
  Ellipsis, ExternalLink, FileText, Forward, Inbox, Link2, LoaderCircle, LogOut, Mail, MailOpen,
  PanelLeft, Paperclip, Plus, RefreshCw, Reply, Search, Send, ShieldAlert, ShieldCheck,
  SquarePen, Star, Trash2, X
} from 'lucide-vue-next';
import ComposeModal from '../components/ComposeModal.vue';
import { vDialogFocus, keepTabInside } from '../components/dialogFocus.js';
import BaseModal from '../components/BaseModal.vue';
import ConfirmDialog from '../components/ConfirmDialog.vue';
import DomainSelect from '../components/DomainSelect.vue';
import MailboxSwitcher from '../components/MailboxSwitcher.vue';
import PostHeader from '../components/PostHeader.vue';
import MailboxClaimForm from '../components/MailboxClaimForm.vue';
import MailHtmlBody from '../components/MailHtmlBody.vue';
import MailSecurityBanner from '../components/MailSecurityBanner.vue';
import { api, downloadBlob } from '../lib/api.js';
import { appState, loadAppState, loadMailWorkspaceState, leaveMailWorkspace } from '../lib/store.js';
import SitePlugins from '../components/SitePlugins.vue';
import { defaultMailboxHours, temporaryPeriods } from '../lib/mailbox-creation.js';
import { toast, toastError } from '../lib/toast.js';
import { bytes, formatDate, formatRecipients, initials } from '../lib/format.js';

defineProps({ theme: String });
defineEmits(['theme', 'logout']);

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
const emailLink = computed(() => {
  try {
    const url = new URL(selected.value?.magic_link);
    if (['http:', 'https:'].includes(url.protocol)) return url;
  } catch { /* Ignore malformed links from historical imports. */ }
  return null;
});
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
const showWhitelist = ref(false);
const whitelist = ref([]);
const whitelistSender = ref('');
const whitelistBusy = ref(false);
const sidebarOpen = ref(false);
const drawerToggle = ref(null);
const drawerClose = ref(null);
const mobileLayout = window.matchMedia('(max-width: 680px)');
const moreOpen = ref(false);
const failedDetail = ref(null);
const claimBusy = ref(false);
const domains = ref([]);
const loadingDomains = ref(false);
const createBusy = ref(false);
let timer;
let requestSerial = 0;
let detailSerial = 0;
let listController;
let detailController;
let disposed = false;
const todayTimeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const olderDateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' });

const periods = computed(() => temporaryPeriods(appState.meta));
const form = reactive({ prefix: '', domain: '', ttlHours: defaultMailboxHours(appState.meta), permanent: false, password: '', label: '' });
const session = computed(() => appState.session);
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
const canClaimMailbox = computed(() => Boolean(session.value?.userId));
const canCreateMailbox = computed(() => Boolean(session.value?.userId));
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)));
const allChecked = computed(() => messages.value.length > 0 && selectedIds.value.length === messages.value.length);
const currentFolder = computed(() => folders.find((item) => item.id === activeFolder.value));
const recipientLabel = computed(() => formatRecipients(selected.value?.to_addresses, { includeNames: true }) || activeMailbox.value?.address || '—');
const ccLabel = computed(() => formatRecipients(selected.value?.cc_addresses, { includeNames: true }));
const emptyCopy = computed(() => {
  if (!activeMailbox.value) return { title: '还没有邮箱', text: '新建一个邮箱，或绑定已有邮箱后开始收信。' };
  if (appliedSearch.value) return { title: '没有匹配的邮件', text: '换个关键词试试，或清空搜索条件。' };
  if (!canReceive.value && ['inbox', 'starred'].includes(activeFolder.value)) return { title: '该邮箱已关闭收信', text: '仍可阅读历史邮件。如需收信，请联系管理员重新开启收信权限。' };
  if (activeFolder.value === 'draft') return { title: '草稿箱是空的', text: '写一半的邮件可以先保存草稿，稍后继续。' };
  if (activeFolder.value === 'sent') return { title: '还没有发件记录', text: '发送第一封邮件后，会在这里看到投递状态。' };
  if (activeFolder.value === 'inbox') return { title: '还没有邮件', text: '新邮件到达后会自动显示在这里。' };
  return { title: '暂无邮件', text: '这个文件夹里暂时没有邮件。' };
});

function statusLabel(status) {
  return ({ queued: '排队中', sending: '投递中', sent: '已发出', failed: '失败', uncertain: '待管理员核对', retry: '等待重试', draft: '草稿' })[status] || status || '未知';
}
function listTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const today = date.toDateString() === new Date().toDateString();
  return (today ? todayTimeFormat : olderDateFormat).format(date);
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
  listController?.abort();
  const controller = listController = new AbortController();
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
      return api(`/api/${mailboxId}/${collection}?${params}`, { signal: controller.signal });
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
    if (isCurrent() && error.name !== 'AbortError') {
      errorText.value = error.message;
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
  sidebarOpen.value = false;
  activeFolder.value = id;
  await openListPage(1, { resetTotal: true });
}
async function switchMailbox(id) {
  sidebarOpen.value = false;
  if (id === activeMailbox.value?.id) return;
  closeDetail();
  selectedIds.value = [];
  await router.push(`/mail/${id}`);
}
async function openMessage(item) {
  const box = activeMailbox.value;
  if (!box) return;
  detailController?.abort();
  const controller = detailController = new AbortController();
  moreOpen.value = false;
  failedDetail.value = null;
  const serial = ++detailSerial;
  const folder = activeFolder.value;
  const kind = isSentFolder.value ? 'sent' : 'mail';
  const path = `/api/${box.id}/${kind === 'sent' ? 'sent' : 'messages'}/${item.id}`;
  const isCurrent = () => serial === detailSerial && activeMailbox.value?.id === box.id && activeFolder.value === folder;
  try {
    const detail = await api(path, { signal: controller.signal });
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
  } catch (error) {
    if (isCurrent() && error.name !== 'AbortError') {
      if (selected.value?.id !== item.id) failedDetail.value = { item, message: error.message };
      else toastError(error);
    }
  }
}
function closeDetail() {
  detailSerial++;
  detailController?.abort();
  failedDetail.value = null;
  moreOpen.value = false;
  selected.value = null;
}
async function patchMessage(body, quiet = false) {
  if (!canModify.value || !selected.value || selectedKind.value !== 'mail') return;
  const target = selected.value;
  busy.value = 'message-action';
  try {
    await api(`/api/${activeMailbox.value.id}/messages/${target.id}`, { method: 'PATCH', body });
    Object.assign(target, body);
    if (body.isStarred !== undefined) target.is_starred = body.isStarred;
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
async function restoreNotSpam() {
  if (!canModify.value || !selected.value || busy.value) return;
  busy.value = 'restore';
  try {
    await api('/api/' + activeMailbox.value.id + '/messages/' + selected.value.id + '/not-spam', { method: 'POST', body: { rememberSender: true } });
    closeDetail();
    await loadMessages({ silent: true });
    await loadMailboxes();
    toast('已恢复到收件箱，并记住发件人；未来身份校验通过时按白名单放行');
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function openWhitelist() {
  showWhitelist.value = true;
  whitelistBusy.value = true;
  try { whitelist.value = await api('/api/' + activeMailbox.value.id + '/sender-whitelist'); }
  catch (error) { toastError(error); }
  finally { whitelistBusy.value = false; }
}
async function changeWhitelist(sender, remove = false) {
  whitelistBusy.value = true;
  try {
    await api('/api/' + activeMailbox.value.id + '/sender-whitelist', { method: remove ? 'DELETE' : 'POST', body: { sender } });
    whitelistSender.value = '';
    whitelist.value = await api('/api/' + activeMailbox.value.id + '/sender-whitelist');
  } catch (error) { toastError(error); }
  finally { whitelistBusy.value = false; }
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
  if (!periods.value.some(([value]) => value === form.ttlHours)) form.ttlHours = defaultMailboxHours(appState.meta);
  sidebarOpen.value = false;
  showCreate.value = true;
  if (loadingDomains.value) return;
  if (!domains.value.length) {
    loadingDomains.value = true;
    try { domains.value = await api('/api/mailboxes/domains/public'); }
    catch (error) { toastError(error); }
    finally { loadingDomains.value = false; }
  }
  if (!form.domain && domains.value.length) form.domain = domains.value[0];
}
function openClaim() {
  sidebarOpen.value = false;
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
    Object.assign(form, { prefix: '', domain: domains.value[0] || '', ttlHours: defaultMailboxHours(appState.meta), permanent: false, password: '', label: '' });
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
function closeSidebar() {
  sidebarOpen.value = false;
}
watch(sidebarOpen, (open) => {
  if (open) drawerClose.value?.focus();
  else if (!showCreate.value && !showClaim.value && !compose.value) drawerToggle.value?.focus();
}, { flush: 'post' });

watch(() => route.params.mailboxId, async () => {
  if (!route.params.mailboxId && activeMailbox.value) await router.replace(`/mail/${activeMailbox.value.id}`);
  else await openListPage(1, { resetTotal: true });
});
watch(search, () => { if (!search.value && appliedSearch.value) searchNow(); });
onMounted(async () => {
  mobileLayout.addEventListener('change', closeSidebar);
  // App has already loaded these before mounting workspace routes. Mutations
  // still refresh explicitly, but opening the inbox needs no second bootstrap.
  try { await loadMailWorkspaceState(); }
  catch { return; } // App offers a retry instead of treating a network error as logout.
  if (disposed) return;
  if (!route.params.mailboxId && activeMailbox.value) {
    // The route watcher loads the normalized mailbox exactly once.
    await router.replace(`/mail/${activeMailbox.value.id}`);
  } else {
    await loadMessages({ autoOpen: true });
  }
  if (disposed) return;
  timer = window.setInterval(() => {
    if (page.value === 1 && !loading.value && !refreshing.value && !selectedIds.value.length && !document.hidden
      && ['inbox', 'starred', 'spam', 'trash'].includes(activeFolder.value)) loadMessages({ silent: true });
  }, 30000);
});
onBeforeUnmount(() => {
  disposed = true;
  leaveMailWorkspace();
  mobileLayout.removeEventListener('change', closeSidebar);
  window.clearInterval(timer);
  requestSerial++;
  detailSerial++;
  listController?.abort();
  detailController?.abort();
});
</script>
<template>
  <div class="mail-shell" @keydown.esc="sidebarOpen = false; moreOpen = false">
    <button v-if="sidebarOpen" type="button" class="drawer-shade" tabindex="-1" aria-label="收起侧栏" @click="sidebarOpen = false"></button>
    <aside id="mail-sidebar" @keydown.tab="sidebarOpen && keepTabInside($event)" class="mail-sidebar" :class="{ open: sidebarOpen }" aria-label="邮箱和文件夹"
      :role="sidebarOpen ? 'dialog' : undefined" :aria-modal="sidebarOpen || undefined">
      <PostHeader compact :theme="theme" @theme="$emit('theme')">
        <button ref="drawerClose" class="icon-button drawer-close" type="button" aria-label="关闭侧栏" @click="sidebarOpen = false"><X :size="20" /></button>
      </PostHeader>
      <div v-if="activeMailbox" class="mailbox-current">
        <MailboxSwitcher :current="activeMailbox" :boxes="mailboxes" @switch="switchMailbox" @copy="copy($event, '邮箱地址')" />
        <div class="mailbox-info">
          <span v-if="activeMailbox.label">{{ activeMailbox.label }}</span>
          <span class="mailbox-expiry"><Clock3 :size="14" />{{ activeMailbox.expires_at ? '到期 ' + formatDate(activeMailbox.expires_at) : '永久邮箱' }}</span>
        </div>
        <div v-if="!canReceive || !canSend" class="mailbox-flags">
          <span v-if="!canReceive" class="pill">禁止收信</span><span v-if="!canModify" class="pill">只读</span><span v-else-if="!canSend" class="pill">禁止发信</span>
        </div>
      </div>

      <button v-if="canSend" class="btn primary compose-button" type="button" @click="sidebarOpen = false; openNew()">
        <SquarePen :size="17" />写信
      </button>
      <h2 class="sidebar-heading">邮件</h2>
      <nav class="folder-nav" aria-label="邮件分类">
        <button v-for="folder in folders" :key="folder.id" :class="{ active: activeFolder === folder.id }"
          :aria-current="activeFolder === folder.id ? 'page' : undefined" type="button" @click="switchFolder(folder.id)">
          <component :is="folder.icon" :size="18" />
          <span>{{ folder.label }}</span>
          <b v-if="folder.id === 'inbox' && activeMailbox?.unread">{{ activeMailbox.unread }}</b>
        </button>
      </nav>

      <div v-if="canCreateMailbox || canClaimMailbox" class="sidebar-manage">
        <h2 class="sidebar-heading">邮箱管理</h2>
        <button v-if="canCreateMailbox" class="sidebar-link sidebar-create" type="button" @click="openCreate"><Plus :size="18" />新建邮箱</button>
        <button v-if="canClaimMailbox" class="sidebar-link sidebar-claim" type="button" @click="openClaim"><Link2 :size="18" />绑定邮箱</button>
      </div>

      <button v-if="canModify" class="sidebar-link" type="button" @click="openWhitelist"><ShieldCheck :size="18" />发件人白名单</button>
      <div v-if="session" class="sidebar-foot">
        <template v-if="session.role === 'admin'">
          <RouterLink class="sidebar-link" to="/admin"><ShieldCheck :size="18" />管理后台</RouterLink>
          <RouterLink v-if="!appState.meta.setupCompleted" class="sidebar-link" to="/setup"><Archive :size="18" />安装向导</RouterLink>
        </template>
        <div class="account-row">
          <span>{{ session.userEmail || session.mailboxAddress || mailboxes[0]?.address }}</span>
          <button type="button" class="icon-button" aria-label="退出登录" title="退出登录" @click="$emit('logout')"><LogOut :size="17" /></button>
        </div>
      </div>
    </aside>

    <section class="message-panel" :inert="sidebarOpen" :class="{ 'reader-open': selected }" aria-label="邮件列表">
      <header class="message-toolbar">
        <div class="toolbar-title">
          <button ref="drawerToggle" data-dialog-return class="icon-button drawer-toggle" type="button" aria-controls="mail-sidebar" :aria-expanded="sidebarOpen" aria-label="邮箱和文件夹" @click="sidebarOpen = true"><PanelLeft :size="21" /></button>
          <h1>{{ currentFolder?.label }}</h1>
          <button v-if="canSend" class="btn primary sm write-mobile" type="button" @click="openNew"><SquarePen :size="16" />写信</button>
        </div>
        <div v-if="activeMailbox" class="mailbox-summary">
          <button class="copy-address" type="button" title="复制邮箱地址" @click="copy(activeMailbox.address, '邮箱地址')">
            <span>{{ activeMailbox.address }}</span><Copy :size="14" />
          </button>
          <span v-if="!canReceive" class="pill">禁止收信</span><span v-if="!canModify" class="pill">只读</span><span v-else-if="!canSend" class="pill">禁止发信</span>
        </div>
      </header>

      <div class="search-strip">
        <form class="search-bar" role="search" @submit.prevent="searchNow">
          <button type="submit" aria-label="搜索邮件"><Search :size="17" /></button>
          <input v-model="search" type="search" maxlength="200" aria-label="搜索邮件" :placeholder="isSentFolder ? '搜索主题或收件人' : '搜索邮件、发件人或主题'">
          <button v-if="search" type="button" aria-label="清除搜索" @click="search = ''"><X :size="16" /></button>
        </form>
      </div>

      <div v-if="canModify && !isSentFolder && selectedIds.length" class="bulk-bar">
        <label class="check-wrap"><input type="checkbox" :checked="allChecked" :indeterminate="!allChecked" aria-label="全选本页" @change="toggleAll">已选 {{ selectedIds.length }}</label>
        <div class="bulk-actions">
          <button type="button" title="标记为已读" aria-label="标记为已读" @click="bulk('read')"><MailOpen :size="17" /></button>
          <button type="button" title="标记为未读" aria-label="标记为未读" @click="bulk('unread')"><Mail :size="17" /></button>
          <button type="button" title="移入垃圾邮件" aria-label="移入垃圾邮件" @click="bulk('spam')"><ShieldAlert :size="17" /></button>
          <button type="button" class="danger-icon" title="移入回收站" aria-label="移入回收站" @click="bulk('trash')"><Trash2 :size="17" /></button>
        </div>
      </div>
      <div v-else class="list-head">
        <label v-if="messages.length && !errorText && canModify && !isSentFolder" class="check-wrap">
          <input type="checkbox" :checked="allChecked" aria-label="全选本页" title="全选本页" @change="toggleAll">
          <span>全选本页</span>
        </label>
        <h1>{{ currentFolder?.label }}</h1>
        <span v-if="!errorText && !loading" class="list-total">共 {{ total }} 封</span>
        <button class="icon-button refresh" type="button" aria-label="刷新邮件" title="刷新邮件" :disabled="loading" @click="loadMessages({ autoOpen: !selected })"><RefreshCw :size="18" :class="{ spin: loading || refreshing }" /></button>
      </div>
      <div v-if="failedDetail" role="alert" class="detail-error">
        <span>{{ failedDetail.message }}</span>
        <button class="btn sm" type="button" @click="openMessage(failedDetail.item)">重试</button>
      </div>
      <div ref="messageList" class="message-list" :aria-busy="loading">
        <div v-if="loading && !messages.length" class="list-status"><LoaderCircle class="spin" :size="24" /><span>正在取信…</span></div>
        <div v-else-if="errorText" class="list-status list-error" role="alert"><CircleAlert :size="24" /><span>{{ errorText }}</span><button class="btn sm" type="button" @click="loadMessages({ autoOpen: !selected, resetScroll: true })">重试</button></div>
        <div v-else-if="!messages.length" class="list-status list-empty">
          <Inbox class="empty-art" :size="56" :stroke-width="1.4" />
          <strong class="empty-summary">{{ emptyCopy.title }}</strong>
          <p class="empty-summary">{{ emptyCopy.text }}</p>
          <span class="empty-count">{{ appliedSearch ? '没有搜索结果' : '暂无邮件' }}</span>
          <button v-if="appliedSearch" class="btn sm" type="button" @click="search = ''">清空搜索</button>
          <template v-else-if="!activeMailbox">
            <button v-if="canCreateMailbox" class="btn primary sm" type="button" @click="openCreate">新建邮箱</button>
            <button v-if="canClaimMailbox" class="btn sm" type="button" @click="openClaim">绑定邮箱</button>
          </template>
          <button v-else-if="activeFolder === 'inbox' && canSend" class="btn sm" type="button" @click="openNew"><SquarePen :size="16" />写第一封邮件</button>
        </div>
        <template v-else>
          <article v-for="item in messages" :key="item.id" class="message-row"
            :class="{ unread: item.is_unread, active: selected?.id === item.id, checked: selectedIds.includes(item.id) }">
            <label v-if="canModify && !isSentFolder" class="row-check">
              <input type="checkbox" :aria-label="'选择 ' + (item.subject || '无主题')" :checked="selectedIds.includes(item.id)" @change="toggleSelect(item.id)">
            </label>
            <button type="button" class="message-row-main" :aria-current="selected?.id === item.id ? 'true' : undefined" @click="openMessage(item)">
              <span class="message-row-top">
                <i v-if="item.is_unread" aria-label="未读"></i>
                <span class="message-subject">{{ item.subject || '(无主题)' }}</span>
                <time :title="formatDate(item.received_at || item.created_at)">{{ listTime(item.received_at || item.created_at) }}</time>
              </span>
              <span class="message-sender">
                <strong>{{ isSentFolder ? '致：' + formatRecipients(item.to_addresses, { includeNames: true }) : (item.from_name || item.from_address) }}</strong>
                <Paperclip v-if="item.attachment_count" :size="14" :aria-label="item.attachment_count + ' 个附件'" />
                <span v-if="item.verification_code" class="code-badge">验证码</span>
                <span v-if="isSentFolder" class="status-badge" :class="'is-' + item.status">{{ statusLabel(item.status) }}</span>
              </span>
              <MailSecurityBanner v-if="!isSentFolder" :mail="item" compact />
              <span v-if="!isSentFolder" class="preview">{{ item.preview || '无正文预览' }}</span>
              <span v-else class="preview">{{ formatDate(item.sent_at || item.created_at) }}</span>
              <span v-if="item.error" class="danger-text">{{ item.error }}</span>
            </button>
            <button v-if="canModify && !isSentFolder" class="star-button" :class="{ starred: item.is_starred }" type="button" :aria-label="item.is_starred ? '取消星标' : '添加星标'" @click="toggleStar(item)">
              <Star :size="16" :fill="item.is_starred ? 'currentColor' : 'none'" />
            </button>
          </article>
        </template>
      </div>

      <!-- Desktop auto-opens the first message. Dock outside the scrolling
           rows and reader so the companion stays visible without covering either. -->
      <SitePlugins docked />
      <footer v-if="activeMailbox" class="pagination">
        <label class="page-size">
          <span>每页封数</span>
          <ThemedSelect class="select" :value="pageSize" @change="changePageSize(Number($event.target.value))">
            <option v-for="size in pageSizes" :key="size" :value="size">{{ size }} / 页</option>
          </ThemedSelect>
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
            <button class="icon-button close-reader" type="button" aria-label="关闭邮件详情" title="返回邮件列表" @click="closeDetail"><ArrowLeft :size="19" /></button>
            <template v-if="canSend && selectedKind === 'mail'">
              <button class="btn primary sm" type="button" @click="openReply"><Reply :size="17" />回复</button>
              <button class="btn sm" type="button" @click="openForward"><Forward :size="17" />转发</button>
            </template>
            <button v-else-if="canSend && selectedKind === 'sent' && !['draft', 'uncertain'].includes(selected.status)" class="btn sm" type="button" :disabled="busy === 'resend'" @click="resend"><RefreshCw :size="15" />再次发送</button>
          </div>
          <button class="icon-button more-toggle" type="button" aria-label="更多邮件操作" :aria-expanded="moreOpen" aria-controls="reader-actions" @click="moreOpen = !moreOpen"><Ellipsis :size="21" /></button>
          <button v-if="moreOpen" class="more-dismiss" tabindex="-1" type="button" aria-label="收起邮件操作" @click="moreOpen = false"></button>
          <div id="reader-actions" class="reader-actions" :class="{ open: moreOpen }" @click="moreOpen = false">
            <template v-if="canModify && selectedKind === 'mail'">
              <button class="icon-button" type="button" :title="selected.is_starred ? '取消星标' : '添加星标'" @click="patchMessage({ isStarred: !selected.is_starred })"><Star :size="18" :fill="selected.is_starred ? 'currentColor' : 'none'" /><span>{{ selected.is_starred ? '取消星标' : '添加星标' }}</span></button>
              <button class="icon-button" type="button" title="标为未读" @click="patchMessage({ isUnread: true }); closeDetail()"><Mail :size="18" /><span>标为未读</span></button>
            </template>
            <button class="icon-button" type="button" title="下载邮件（.eml）" :disabled="downloadingMail" @click="downloadSelectedMail"><LoaderCircle v-if="downloadingMail" :size="18" class="spin" /><Download v-else :size="18" /><span>下载邮件</span></button>
            <template v-if="canModify && selectedKind === 'mail'">
              <button v-if="selected.folder === 'spam'" class="btn sm" type="button" :disabled="Boolean(busy)" @click="restoreNotSpam"><ShieldCheck :size="18" />这不是垃圾邮件</button>
              <button v-else class="icon-button" type="button" title="移入垃圾邮件" @click="moveMessage('spam')"><ShieldAlert :size="18" /><span>移入垃圾邮件</span></button>
              <button class="icon-button danger-icon" type="button" title="删除" @click="askDelete"><Trash2 :size="18" /><span>删除</span></button>
            </template>
          </div>
        </header>

        <div :key="`${activeMailbox?.id}:${selectedKind}:${selected.id}`" class="reader-content">
          <MailSecurityBanner v-if="selectedKind === 'mail'" :mail="selected" />
          <button v-if="canModify && selectedKind === 'mail' && selected.folder === 'spam'" class="btn sm restore-spam" type="button" :disabled="Boolean(busy)" @click="restoreNotSpam"><ShieldCheck :size="16" />这不是垃圾邮件</button>
          <h1>{{ selected.subject || '(无主题)' }}</h1>
          <div class="sender">
            <span class="sender-avatar" aria-hidden="true">{{ initials(selected.from_name || selected.from_address) }}</span>
            <div class="sender-info">
              <div class="sender-top">
                <strong>{{ selected.from_name || selected.from_address }}</strong>
                <time>{{ formatDate(selected.received_at || selected.sent_at || selected.created_at) }}</time>
              </div>
              <div v-if="selected.from_name">{{ selected.from_address }}</div>
              <div>收件人　{{ recipientLabel }}</div>
              <div v-if="ccLabel">抄送　{{ ccLabel }}</div>
            </div>
          </div>

          <div v-if="selected.verification_code" class="code-callout">
            <div><span>自动识别到验证码</span><strong class="mono">{{ selected.verification_code }}</strong></div>
            <button class="btn primary sm" type="button" @click="copy(selected.verification_code, '验证码')"><Copy :size="14" />复制验证码</button>
          </div>
          <div v-if="emailLink" class="magic-callout">
            <div><span>邮件中的链接 · {{ emailLink.host }}（未验证）</span><p class="mono">{{ emailLink.href }}</p></div>
            <button class="btn sm" type="button" @click="copy(emailLink.href, '邮件链接')"><Copy :size="14" />复制</button>
            <a class="icon-button" :href="emailLink.href" target="_blank" rel="noopener noreferrer nofollow" aria-label="打开未验证的邮件链接"><ExternalLink :size="15" /></a>
          </div>

          <div v-if="selectedKind === 'sent'" class="delivery-strip">
            <span class="status-badge" :class="`is-${selected.queue_status || selected.status}`">{{ statusLabel(selected.queue_status || selected.status) }}</span>
            <span>投递尝试 {{ selected.attempts || 0 }} 次</span>
            <span v-if="selected.last_error || selected.error" class="danger-text">{{ selected.last_error || selected.error }}</span>
          </div>

          <MailHtmlBody v-if="selected.html_body" :html="selected.html_body" :text="selected.text_body" class="mail-html" />
          <pre v-else class="mail-text">{{ selected.text_body || '这封邮件没有可显示的正文。' }}</pre>

          <div v-if="selected.attachments?.length" class="attachment-section">
            <h3><Paperclip :size="17" />附件（{{ selected.attachments.length }}）</h3>
            <div class="attachment-grid">
              <button v-for="attachment in selected.attachments" :key="attachment.id" class="attachment-card" type="button" @click="downloadAttachment(attachment)">
                <FileText :size="22" /><span><strong>{{ attachment.filename }}</strong><small>{{ bytes(attachment.size_bytes) }}</small></span><Download :size="18" />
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
        <LoaderCircle v-if="loading" class="spin" :size="34" />
        <CircleAlert v-else-if="errorText || failedDetail" class="danger-text" :size="42" />
        <Mail v-else class="empty-art" :size="60" :stroke-width="1.35" />
        <template v-if="loading"><h2>正在加载邮件…</h2></template>
        <template v-else-if="errorText || failedDetail">
          <h2>邮件加载失败</h2>
          <p>请检查网络连接后重试。</p>
        </template>
        <template v-else-if="messages.length">
          <h2>选择一封邮件</h2>
          <p>点击左侧的邮件，在这里阅读完整内容。</p>
        </template>
        <template v-else>
          <h2>{{ emptyCopy.title }}</h2>
          <p>{{ emptyCopy.text }}</p>
          <button v-if="!appliedSearch && activeFolder === 'inbox' && canReceive" class="btn" type="button" @click="copy(activeMailbox.address, '邮箱地址')">
            <Copy :size="16" />复制邮箱地址
          </button>
        </template>
      </div>
    </section>
  </div>

  <BaseModal v-if="showWhitelist && activeMailbox" title="发件人白名单" :closeable="!whitelistBusy" @close="showWhitelist = false">
    <p>仅对当前邮箱生效。发件人域名身份校验通过后，白名单邮件进入收件箱并保留风险记录。</p>
    <form class="sender-whitelist" @submit.prevent="changeWhitelist(whitelistSender)">
      <label class="field"><span>邮箱地址或域名</span><input v-model.trim="whitelistSender" class="input" required maxlength="320" placeholder="boss@example.com 或 @partner.com"></label>
      <button class="btn primary" type="submit" :disabled="whitelistBusy || !whitelistSender">添加白名单</button>
    </form>
    <ul class="sender-whitelist">
      <li v-for="entry in whitelist" :key="entry.sender"><span>{{ entry.sender }}</span><button class="btn sm" type="button" :disabled="whitelistBusy" @click="changeWhitelist(entry.sender, true)">移除</button></li>
    </ul>
    <p v-if="!whitelist.length && !whitelistBusy" class="muted">暂无白名单。</p>
  </BaseModal>
  <BaseModal v-if="showClaim && canClaimMailbox" title="绑定已有邮箱" :closeable="!claimBusy" @close="showClaim = false">
    <MailboxClaimForm @busy="claimBusy = $event" @claimed="mailboxClaimed" />
  </BaseModal>

  <div v-if="showCreate" class="modal-backdrop" @mousedown.self.prevent="!createBusy && (showCreate = false)">
    <section v-dialog-focus @keydown.esc.stop="!createBusy && (showCreate = false)" class="card create-card" role="dialog" aria-modal="true" aria-label="新建邮箱">
      <header class="create-head">
        <div><h2>新建邮箱</h2><p>可选择临时或永久邮箱，密码只展示一次。</p></div>
        <button class="icon-button" type="button" aria-label="关闭" :disabled="createBusy" @click="showCreate = false"><X :size="18" /></button>
      </header>
      <form class="stack" @submit.prevent="createMailbox">
        <label class="field"><span>邮箱前缀</span><input v-model.trim="form.prefix" class="input mono" maxlength="64" placeholder="留空则随机生成"><small>仅支持字母、数字、点、下划线和短横线。</small></label>
        <div class="form-grid">
          <div class="field">
            <span>邮箱域名</span>
            <DomainSelect v-model="form.domain" :domains="domains" :placeholder="loadingDomains ? '正在加载…' : '暂无可用域名'" />
            <small v-if="!loadingDomains && !domains.length" role="status">当前没有可用域名，暂时无法创建。</small>
          </div>
          <label class="field"><span>有效时长</span><ThemedSelect v-model="form.ttlHours" class="select" :disabled="form.permanent"><option v-for="[value,label] in periods" :key="value" :value="value">{{ label }}</option></ThemedSelect></label>
        </div>
        <label class="check-line"><input v-model="form.permanent" type="checkbox"><span>创建永久邮箱，不自动到期</span></label>
        <label class="field"><span>访问密码（可选）</span><input v-model="form.password" class="input" type="password" minlength="4" maxlength="128" placeholder="留空自动生成强密码"><small>用于以后以邮箱身份登录，请与地址一起保存。</small></label>
        <div class="create-actions"><button class="btn ghost" type="button" :disabled="createBusy" @click="showCreate = false">取消</button><button class="btn primary" type="submit" :disabled="createBusy || !form.domain">{{ createBusy ? '正在创建…' : '立即创建' }}</button></div>
      </form>
    </section>
  </div>

  <div v-if="credentials" class="modal-backdrop" @mousedown.self.prevent>
    <section v-dialog-focus class="card credential-card" role="dialog" aria-modal="true" aria-label="邮箱创建成功">
      <span class="success-mark"><Check :size="24" /></span>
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
.mail-shell {
  --gutter: var(--space-4);
  display: grid;
  grid-template-columns: var(--sidebar-width) clamp(328px, 29vw, 440px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  min-width: 0;
  background: var(--surface);
  overflow-wrap: anywhere;
  overflow: hidden;
}
.mail-sidebar, .message-list, .reader-content { overscroll-behavior: contain; }
.restore-spam { margin-bottom: 18px; }
.sender-whitelist { display: grid; gap: 12px; margin-top: 18px; }
.sender-whitelist li { display: flex; justify-content: space-between; align-items: center; gap: 12px; overflow-wrap: anywhere; }
.mail-sidebar, .message-panel, .reader-panel, .reader-inner { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
:where(.mail-shell) :where(button:not(.btn, .icon-button)) { background: transparent; padding: 0; border: 0; }
.mail-shell svg, .attachment-card svg { flex: none; }
.mail-shell .drawer-close, .message-toolbar, .drawer-shade { display: none; }

.mail-sidebar { padding-inline: var(--sidebar-padding); border-right: 1px solid var(--line); overflow-y: auto; background: var(--surface-2); }
.mail-sidebar > * { flex: none; }
.mailbox-current { padding-bottom: 14px; border-bottom: 1px solid var(--line-soft); margin-bottom: 14px; }
.mailbox-info, .mailbox-expiry, .mailbox-flags, .folder-nav button, .sidebar-link, .account-row, .toolbar-title, .mailbox-summary, .copy-address { display: flex; align-items: center; }
.mailbox-info, .mailbox-flags { flex-wrap: wrap; gap: 4px 8px; margin-top: 8px; color: var(--muted); font-size: var(--font-caption); }
.mailbox-info { justify-content: space-between; }
.mailbox-expiry { gap: 5px; }
.mailbox-flags .pill, .mailbox-summary .pill { font-size: var(--font-caption); }
.compose-button { width: 100%; }
.sidebar-heading { font-size: var(--font-caption); color: var(--muted); margin: 18px 10px 6px; font-weight: 600; }
.folder-nav { display: grid; gap: 2px; }
.mail-shell .folder-nav button, .mail-shell .sidebar-link { width: 100%; min-height: 40px; padding: 8px 10px; gap: 10px; color: var(--ink-soft); font-size: var(--font-label); border-radius: var(--radius-sm); }
.folder-nav svg, .sidebar-link svg { color: var(--muted); }
.mail-shell .folder-nav button:hover, .mail-shell .sidebar-link:hover { background: var(--surface); color: var(--primary); }
.mail-shell .folder-nav .active { color: var(--primary); font-weight: 650; background: var(--primary-soft); box-shadow: inset 3px 0 var(--primary); }
.folder-nav .active svg, .mail-shell .sidebar-claim { color: var(--primary); }
.folder-nav b { margin-left: auto; font-size: var(--font-control); font-weight: 650; }
.sidebar-manage { border-top: 1px solid var(--line-soft); margin-top: 14px; }
.sidebar-foot { margin-top: auto; padding-block: 20px 6px; }
.account-row { justify-content: space-between; border-top: 1px solid var(--line-soft); padding: 10px 0 4px 10px; margin-top: 8px; color: var(--muted); font-size: var(--font-control); }
.account-row span { min-width: 0; }

.message-panel { border-right: 1px solid var(--line); }
.search-strip { display: flex; flex: none; align-items: center; height: var(--bar-height); padding-inline: var(--gutter); border-bottom: 1px solid var(--line-soft); }
.search-bar { display: flex; width: 100%; align-items: center; border: 1px solid var(--line); border-radius: var(--radius-sm); }
.search-bar:focus-within { border-color: var(--primary); box-shadow: var(--focus-ring); }
.search-bar input { flex: 1; min-width: 0; border: 0; background: none; outline: 0; font-size: var(--font-control); padding: 0; }
.search-bar input::-webkit-search-cancel-button { display: none; }
.search-bar input::placeholder { color: var(--faint); }
.search-bar button, .bulk-actions button, .star-button { display: grid; place-items: center; width: 38px; height: 38px; color: var(--muted); border-radius: var(--radius-sm); flex: none; }
.search-bar button:hover, .bulk-actions button:hover { color: var(--primary); }
.list-head, .bulk-bar, .bulk-actions, .check-wrap, .pagination, .page-navigation, .page-size { display: flex; align-items: center; }
.list-head, .bulk-bar { gap: 12px; min-height: 56px; flex: none; flex-wrap: wrap; padding-inline: var(--gutter); font-size: var(--font-control); color: var(--muted); border-bottom: 1px solid var(--line-soft); }
.list-head .check-wrap span { display: none; }
.list-head h1 { font-size: 20px; margin: 0; color: var(--ink); }
.list-total { font-size: var(--font-caption); }
.refresh { margin-left: auto; margin-right: -8px; }
.bulk-bar { justify-content: space-between; background: var(--primary-soft); color: var(--primary); }
.bulk-actions button { width: 34px; height: 34px; color: var(--ink-soft); }
.mail-shell .bulk-actions button:hover { background: var(--surface); }
.check-wrap, .row-check { gap: 10px; min-height: 36px; cursor: pointer; }
.check-wrap input, .row-check input { height: 15px; width: 15px; margin: 0; }
.message-list { min-height: 0; flex: 1; overflow-y: auto; }
.message-panel > :deep(mail-muse) {
  flex: none;
  align-self: flex-end;
  margin-inline: 8px;
  max-width: min(calc(100% - 16px), 24dvh, 26vw);
}
.message-panel > :deep(mail-muse[side="left"]) { align-self: flex-start; }
:global(body:has([aria-modal="true"]) .message-panel > mail-muse) { display: none; }
@media (max-width: 900px), (max-height: 540px) {
  .message-panel > :deep(mail-muse) { max-width: min(26vw, 14dvh); }
}
.message-row { position: relative; display: flex; border-bottom: 1px solid var(--line-soft); }
.message-row:hover { background: var(--surface-2); }
.message-row.active, .message-row.checked { background: var(--primary-soft); }
.message-row.active::before { content: ''; position: absolute; inset: 0 auto 0 0; width: 3px; background: var(--primary); }
.row-check { flex: none; padding: 10px 12px 0 var(--gutter); display: flex; align-items: flex-start; }
.mail-shell .message-row-main {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 2px;
  padding: 7px var(--gutter);
  text-align: left;
}
.mail-shell .row-check + .message-row-main { padding-left: 0; }
.message-row-main:focus-visible { outline-offset: -3px; }
.message-row-top, .message-sender { display: flex; gap: 7px; align-items: center; min-width: 0; }
.message-row-top i { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--primary); }
.message-subject, .message-sender strong, .preview { min-width: 0; text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
.message-subject { flex: 1; color: var(--ink); font-size: var(--font-body); line-height: 1.3125; font-weight: 550; }
.message-sender { color: var(--ink-soft); font-size: var(--font-control); line-height: 1.35; }
.message-sender strong { font-weight: 500; }
.message-row-top time, .message-sender svg { color: var(--muted); flex: none; font-size: var(--font-caption); }
.unread .message-sender strong, .unread .message-subject { font-weight: 750; color: var(--ink); }
.active .message-subject { color: var(--primary); }
.preview, .danger-text { font-size: var(--font-caption); line-height: 1.38; color: var(--muted); }
.message-row-main:has(+ .star-button) :is(.message-sender, .preview, .danger-text) { padding-right: 30px; }
.star-button { position: absolute; right: calc(var(--gutter) - 7px); bottom: 3px; width: 34px; height: 34px; }
.star-button.starred, .star-button:hover { color: var(--primary); }
.code-badge, .status-badge { padding: 0 6px; line-height: 1.45; border-radius: 5px; color: var(--primary); background: var(--primary-soft); font-size: var(--font-caption); flex: none; }
.active .code-badge, .active .status-badge { background: var(--surface); }
.mail-shell .danger-icon, .danger-text, .status-badge.is-failed { color: var(--coral); }
.mail-shell .danger-icon:hover { color: var(--coral); background: var(--coral-soft); }
.pagination { flex: none; justify-content: space-between; flex-wrap: wrap; gap: 4px; padding: 10px 12px 10px var(--gutter); border-top: 1px solid var(--line-soft); font-size: var(--font-control); color: var(--ink-soft); }
.page-size > span:not(.themed-select) { position: absolute; width: 1px; clip-path: inset(50%); }
.pagination .themed-select { min-height: 34px; padding: 0; font-size: var(--font-control); }
.pagination :deep(.themed-select-trigger) { min-height: 32px; padding: 4px 10px; }
.page-navigation { gap: 4px; font-variant-numeric: tabular-nums; }
.list-status, .reader-empty-inner { display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 10px; }
.list-status { padding: var(--space-10) var(--gutter); font-size: var(--font-label); color: var(--muted); }
.list-status strong { color: var(--ink); font-size: 17px; }
.list-status p, .reader-empty-inner p { margin: 0 0 8px; color: var(--muted); }
.list-empty .empty-art, .list-empty .empty-summary { display: none; }
.list-error, .detail-error { color: var(--coral); }
.detail-error { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none; max-height: 22%; overflow: auto; padding: 10px var(--gutter); background: var(--coral-soft); font-size: var(--font-control); }
.detail-error button { flex: none; }

.reader-panel { container: reader / inline-size; }
.reader-inner { flex: 1; }
.reader-head, .reader-primary-actions, .reader-actions, .sender, .sender-top, .delivery-strip, .reader-footer, .tag-row { display: flex; align-items: center; gap: 8px; }
.reader-head { background: var(--surface-2); position: relative; min-height: var(--bar-height); padding: 10px var(--space-5); border-bottom: 1px solid var(--line-soft); justify-content: space-between; flex-wrap: wrap; }
.reader-primary-actions { flex-wrap: wrap; }
.reader-actions { gap: 2px; }
.reader-actions span, .reader-head .more-toggle, .more-dismiss { display: none; }
.reader-content { min-height: 0; flex: 1; overflow: auto; padding: clamp(22px, 5cqw, 40px); }
.reader-content h1 { margin: 0 0 22px; font-size: clamp(23px, 4.35cqw, 28px); line-height: 1.4; letter-spacing: -.02em; }
.sender { align-items: flex-start; gap: 14px; padding-bottom: var(--space-6); border-bottom: 1px solid var(--line-soft); }
.sender-avatar { display: grid; place-items: center; border-radius: 50%; height: 44px; width: 44px; background: var(--primary-soft); color: var(--primary); font-weight: 700; font-size: var(--font-label); flex: none; }
.sender-info { flex: 1; min-width: 0; font-size: var(--font-control); color: var(--muted); line-height: 1.7; }
.sender-top { justify-content: space-between; flex-wrap: wrap; gap: 2px 12px; }
.sender-top strong { color: var(--ink); font-size: var(--font-body); }
.sender-top time { font-variant-numeric: tabular-nums; font-size: var(--font-caption); }
.code-callout, .magic-callout, .delivery-strip { margin-top: 18px; padding: 14px 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; border-radius: var(--radius-sm); background: var(--primary-soft); font-size: var(--font-control); color: var(--ink-soft); }
.code-callout div, .magic-callout div { flex: 1 1 130px; min-width: 0; }
.code-callout strong { display: block; margin-top: 3px; color: var(--primary); font-size: 21px; letter-spacing: .08em; }
.magic-callout p { margin: 4px 0 0; color: var(--primary); font-size: var(--font-control); overflow-wrap: anywhere; }
.delivery-strip { background: var(--surface-2); }
.mail-html, .mail-text { margin: 24px 0 0; color: var(--ink-soft); font-size: var(--font-body); line-height: 1.8; overflow-wrap: anywhere; }
.mail-text { font-family: inherit; white-space: pre-wrap; }
.attachment-section, .reader-footer { margin-top: 28px; padding-top: 20px; border-top: 1px solid var(--line-soft); }
.attachment-section h3 { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: var(--font-label); }
.attachment-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(224px, 100%), 1fr)); gap: 10px; }
.mail-shell .attachment-card { min-width: 0; max-width: 340px; padding: 12px; display: flex; align-items: center; gap: 12px; border: 1px solid var(--line-soft); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--primary); text-align: left; }
.mail-shell .attachment-card:hover { border-color: var(--primary); }
.attachment-card span { display: grid; flex: 1; min-width: 0; }
.attachment-card strong { color: var(--ink-soft); font-size: var(--font-control); }
.attachment-card small { color: var(--muted); font-size: var(--font-caption); }
.tag-row, .reader-footer { flex-wrap: wrap; margin-top: 18px; }
.tag-row .pill { white-space: normal; font-size: var(--font-caption); }
.reader-empty { overflow: auto; }
.reader-empty-inner { margin: auto; max-width: 440px; padding: 32px 24px; }
.empty-art { color: var(--faint); margin-bottom: 8px; }
.reader-empty h2 { margin: 0; font-size: var(--font-title); }
@container reader (max-width: 482px) {
  .reader-head { padding: 10px 12px; }
  .reader-head .more-toggle { display: grid; position: relative; z-index: 2; }
  .reader-actions { display: none; }
  .reader-actions.open { position: absolute; top: calc(100% - 6px); right: 12px; z-index: 2; display: grid; gap: 0; background: var(--surface); padding: 6px; border: 1px solid var(--line-soft); border-radius: var(--radius); box-shadow: var(--shadow-tight); max-height: calc(100dvh - 150px); overflow: auto; }
  .reader-actions .icon-button { display: flex; justify-content: flex-start; align-items: center; gap: 12px; width: 100%; height: 44px; padding-inline: 14px; font-size: var(--font-label); }
  .reader-actions span { display: inline; }
  .more-dismiss { display: block; position: fixed; inset: 0; z-index: 1; }
  .reader-content { padding: 20px var(--space-4); }
  .reader-content h1 { margin-bottom: 18px; }
  .sender { gap: 10px; padding-bottom: 18px; }
  .sender-avatar { width: 38px; height: 38px; font-size: var(--font-control); }
}
.create-card, .credential-card { width: min(520px, 100%); min-width: 0; max-height: 92dvh; overflow-y: auto; padding: var(--space-6); overflow-wrap: anywhere; }
.create-head, .create-actions, .check-line { display: flex; align-items: center; gap: 10px; }
.create-head { justify-content: space-between; margin-bottom: 18px; }
.create-head h2, .credential-card h2 { font-size: var(--font-title); margin: 0 0 4px; }
.create-head p, .credential-card p, .check-line { font-size: var(--font-control); color: var(--muted); margin: 0; }
.create-card .form-grid { grid-template-columns: minmax(0, 1fr) 135px; align-items: start; }
.create-actions { justify-content: flex-end; }
.credential-card { display: grid; justify-items: center; gap: 12px; text-align: center; }
.success-mark { width: 46px; height: 46px; display: grid; place-items: center; border-radius: 50%; color: var(--primary); background: var(--primary-soft); }
.credential-line { width: 100%; min-width: 0; padding: 12px; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 6px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); text-align: left; }
.credential-line span { grid-column: 1 / -1; font-size: var(--font-caption); color: var(--muted); }
.credential-line strong { font-size: var(--font-body); user-select: all; }
.credential-card .alert { text-align: left; width: 100%; }
.create-wide { width: 100%; }
@media (max-width: 1080px) {
  .mail-shell { --gutter: 14px; grid-template-columns: var(--sidebar-width) 306px minmax(0, 1fr); }
}
@media (max-width: 900px) {
  .mail-shell { grid-template-columns: var(--sidebar-width) minmax(0, 1fr); }
  .message-panel { border-right: 0; }
  .message-panel.reader-open, .reader-empty { display: none; }
  .list-empty .empty-art { display: block; }
  .list-empty .empty-summary { display: block; }
  .list-empty .empty-count { display: none; }
  .list-empty { min-height: 100%; }
  .list-empty strong { font-size: 21px; }
}
@media (max-width: 680px) {
  .mail-shell { grid-template-columns: minmax(0, 1fr); }
  .mail-sidebar { display: none; position: fixed; inset: 0 auto 0 0; z-index: 60; width: min(304px, 88vw); }
  .mail-sidebar.open { display: flex; }
  .mail-sidebar .drawer-close, .toolbar-title .drawer-toggle { display: grid; }
  .drawer-close { margin-left: auto; }
  .mail-shell .drawer-shade { display: block; position: fixed; inset: 0; z-index: 55; background: #06153266; }
  .message-toolbar { display: block; padding: 12px var(--gutter) 0; max-height: 31%; overflow: auto; flex: none; }
  .toolbar-title { gap: 8px; }
  .toolbar-title h1 { margin: 0; font-size: 22px; }
  .drawer-toggle { margin-left: -8px; }
  .write-mobile { margin-left: auto; }
  .mailbox-summary { flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .mail-shell .copy-address { gap: 8px; color: var(--muted); font-size: var(--font-label); text-align: left; min-height: 26px; max-width: 100%; }
  .copy-address span { min-width: 0; }
  .search-strip { height: auto; padding-block: 12px 2px; border: 0; }
  .search-bar input { font-size: var(--font-body); }
  .list-head h1 { display: none; }
  .list-head .check-wrap span { display: inline; }
  .list-head, .bulk-bar { min-height: 48px; }
  .list-total { margin-left: auto; }
  .list-total + .refresh { margin-left: 0; }
  .pagination { padding-bottom: max(10px, env(safe-area-inset-bottom)); }
  .create-card .form-grid { grid-template-columns: minmax(0, 1fr); }
  .create-card, .credential-card { padding: var(--space-5); }
}
@media (max-height: 510px) {
  .mail-shell { min-height: 0; }
  .list-status { padding-block: 16px; }
}
</style>
