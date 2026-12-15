<script setup>
import { computed, reactive, ref } from 'vue';
import { FilePlus2, LoaderCircle, Paperclip, Send, Trash2 } from 'lucide-vue-next';
import MailHtmlBody from './MailHtmlBody.vue';
import BaseModal from './BaseModal.vue';
import { api } from '../lib/api.js';
import { toast, toastError } from '../lib/toast.js';
import { bytes, formatRecipients } from '../lib/format.js';
import { appState } from '../lib/store.js';

const props = defineProps({
  mailbox: { type: Object, required: true },
  mode: { type: String, default: 'new' },
  source: { type: Object, default: null },
  draft: { type: Object, default: null }
});
const emit = defineEmits(['close', 'sent', 'saved']);
const busy = ref('');
const files = ref([]);
const existing = ref([...(props.draft?.attachments || [])]);
const removeIds = ref([]);
const forwarding = computed(() => props.mode === 'forward' || props.draft?.is_forward_draft);
const replying = computed(() => props.mode === 'reply' || props.draft?.is_reply_draft);
const quoting = computed(() => forwarding.value || replying.value);
const originalFiles = computed(() => {
  if (!props.source || !quoting.value) return [];
  return (props.source.attachments || []).filter(item => forwarding.value || item.content_id);
});
// The server builds the outgoing quote from the message or draft snapshot.
// Reader HTML may contain private image proxy URLs and is for display only.
const quotePreview = computed(() => {
  if (!quoting.value) return null;
  return props.source || props.draft;
});
const showHtml = ref(Boolean(props.draft?.html_body) && !quoting.value);
const maxUploadMb = computed(() => Number(appState.meta.maxUploadMb) || 30);
const maxUploadBytes = computed(() => maxUploadMb.value * 1024 * 1024);

function defaultText() {
  if (replying.value) return props.draft?.reply_note || '';
  return (forwarding.value ? props.draft?.forward_note : props.draft?.text_body) || '';
}

const form = reactive({
  from: props.draft?.from_address || props.mailbox.address,
  to: formatRecipients(props.draft?.to_addresses) || (props.mode === 'reply' ? props.source?.from_address : '') || '',
  cc: formatRecipients(props.draft?.cc_addresses),
  bcc: formatRecipients(props.draft?.bcc_addresses),
  subject: props.draft?.subject || (props.mode === 'reply' && props.source ? (/^re:/i.test(props.source.subject) ? props.source.subject : `Re: ${props.source.subject}`) : props.mode === 'forward' && props.source ? `Fwd: ${props.source.subject}` : ''),
  text: defaultText(),
  html: props.draft?.html_body || ''
});
const title = computed(() => ({ reply: '回复邮件', forward: '转发邮件', draft: '编辑草稿' }[props.mode] || '写一封新邮件'));
const canSend = computed(() => form.to.trim().length > 0 && !busy.value);

