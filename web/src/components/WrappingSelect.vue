<script setup>
defineProps({ text: { type: String, default: '' } });
</script>
<template><span class="wrapping-select"><slot /></span></template>
<style scoped>
.wrapping-select { display: flex; min-width: 0; border-radius: var(--radius-sm); }
.wrapping-select :deep(.themed-select) { font-size: var(--font-body); font-weight: 500; color: var(--primary); background-color: inherit; }
</style>
