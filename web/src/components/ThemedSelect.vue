<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, useAttrs, useId, watch } from 'vue';
import { Check, ChevronDown } from 'lucide-vue-next';

defineOptions({ inheritAttrs: false });
const props = defineProps({ modelValue: { default: undefined }, value: { default: undefined }, disabled: Boolean, required: Boolean });
const emit = defineEmits(['update:modelValue', 'change']);
const attrs = useAttrs();
const uid = useId();
const native = ref(null);
const trigger = ref(null);
const menu = ref(null);
const options = ref([]);
const open = ref(false);
const active = ref(-1);
const label = ref('');
const placement = ref({});
const selection = computed(() => props.modelValue !== undefined ? props.modelValue : props.value);
const selectedIndex = computed(() => {
  const index = options.value.findIndex(option => Object.is(option.value, selection.value));
  return index >= 0 ? index : selection.value === undefined && options.value.length ? 0 : -1;
});
const selectedText = computed(() => options.value[selectedIndex.value]?.text || '请选择');
let observer;
let search = '';
let lastKey = 0;

function syncOptions() {
  const previous = options.value;
  const items = Array.from(native.value?.options || [], option => ({
    text: option.label, value: '_value' in option ? option._value : option.value,
    disabled: option.disabled || option.parentElement?.disabled === true
  }));
  const changed = items.length !== previous.length || items.some((option, index) => {
    const old = previous[index];
    return option.text !== old.text || !Object.is(option.value, old.value) || option.disabled !== old.disabled;
  });
  if (changed) {
    options.value = items;
    if (open.value) {
      // Keep a valid active index, and recover when a dynamic update removes or
      // disables it so aria-activedescendant never points to a missing option.
      if (active.value < 0 || active.value >= items.length) {
        const selected = items.findIndex(option => Object.is(option.value, selection.value) && !option.disabled);
        active.value = selected >= 0 ? selected : items.findIndex(option => !option.disabled);
      } else if (items[active.value].disabled) {
        const nextEnabled = items.findIndex((option, index) => index > active.value && !option.disabled);
        active.value = nextEnabled >= 0 ? nextEnabled : items.findIndex(option => !option.disabled);
      }
      if (active.value >= 0) reveal();
    }
  }
  syncLabel();
}
function syncLabel() {
  label.value = attrs['aria-label'] || Array.from(native.value?.labels || [], el => el.querySelector(':scope > span')?.textContent || el.textContent).join(' ').trim();
}
function close() { open.value = false; }
function position() {
  const rect = trigger.value.getBoundingClientRect();
  const below = innerHeight - rect.bottom - 12;
  const above = rect.top - 12;
  const upwards = below < 220 && above > below;
  const width = Math.min(Math.max(rect.width, 160), innerWidth - 16);
  placement.value = {
    left: `${Math.max(8, Math.min(rect.left, innerWidth - width - 8))}px`, width: `${width}px`,
    maxHeight: `${Math.max(48, Math.min(320, upwards ? above : below))}px`,
    ...(upwards ? { bottom: `${innerHeight - rect.top + 6}px` } : { top: `${rect.bottom + 6}px` })
  };
}
function reveal() { nextTick(() => menu.value?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })); }
function show() {
  if (props.disabled) return;
  syncOptions();
  active.value = options.value[selectedIndex.value]?.disabled ? -1 : selectedIndex.value;
  if (active.value < 0) active.value = options.value.findIndex(option => !option.disabled);
  position();
  open.value = true;
  reveal();
}
function choose(index) {
  if (index < 0 || options.value[index]?.disabled) return;
  native.value.selectedIndex = index;
  native.value.dispatchEvent(new Event('change', { bubbles: true }));
  close();
  trigger.value.focus({ preventScroll: true });
}
function changed(event) {
  const option = options.value[event.target.selectedIndex];
  emit('update:modelValue', option?.value);
  emit('change', event);
}
function move(step) {
  const size = options.value.length;
  for (let i = 1; i <= size; i++) {
    const index = ((active.value + step * i) % size + size) % size;
    if (!options.value[index].disabled) { active.value = index; reveal(); return; }
  }
}
function keydown(event) {
  if (props.disabled) return;
  if (event.key === 'Escape' && open.value) { event.preventDefault(); event.stopPropagation(); close(); return; }
  if (event.key === 'Tab') { close(); return; }
  if (['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '].includes(event.key)) {
    event.preventDefault();
    const wasOpen = open.value;
    if (!wasOpen) show();
    if (event.key === 'Home') { active.value = -1; move(1); }
    else if (event.key === 'End') { active.value = options.value.length; move(-1); }
    else if (wasOpen && event.key === 'ArrowDown') move(1);
    else if (wasOpen && event.key === 'ArrowUp') move(-1);
    else if (wasOpen && (event.key === 'Enter' || event.key === ' ')) choose(active.value);
    return;
  }
  if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    if (!open.value) show();
    search = Date.now() - lastKey > 700 ? event.key : search + event.key;
    lastKey = Date.now();
    const index = options.value.findIndex(option => !option.disabled && option.text.toLocaleLowerCase().startsWith(search.toLocaleLowerCase()));
    if (index >= 0) { active.value = index; reveal(); }
  }
}
function outside(event) { if (!trigger.value?.contains(event.target) && !menu.value?.contains(event.target)) close(); }
function scrolled(event) { if (open.value && !menu.value?.contains(event.target)) close(); }
function invalid(event) { event.preventDefault(); trigger.value?.focus(); show(); }
watch(() => props.disabled, value => { if (value) close(); });
onMounted(() => {
  syncOptions();
  observer = new MutationObserver(syncOptions);
  observer.observe(native.value, {
    childList: true, subtree: true, characterData: true,
    attributes: true, attributeFilter: ['disabled', 'label', 'value']
  });
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('resize', close);
  window.addEventListener('scroll', scrolled, true);
});
// Vue may update an option's DOM properties (not attributes), especially for a
// dynamic :value binding. MutationObserver cannot see those changes, so refresh
// options after Vue patches this component as well. syncOptions avoids replacing
// the reactive array when its contents are unchanged.
onUpdated(syncOptions);
onBeforeUnmount(() => {
  observer?.disconnect();
  document.removeEventListener('pointerdown', outside, true);
  window.removeEventListener('resize', close);
  window.removeEventListener('scroll', scrolled, true);
});
</script>

