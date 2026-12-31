<script setup>
import { ref, watch } from 'vue';
import { Download, LoaderCircle } from 'lucide-vue-next';
import { hiddenPlugins, hidePlugin, savePlugin } from '../lib/plugins.js';
import { appState } from '../lib/store.js';
import { toast, toastError } from '../lib/toast.js';
import PluginWidget from './PluginWidget.vue';

const props = defineProps({ plugin: Object, options: Object });
const draft = ref({ ...props.options });
const saving = ref(false);
watch(() => props.options, value => { draft.value = { ...value }; });

function restoreLocal() {
  hidePlugin(props.plugin.id, false);
  toast('已在本机恢复显示');
}

async function save(patch) {
  if (saving.value) return;
  saving.value = true;
  try {
    const result = await savePlugin(props.plugin.id, patch);
    appState.meta.plugins[props.plugin.id] = result;
    toast('已保存，其他访客刷新页面后生效');
  } catch (error) {
    draft.value = { ...props.options };
    toastError(error);
  } finally { saving.value = false; }
}
</script>

<template>
  <article class="card plugin-card">
    <div class="preview" :class="{ left: draft.side === 'left' }">
      <span>互动预览</span>
      <PluginWidget :plugin="plugin" :options="draft" preview />
    </div>
    <div class="controls">
      <div class="row">
        <h2>{{ plugin.name }}</h2>
        <button class="toggle" type="button" role="switch" :aria-checked="draft.enabled" :aria-label="`启用${plugin.name}`"
          :disabled="saving" @click="save({ enabled: !draft.enabled })"><span /></button>
      </div>
      <p>{{ plugin.description }}</p>
      <label class="row" :for="`${plugin.id}-size`">显示宽度 <output>{{ draft.size }} px</output></label>
      <input :id="`${plugin.id}-size`" type="range" min="96" max="320" step="1" v-model.number="draft.size" :disabled="saving" @change="save({ size: draft.size })" />
      <div class="row">停靠位置
        <div class="sides">
          <button v-for="(label, side) in { left: '左下角', right: '右下角' }" :key="side" type="button"
            :aria-pressed="side === draft.side" :disabled="saving" @click="save({ side })">{{ label }}</button>
        </div>
      </div>
      <div class="row foot">
        <span aria-live="polite"><LoaderCircle v-if="saving" class="spin" :size="15" />{{ saving ? '正在保存…' : draft.enabled ? '已启用' : '已关闭，仅预览' }}</span>
        <a :href="plugin.src" download><Download :size="16" />下载独立插件</a>
      </div>
      <div v-if="draft.enabled && hiddenPlugins[plugin.id]" class="row local-notice">
        <span>本机已隐藏，其他访客不受影响。</span>
        <button type="button" class="btn sm" @click="restoreLocal">在本机恢复显示</button>
      </div>
    </div>
  </article>
</template>

<style scoped>
.plugin-card { padding:var(--panel-padding); display:grid; grid-template-columns:minmax(0, 360px) minmax(306px, 1fr); gap:clamp(20px,4cqw,48px); align-items:center; max-width:920px; }
.preview { min-width:0; position:relative; display:flex; justify-content:flex-end; align-items:end; background:radial-gradient(var(--line) 1px,transparent 1.5px) 0 0/15px 15px,var(--surface-2); border:1px solid var(--line-soft); border-radius:var(--radius); height:352px; padding:0 8px; }
.preview.left { justify-content:flex-start; }
.preview span { position:absolute; left:16px; top:12px; font-size:13px; color:var(--muted); }
.controls { min-width:0; font-size:15px; }
.row, .foot span, .foot a { display:flex; align-items:center; gap:8px; justify-content:space-between; }
h2 { margin:0; font-size:20px; }
p { color:var(--muted); line-height:1.65; margin:8px 0 24px; }
.toggle { flex:none; background:var(--faint); border:0; padding:3px; height:26px; width:46px; border-radius:99px; }
.toggle span { display:block; width:20px; height:20px; border-radius:50%; background:white; }
.toggle[aria-checked=true] { background:var(--primary); }
.toggle[aria-checked=true] span { margin-left:auto; }
output { color:var(--primary); font-weight:600; font-variant-numeric:tabular-nums; }
.controls input[type=range] { width:100%; height:28px; margin:6px 0 16px; padding:0; cursor:pointer; accent-color:var(--primary); }
.sides { display:flex; padding:3px; background:var(--surface-3); border-radius:10px; }
.sides button { font-size:14px; color:var(--muted); padding:7px 13px; border-radius:8px; background:none; border:0; }
.sides [aria-pressed=true] { color:var(--primary); font-weight:600; background:var(--surface); box-shadow:var(--shadow-tight); }
.row { flex-wrap:wrap; }
.foot { border-top:1px solid var(--line-soft); padding-top:16px; margin-top:22px; font-size:14px; color:var(--muted); }
.foot a { color:var(--primary); }
.local-notice { margin-top:12px; color:var(--muted); font-size:14px; }
@container workspace (max-width:760px) { .plugin-card { grid-template-columns:minmax(0,1fr); } .preview { height:min(352px, 96cqw); } }
</style>
