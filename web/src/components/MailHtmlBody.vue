<script setup>
import { computed, ref, watch } from 'vue';
import { Image as ImageIcon } from 'lucide-vue-next';
import { appState } from '../lib/store.js';
import { repairMailContrast } from '../lib/mail-contrast.js';
const contrastObservers = new WeakMap();
const vMailContrast = {
  mounted(element) {
    repairMailContrast(element);
    const observer = new MutationObserver(() => repairMailContrast(element));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    contrastObservers.set(element, observer);
  },
  updated: repairMailContrast,
  unmounted(element) { contrastObservers.get(element)?.disconnect(); }
};

const props = defineProps({
  html: { type: String, required: true },
  text: { type: String, default: '' }
});
const plainText = computed(() => (props.text || '').trim());
const showText = ref(false);
const showRemote = ref(appState.meta.autoLoadRemoteImages === true);
const proxyImagePath = /^\/api\/mail-image\?p=[\w-]{1,5600}&s=[\w-]{43}$/;
watch(() => [props.html, appState.meta.autoLoadRemoteImages], () => {
  showRemote.value = appState.meta.autoLoadRemoteImages === true;
});

function placeholder(label, image) {
  const note = document.createElement('span');
  note.className = 'mail-image-placeholder';
  const alt = image.getAttribute('alt')?.trim();
  note.textContent = alt ? `${label}：${alt}` : label;
  return note;
}

const rendered = computed(() => {
  // The API sanitizes the HTML. A template is inert while image URLs are inspected.
  const template = document.createElement('template');
  template.innerHTML = props.html;
  let remoteCount = 0;
  for (const image of template.content.querySelectorAll('img')) {
    const remote = image.getAttribute('data-blocked-src');
    const url = proxyImagePath.test(remote || '') ? remote : '';
    const source = image.getAttribute('src');
    image.removeAttribute('data-blocked-src');
    image.removeAttribute('srcset');
    if (url) {
      remoteCount++;
      if (showRemote.value) {
        image.setAttribute('referrerpolicy', 'no-referrer');
        image.setAttribute('loading', 'lazy');
        image.setAttribute('src', url);
      } else image.replaceWith(placeholder('远程图片未加载', image));
    } else if (!/^\/api\/(?:admin\/mailboxes\/[\da-f-]+\/(?:messages|sent)\/[\da-f-]+\/attachments|[\da-f-]+\/(?:attachments|sent-attachments))\/[\da-f-]+\?inline=1$/i.test(source || '')) {
      image.replaceWith(placeholder('图片不可用', image));
    }
  }
  for (const block of template.content.querySelectorAll('div[data-blocked-background]')) {
    const url = block.getAttribute('data-blocked-background');
    block.removeAttribute('data-blocked-background');
    const canLoad = proxyImagePath.test(url || '');
    if (canLoad) remoteCount++;
    if (block.childElementCount || block.textContent.trim()) {
      if (canLoad && showRemote.value) {
        block.style.backgroundImage = `url("${url}")`;
        block.style.backgroundSize = 'cover';
        block.style.backgroundPosition = 'center';
      }
      continue;
    }
    // Empty artwork blocks advertised fixed heights, even when nothing loaded.
    // Render them as responsive images rather than leaving the original spacer.
    if (!canLoad || !showRemote.value) {
      block.remove();
      continue;
    }
    const image = template.content.ownerDocument.createElement('img');
    image.className = 'mail-decoration';
    image.alt = '';
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    image.src = url;
    const width = block.style.getPropertyValue('width');
    if (/^\d+px$/.test(width)) block.style.setProperty('--mail-decoration-width', width);
    block.style.removeProperty('width');
    block.style.removeProperty('height');
    block.style.removeProperty('padding');
    block.removeAttribute('width');
    block.removeAttribute('height');
    block.classList.add('mail-decoration-block');
    block.replaceChildren(image);
  }
  return { body: template.innerHTML, remoteCount };
});

function onImageError(event) {
  const image = event.target;
  if (image?.tagName !== 'IMG') return;
  if (image.classList.contains('mail-decoration')) image.parentElement?.remove();
  else image.replaceWith(placeholder('图片加载失败', image));
}
</script>

<template>
  <div class="mail-html-panel">
    <div v-if="plainText || rendered.remoteCount" class="mail-image-toolbar" aria-label="正文显示选项">
      <button v-if="plainText" class="btn sm" type="button" @click="showText = !showText">
        {{ showText ? '查看图文' : '查看纯文本' }}
      </button>
      <template v-if="!showText && rendered.remoteCount">
        <button class="btn sm" type="button" @click="showRemote = !showRemote">
          <ImageIcon :size="15" />{{ showRemote ? '隐藏远程图片' : '加载远程图片' }}
        </button>
        <small v-if="!showRemote">图片由服务器加载，发件方仍可能知道邮件已被打开。</small>
      </template>
    </div>
    <pre v-if="showText && plainText" class="mail-plain-content">{{ plainText }}</pre>
    <div v-else v-mail-contrast class="mail-html-content" @error.capture="onImageError" v-html="rendered.body"></div>
  </div>
</template>

<style scoped>
.mail-image-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-bottom: 10px; margin-bottom: 12px; border-bottom: 1px solid var(--line-soft); }
.mail-image-toolbar small { color: var(--muted); font-size: 12px; }
.mail-plain-content { margin: 0; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.mail-html-content { max-width: 100%; overflow-x: auto; overflow-wrap: break-word; word-break: normal; }
.mail-html-content :deep(div) { min-width: 0; max-width: 100%; }
.mail-html-content :deep(.mail-decoration-block) { width: 100%; max-width: min(100%, var(--mail-decoration-width, 100%)); }
.mail-html-content :deep(.mail-decoration) { display: block; width: 100%; height: auto; }
.mail-html-content :deep(img) { max-width: 100%; height: auto; }
.mail-html-content :deep(a) { color: var(--primary); text-decoration: underline; }
.mail-html-content :deep(table) { max-width: 100%; }
.mail-html-content :deep(th), .mail-html-content :deep(td) { overflow-wrap: normal; }
.mail-html-content :deep(.mail-image-placeholder) { display: inline-block; padding: 4px 7px; border: 1px dashed var(--line); border-radius: 5px; color: var(--muted); background: var(--surface-2); font-size: 11px; }
</style>
