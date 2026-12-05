<script setup>
import { computed, ref, watch } from 'vue';
import { Image as ImageIcon } from 'lucide-vue-next';

const props = defineProps({ html: { type: String, required: true } });
const showRemote = ref(false);
watch(() => props.html, () => { showRemote.value = false; });

function secureRemoteUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  return '';
}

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
    const url = secureRemoteUrl(remote);
    const source = image.getAttribute('src');
    image.removeAttribute('data-blocked-src');
    image.removeAttribute('srcset');
    if (url) {
      remoteCount++;
      if (showRemote.value) {
        image.setAttribute('referrerpolicy', 'no-referrer');
        image.setAttribute('src', url);
      } else image.replaceWith(placeholder('远程图片未加载', image));
    } else if (!/^\/api\/(?:admin\/mailboxes\/[\da-f-]+\/(?:messages|sent)\/[\da-f-]+\/attachments|[\da-f-]+\/(?:attachments|sent-attachments))\/[\da-f-]+\?inline=1$/i.test(source || '')) {
      image.replaceWith(placeholder(remote ? '图片地址不支持 HTTPS' : '图片不可用', image));
    }
  }
  return { body: template.innerHTML, remoteCount };
});

function onImageError(event) {
  const image = event.target;
  if (image?.tagName === 'IMG') image.replaceWith(placeholder('图片加载失败', image));
}
</script>

<template>
  <div class="mail-html-panel">
    <div v-if="rendered.remoteCount" class="mail-image-toolbar">
      <button class="btn sm" type="button" @click="showRemote = !showRemote">
        <ImageIcon :size="15" />{{ showRemote ? '隐藏远程图片' : '加载远程图片' }}
      </button>
      <small v-if="!showRemote">加载可能向发件方暴露你的 IP 或打开记录。</small>
    </div>
    <div class="mail-html-content" @error.capture="onImageError" v-html="rendered.body"></div>
  </div>
</template>

<style scoped>
.mail-image-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding-bottom: 10px; margin-bottom: 12px; border-bottom: 1px solid var(--line-soft); }
.mail-image-toolbar small { color: var(--muted); font-size: 12px; }
.mail-html-content { max-width: 100%; overflow-x: auto; }
.mail-html-content :deep(img) { max-width: 100%; height: auto; }
.mail-html-content :deep(a) { color: var(--primary); text-decoration: underline; }
.mail-html-content :deep(table) { max-width: 100%; border-collapse: collapse; }
.mail-html-content :deep(.mail-image-placeholder) { display: inline-block; padding: 4px 7px; border: 1px dashed var(--line); border-radius: 5px; color: var(--muted); background: var(--surface-2); font-size: 11px; }
</style>
