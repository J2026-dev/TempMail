<script setup>
import { Inbox } from 'lucide-vue-next';
defineProps({ title: { type: String, default: '这里还没有内容' }, text: { type: String, default: '稍后再来看看，或创建一个新的项目。' } });
</script>
<template>
  <div class="empty-state">
    <span class="empty-icon"><Inbox :size="22" /></span>
    <strong>{{ title }}</strong>
    <p>{{ text }}</p>
    <slot />
  </div>
</template>