<template>
  <span :class="['themed-select', attrs.class]" :style="attrs.style">
    <select ref="native" :value="selection" :disabled="disabled" :required="required" :name="attrs.name"
      :id="`${uid}-native`" class="themed-select-native" tabindex="-1" aria-hidden="true" @change="changed" @invalid="invalid" @focus="trigger?.focus()"><slot /></select>
    <button ref="trigger" type="button" class="themed-select-trigger" role="combobox" :id="attrs.id"
      :disabled="disabled" :aria-label="label || undefined" :aria-labelledby="attrs['aria-labelledby']"
      :aria-describedby="attrs['aria-describedby']" :aria-invalid="attrs['aria-invalid']" :aria-required="required || undefined"
      :aria-expanded="open" :aria-controls="`${uid}-options`" aria-haspopup="listbox"
      :aria-activedescendant="open && active >= 0 ? `${uid}-option-${active}` : undefined"
      @click="open ? close() : show()" @keydown="keydown" @blur="close">
      <span>{{ selectedText }}</span><ChevronDown :size="16" aria-hidden="true" />
    </button>
    <Teleport to="body">
      <div v-if="open" ref="menu" :id="`${uid}-options`" class="themed-select-menu" role="listbox"
        :aria-label="label || undefined" :style="placement" @pointerdown.prevent>
        <div v-for="(option, index) in options" :key="index" :id="`${uid}-option-${index}`"
          class="themed-select-option" role="option" :aria-selected="index === selectedIndex" :aria-disabled="option.disabled"
          :data-active="index === active" @pointermove="!option.disabled && (active = index)" @click.stop="choose(index)">
          <span>{{ option.text }}</span><Check v-if="index === selectedIndex" :size="16" aria-hidden="true" />
        </div>
      </div>
    </Teleport>
  </span>
</template>

<style>
.themed-select, .post-ui .themed-select { position: relative; display: inline-flex; min-width: 0; width: 100%; padding: 0; background-image: none; border: 1px solid var(--line); border-radius: var(--radius-sm); background-color: var(--surface); color: var(--ink); }
.themed-select:focus-within { border-color: var(--primary); box-shadow: var(--focus-ring); }
.themed-select:has(button:disabled) { background-color: var(--surface-3); opacity: .65; }
.themed-select-trigger { display: flex; justify-content: space-between; align-items: center; gap: 10px; width: 100%; min-width: 0; min-height: 44px; padding: 9px 11px; border: 0; border-radius: inherit; color: inherit; background: transparent; text-align: left; font: inherit; }
.themed-select-trigger > span { min-width: 0; overflow-wrap: anywhere; }
.themed-select-trigger > svg { flex: none; }
.themed-select-trigger:focus-visible { outline: none; }
.themed-select-native { position: absolute; width: 1px; height: 1px; padding: 0; margin: 0; clip-path: inset(50%); overflow: hidden; pointer-events: none; }
.themed-select-menu { position: fixed; z-index: 200; overflow: auto; overscroll-behavior: contain; padding: 5px; border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--surface); color: var(--ink); box-shadow: var(--shadow-tight); font: 400 var(--font-control)/1.5 var(--sans); }
.themed-select-option { display: flex; justify-content: space-between; align-items: center; gap: 12px; min-height: 40px; padding: 8px 10px; border-radius: calc(var(--radius-sm) - 3px); cursor: pointer; overflow-wrap: anywhere; }
.themed-select-option > span { min-width: 0; }
.themed-select-option > svg { flex: none; }
.themed-select-option[aria-selected="true"] { color: var(--primary); font-weight: 600; }
.themed-select-option[data-active="true"] { background: var(--primary-soft); color: var(--primary); }
.themed-select-option[aria-disabled="true"] { color: var(--muted); opacity: .55; cursor: not-allowed; }
</style>
