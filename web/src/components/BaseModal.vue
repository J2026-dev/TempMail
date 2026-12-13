<script setup>
import { onBeforeUnmount, onMounted } from 'vue';
import { X } from 'lucide-vue-next';

const props = defineProps({
  title: { type: String, default: '' },
  wide: { type: Boolean, default: false },
  post: Boolean,
  closeable: { type: Boolean, default: true }
});
const emit = defineEmits(['close']);
function close() { if (props.closeable) emit('close'); }
function onKey(event) { if (event.key === 'Escape') close(); }
onMounted(() => window.addEventListener('keydown', onKey));
onBeforeUnmount(() => window.removeEventListener('keydown', onKey));
</script>

<template>
  <Teleport to="body">
    <Transition name="modal" appear>
      <div class="modal-backdrop" @mousedown.self="close">
        <section class="modal-panel" :class="{ wide, 'post-ui': post }" role="dialog" aria-modal="true" :aria-label="title">
          <header v-if="title || closeable" class="modal-head">
            <div><span v-if="!post" class="eyebrow">WORKSPACE</span><h2>{{ title }}</h2></div>
            <button v-if="closeable" class="icon-button" type="button" aria-label="关闭" @click="close"><X :size="18" /></button>
          </header>
          <div class="modal-body"><slot /></div>
          <footer v-if="$slots.footer" class="modal-foot"><slot name="footer" /></footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>
