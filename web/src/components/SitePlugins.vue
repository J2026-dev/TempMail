<script setup>
import { computed } from 'vue';
import { appState } from '../lib/store.js';
import { hidePlugin, visiblePlugins } from '../lib/plugins.js';
import { toast } from '../lib/toast.js';
import PluginWidget from './PluginWidget.vue';

defineProps({ docked: Boolean });
const active = computed(() => visiblePlugins(appState));
function dismiss(id) {
  hidePlugin(id, true);
  toast('已在本机隐藏，可在「用户设置 → 账户」恢复');
}
</script>

<template>
  <PluginWidget v-for="plugin in active" :key="plugin.id" :plugin="plugin"
    :options="appState.meta.plugins[plugin.id]" :docked="docked" @hide="dismiss(plugin.id)" />
</template>
