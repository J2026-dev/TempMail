<script setup>
import { onMounted, ref } from 'vue';

const props = defineProps({ plugin: Object, options: Object, preview: Boolean, docked: Boolean });
defineEmits(['hide']);
const ready = ref(false);
const failed = ref(false);

onMounted(async () => {
  try {
    await import(/* @vite-ignore */ props.plugin.src);
    if (!customElements.get(props.plugin.tag)) throw new Error('Plugin not registered');
    ready.value = true;
  } catch { failed.value = true; }
});
</script>

<template>
  <component v-if="ready && !failed" :is="plugin.tag" :size="options.size" :side="options.side"
    :inline="preview || docked ? '' : null" :dismissible="preview ? null : ''" @muse-error="failed = true" @muse-hide="$emit('hide')" />
  <span v-else-if="preview && failed" role="alert">预览加载失败，请检查插件文件。</span>
</template>
