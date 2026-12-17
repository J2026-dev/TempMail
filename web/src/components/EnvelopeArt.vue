<script setup>
import { useId } from 'vue';

const id = useId();
</script>

<template>
  <svg viewBox="0 0 500 400" aria-hidden="true" fill="none" stroke-linejoin="round" stroke-linecap="round">
    <defs>
      <linearGradient :id="id + '-paper'" x1="0" x2=".6" y2="1">
        <stop stop-color="var(--art-paper-light)" />
        <stop offset="1" stop-color="var(--art-paper-shade)" />
      </linearGradient>
      <linearGradient :id="id + '-fold'" x1=".4" y1="0" x2=".6" y2="1">
        <stop stop-color="var(--art-paper-light)" />
        <stop offset="1" stop-color="var(--art-fold-shade)" />
      </linearGradient>
      <linearGradient :id="id + '-ink'" x1="0" y1="0" x2=".8" y2="1">
        <stop stop-color="var(--art-back)" />
        <stop offset="1" stop-color="var(--art-back-deep)" />
      </linearGradient>
    </defs>

    <ellipse cx="252" cy="360" rx="153" ry="10" fill="currentColor" opacity=".09" />
    <path d="M12 247c35 15 78-1 70-24-8-24-41 14 4 22 86 15 271-24 321-99 16-25 8-42-5-38-18 6-9 47 33-30"
      stroke="currentColor" stroke-width="1.8" stroke-dasharray="5 7" opacity=".74" />
    <g transform="translate(384 24) rotate(-8 45 32)" stroke="var(--art-line)" stroke-width="2">
      <path d="M1 20 94 3 59 69 42 40 30 54 27 33Z" :fill="'url(#' + id + '-paper)'" />
      <path d="m27 33 67-30-52 37-12 14Z" fill="var(--art-back)" />
      <path d="m30 54 17-7-5-7Z" fill="var(--art-fold-shade)" />
    </g>

    <g transform="rotate(-7 244 238)">
      <path d="M93 171 228 65q12-10 25 0l140 106v160H93Z" :fill="'url(#' + id + '-ink)'" stroke="var(--art-line)" stroke-width="2.5" />
      <path d="M98 173 234 70q7-6 14 0l139 104" stroke="var(--art-line-soft)" stroke-width="1.5" />
      <g transform="rotate(14 250 185)">
        <rect x="139" y="79" width="216" height="202" rx="7" fill="var(--art-fold-shade)" stroke="var(--art-line)" stroke-width="2.5" />
        <rect x="134" y="76" width="216" height="201" rx="7" :fill="'url(#' + id + '-paper)'" stroke="var(--art-line)" stroke-width="2.5" />
        <g transform="translate(287 94)">
          <rect width="45" height="53" fill="var(--art-paper-shade)" stroke="var(--art-line)" stroke-width="2.4" stroke-dasharray="1 4" />
          <path d="M6 7h33v39H6z" fill="var(--art-fold-shade)" />
          <circle cx="29" cy="17" r="6" fill="var(--art-paper-light)" />
          <path d="m6 37 17-13 7 6 9-5v21H6Z" fill="var(--art-line-soft)" />
          <path d="M6 44 20 32l7 5 12-5v14H6Z" fill="var(--art-line)" />
        </g>
        <path d="M159 112h48" stroke="var(--art-back)" stroke-width="7" />
        <path d="M159 135h86m-86 24h135m-135 24h104" stroke="var(--art-fold-shade)" stroke-width="6" />
        <g stroke="var(--art-line-soft)" stroke-width="1.5" opacity=".8" transform="rotate(-20 290 147)">
          <circle cx="292" cy="148" r="18" />
          <circle cx="292" cy="148" r="13" />
          <path d="M244 143q9-4 17 0t15 0m-32 6q9-4 17 0t15 0m-32 6q9-4 17 0t15 0" />
        </g>
      </g>
      <path d="m93 171 152 96 148-96v154q0 10-10 10H103q-10 0-10-10Z" :fill="'url(#' + id + '-fold)'" stroke="var(--art-line)" stroke-width="2.6" />
      <path d="m94 174 119 97L94 325Zm297 1L269 271l122 55Z" fill="var(--art-paper-shade)" />
      <path d="m95 327 132-91q17-11 33 0l131 91" fill="var(--art-fold-shade)" opacity=".48" />
      <path d="m95 331 134-91q14-9 28 0l134 91q-2 5-10 5H105q-8 0-10-5Z" :fill="'url(#' + id + '-paper)'" stroke="var(--art-line)" stroke-width="2.4" />
      <path d="M140 320h76" :stroke="'url(#' + id + '-ink)'" stroke-width="6" stroke-dasharray="10 10" />
      <path d="M150 320h76" stroke="var(--art-line-soft)" stroke-width="6" stroke-dasharray="10 10" />
    </g>
    <g fill="currentColor">
      <path d="M90 70q1 17 18 18-17 1-18 18-1-17-18-18 17-1 18-18M449 248q1 13 14 14-13 1-14 14-1-13-14-14 13-1 14-14" />
      <circle cx="68" cy="140" r="4" /><circle cx="322" cy="39" r="3" /><circle cx="423" cy="311" r="3" />
    </g>
    <path d="M56 305h15m-7-7v15m77-269h12m-6-6v12m302 116h13m-6-7v14" stroke="currentColor" stroke-width="2.6" opacity=".65" />
  </svg>
</template>

<style scoped>
svg { --art-paper-light: color-mix(in srgb, var(--surface) 95%, var(--primary)); --art-paper-shade: color-mix(in srgb, var(--surface) 85%, var(--primary)); --art-fold-shade: color-mix(in srgb, var(--surface) 67%, var(--primary)); --art-back: color-mix(in srgb, var(--primary) 76%, var(--ink)); --art-back-deep: color-mix(in srgb, var(--primary) 58%, var(--ink)); --art-line: color-mix(in srgb, var(--primary) 63%, var(--ink)); --art-line-soft: color-mix(in srgb, var(--primary) 65%, var(--surface)); }
</style>