function pickFiles(event) {
  const picked = [...files.value, ...(event.target.files || [])];
  const kept = props.source && quoting.value ? originalFiles.value : existing.value;
  const total = picked.reduce((sum, item) => sum + item.size, 0) + kept.reduce((sum, item) => sum + Number(item.size_bytes || 0), 0);
  event.target.value = '';
  if (picked.length + kept.length > 10 || total > maxUploadBytes.value) {
    toast(`附件最多 10 个，总计不能超过 ${maxUploadMb.value}MB`, 'error');
    return;
  }
  files.value = picked;
}
function removeExisting(item) {
  existing.value = existing.value.filter((entry) => entry.id !== item.id);
  removeIds.value.push(item.id);
}
function payload() {
  const data = new FormData();
  data.append('from', form.from);
  data.append('to', form.to);
  data.append('cc', form.cc);
  data.append('bcc', form.bcc);
  data.append('subject', form.subject);
  data.append(props.mode === 'forward' ? 'forwardNote' : props.mode === 'reply' ? 'replyNote' : 'text', form.text);
  if (!quoting.value) data.append('html', showHtml.value ? form.html : '');
  if (props.mode === 'reply' && props.source) data.append('replyToMessageId', props.source.id);
  if (removeIds.value.length) data.append('removeAttachmentIds', JSON.stringify(removeIds.value));
  for (const file of files.value) data.append('attachments', file, file.name);
  return data;
}
function draftPath() {
  return `/api/${props.mailbox.id}/drafts/${props.draft.id}`;
}
function draftCreatePath() {
  if (props.mode === 'reply') return `/api/${props.mailbox.id}/reply/${props.source.id}/drafts`;
  if (props.mode === 'forward') return `/api/${props.mailbox.id}/forward/${props.source.id}/drafts`;
  return `/api/${props.mailbox.id}/drafts`;
}
function sendPath() {
  if (props.mode === 'draft') return `${draftPath()}/send`;
  if (props.mode === 'reply') return `/api/${props.mailbox.id}/reply/${props.source.id}`;
  if (props.mode === 'forward') return `/api/${props.mailbox.id}/forward/${props.source.id}`;
  return `/api/${props.mailbox.id}/send`;
}
async function saveDraft() {
  busy.value = 'save';
  try {
    const result = props.mode === 'draft'
      ? await api(draftPath(), { method: 'PATCH', body: payload() })
      : await api(draftCreatePath(), { method: 'POST', body: payload() });
    toast(props.mode === 'draft' ? '草稿已更新' : '草稿已保存');
    emit('saved', result);
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
async function send() {
  if (!canSend.value) return;
  busy.value = 'send';
  try {
    if (props.mode === 'draft') await api(draftPath(), { method: 'PATCH', body: payload() });
    const result = await api(sendPath(), {
      method: 'POST',
      body: props.mode === 'draft' ? {} : payload()
    });
    toast('邮件已进入发件队列');
    emit('sent', result);
  } catch (error) { toastError(error); }
  finally { busy.value = ''; }
}
</script>

<template>
  <BaseModal :title="title" :closeable="!busy" wide @close="emit('close')">
    <form id="compose-form" class="compose-form" @submit.prevent="send">
      <div class="compose-topline">
        <label class="field">
          <span>发件地址</span>
          <input v-model.trim="form.from" class="input" type="email" required>
        </label>
        <div class="compose-mode-note">
          <span class="pill green"><Send :size="11" />SMTP 直投</span>
          <small>通过你的 VPS 直接投递邮件。</small>
        </div>
      </div>
      <div class="form-grid compose-addresses">
        <label class="field full">
          <span>收件人</span>
          <input v-model="form.to" class="input" :disabled="mode === 'reply'" :required="mode !== 'reply'" placeholder="多个邮箱地址用逗号分隔">
        </label>
        <label class="field">
          <span>抄送 CC</span>
          <input v-model="form.cc" class="input" placeholder="可选">
        </label>
        <label class="field">
          <span>密送 BCC</span>
          <input v-model="form.bcc" class="input" placeholder="可选">
        </label>
        <label class="field full">
          <span>主题</span>
          <input v-model="form.subject" class="input" maxlength="500" placeholder="这封邮件关于什么？">
        </label>
      </div>
      <label class="field">
        <span>{{ forwarding ? '转发附言（可选）' : '正文' }}</span>
        <textarea v-model="form.text" class="textarea compose-body" maxlength="200000" placeholder="写下邮件内容…"></textarea>
        <small v-if="quoting">{{ forwarding ? '附言' : '回复' }}会放在原文上方，保留原邮件排版与内嵌图片。切换预览方式不会改变发送格式。</small>
      </label>
      <button v-if="!quoting" type="button" class="text-toggle" :aria-expanded="showHtml" @click="showHtml = !showHtml">{{ showHtml ? '收起 HTML 正文' : '添加 HTML 正文（可选）' }}</button>
      <label v-if="showHtml" class="field">
        <span>HTML 正文</span>
        <textarea v-model="form.html" class="textarea mono" rows="7" maxlength="500000" placeholder="<p>你好，……</p>"></textarea>
        <small>服务端会过滤脚本、事件属性和不安全链接。</small>
      </label>

      <section class="attachment-box">
        <div class="row-between">
          <div><strong><Paperclip :size="14" />附件</strong><small>最多 10 个，总计 {{ maxUploadMb }}MB</small></div>
          <label class="btn sm"><FilePlus2 :size="14" />选择文件<input class="sr-only" type="file" multiple @change="pickFiles"></label>
        </div>
        <div v-if="originalFiles.length || existing.length || files.length" class="attachment-list">
          <div v-for="item in originalFiles" :key="item.id" class="attachment-chip">
            <span>{{ item.filename }}</span><small>{{ forwarding ? '随原文转发' : '原文内嵌图片' }} · {{ bytes(item.size_bytes) }}</small>
          </div>
          <div v-for="item in existing" :key="item.id" class="attachment-chip">
            <span>{{ item.filename }}</span><small>{{ bytes(item.size_bytes) }}</small>
            <button type="button" aria-label="移除附件" @click="removeExisting(item)"><Trash2 :size="13" /></button>
          </div>
          <div v-for="(file, index) in files" :key="index" class="attachment-chip">
            <span>{{ file.name }}</span><small>{{ bytes(file.size) }}</small>
            <button type="button" aria-label="移除新附件" @click="files.splice(index, 1)"><Trash2 :size="13" /></button>
          </div>
        </div>
        <p v-else class="muted small">还没有添加附件。</p>
      </section>
    </form>

    <details v-if="quotePreview" class="forward-preview" open>
      <summary>{{ source ? (forwarding ? '转发原文' : '回复原文') : '上次保存的引用内容' }}</summary>
      <div class="forward-content">
        <p v-if="source" class="forward-meta">{{ quotePreview.from_address }} · {{ quotePreview.subject || '(无主题)' }}</p>
        <p v-else class="forward-meta">此处包含上次保存的正文。发送时以上方编辑的内容为准。</p>
        <MailHtmlBody v-if="quotePreview.html_body" :html="quotePreview.html_body" :text="quotePreview.text_body || ''" />
        <pre v-else-if="quotePreview.text_body">{{ quotePreview.text_body }}</pre>
        <p v-else class="muted">原邮件没有可预览的正文。</p>
      </div>
    </details>
    <template #footer>
      <button class="btn ghost" type="button" :disabled="Boolean(busy)" @click="emit('close')">取消</button>
      <button class="btn" type="button" :disabled="Boolean(busy)" @click="saveDraft">
        <LoaderCircle v-if="busy === 'save'" class="spin" :size="15" />{{ mode === 'draft' ? '更新草稿' : '保存草稿' }}
      </button>
      <button class="btn primary" type="submit" form="compose-form" :disabled="!canSend">
        <LoaderCircle v-if="busy === 'send'" class="spin" :size="15" /><Send v-else :size="15" />{{ busy === 'send' ? '正在发送…' : '立即发送' }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.forward-preview { margin-top: 18px; min-width: 0; border: 1px solid var(--line); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
.forward-preview summary { padding: 12px 16px; color: var(--primary); font-weight: 650; cursor: pointer; }
.forward-content { padding: 0 16px 16px; line-height: 1.7; }
.forward-meta { margin: 0 0 12px; padding-bottom: 10px; border-bottom: 1px solid var(--line-soft); color: var(--muted); font-size: var(--font-control); }
.forward-content pre { margin: 0; white-space: pre-wrap; font: inherit; }
.compose-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 18px; }
.compose-topline { border-bottom: 1px solid var(--line-soft); padding-bottom: var(--space-4); display: grid; grid-template-columns: minmax(0, 1fr) minmax(220px, 280px); gap: 18px; align-items: end; }
.compose-mode-note { display: grid; gap: 7px; justify-items: end; color: var(--muted); font-size: var(--font-control); line-height: 1.55; text-align: right; }
.compose-form .field { gap: 7px; font-size: var(--font-label); }
.compose-form .field > span { font-size: var(--font-label); }
.compose-form .field small { font-size: var(--font-control); line-height: 1.55; }
.compose-form .input, .compose-form .textarea { min-height: var(--control-height); padding: 10px 12px; font-size: var(--font-body); font-weight: 400; }
.compose-addresses { gap: 14px 16px; }
.compose-form .compose-body { min-height: clamp(150px, 23vh, 280px); resize: vertical; line-height: 1.72; }
.text-toggle { min-height: 36px; justify-self: start; padding: 4px 0; border: 0; background: none; color: var(--primary); font-size: var(--font-control); font-weight: 650; }
.attachment-box { padding: 16px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface-2); }
.attachment-box .row-between { align-items: flex-start; }
.attachment-box strong { display: flex; align-items: center; gap: 7px; font-size: var(--font-label); }
.attachment-box small { display: block; margin-top: 3px; color: var(--muted); font-size: var(--font-control); line-height: 1.5; }
.attachment-box label.btn:focus-within { outline: 2px solid var(--primary); }
.attachment-box label.btn { cursor: pointer; }
.attachment-list { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 13px; }
.attachment-chip { display: flex; align-items: center; gap: 8px; max-width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--surface); font-size: var(--font-control); }
.attachment-chip span { min-width: 0; overflow-wrap: anywhere; }
.attachment-chip small { margin: 0; white-space: nowrap; }
.attachment-chip button { padding: 6px; display: grid; place-items: center; border: 0; background: none; color: var(--coral); }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
.spin { animation: spin .7s linear infinite; }
@media (max-width: 650px) {
  .compose-form { gap: 16px; }
  .compose-topline { grid-template-columns: minmax(0, 1fr); align-items: start; gap: 10px; }
  .compose-mode-note { max-width: none; justify-items: start; text-align: left; }
  .attachment-box .row-between { align-items: stretch; flex-direction: column; }
  .attachment-box label.btn { align-self: flex-start; }
}
</style>
