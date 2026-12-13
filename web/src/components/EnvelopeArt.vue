<script setup>
import { useId } from 'vue';

const id = useId();
</script>

<template>
  <svg viewBox="0 0 500 400" aria-hidden="true" fill="none" stroke-linejoin="round" stroke-linecap="round">
    <defs>
      <linearGradient :id="id + '-paper'" x1="0" x2=".6" y2="1">
        <stop stop-color="#fff" />
        <stop offset="1" stop-color="#e5edf9" />
      </linearGradient>
      <linearGradient :id="id + '-fold'" x1=".4" y1="0" x2=".6" y2="1">
        <stop stop-color="#f9fbff" />
        <stop offset="1" stop-color="#c1d3ec" />
      </linearGradient>
      <linearGradient :id="id + '-ink'" x1="0" y1="0" x2=".8" y2="1">
        <stop stop-color="#284c7c" />
        <stop offset="1" stop-color="#0b2244" />
      </linearGradient>
    </defs>

    <ellipse cx="252" cy="360" rx="153" ry="10" fill="currentColor" opacity=".09" />
    <path d="M12 247c35 15 78-1 70-24-8-24-41 14 4 22 86 15 271-24 321-99 16-25 8-42-5-38-18 6-9 47 33-30"
      stroke="currentColor" stroke-width="1.8" stroke-dasharray="5 7" opacity=".74" />
    <g transform="translate(384 24) rotate(-8 45 32)" stroke="#112f59" stroke-width="2">
      <path d="M1 20 94 3 59 69 42 40 30 54 27 33Z" :fill="'url(#' + id + '-paper)'" />
      <path d="m27 33 67-30-52 37-12 14Z" fill="#183b68" />
      <path d="m30 54 17-7-5-7Z" fill="#93accf" />
    </g>

    <g transform="rotate(-7 244 238)">
      <path d="M93 171 228 65q12-10 25 0l140 106v160H93Z" :fill="'url(#' + id + '-ink)'" stroke="#102b50" stroke-width="2.5" />
      <path d="M98 173 234 70q7-6 14 0l139 104" stroke="#57759a" stroke-width="1.5" />
      <g transform="rotate(14 250 185)">
        <rect x="139" y="79" width="216" height="202" rx="7" fill="#aec5e3" stroke="#163761" stroke-width="2.5" />
        <rect x="134" y="76" width="216" height="201" rx="7" :fill="'url(#' + id + '-paper)'" stroke="#163761" stroke-width="2.5" />
        <g transform="translate(287 94)">
          <rect width="45" height="53" fill="#e0ebf8" stroke="#244b7c" stroke-width="2.4" stroke-dasharray="1 4" />
          <path d="M6 7h33v39H6z" fill="#b0c9e8" />
          <circle cx="29" cy="17" r="6" fill="#fff" />
          <path d="m6 37 17-13 7 6 9-5v21H6Z" fill="#547bab" />
          <path d="M6 44 20 32l7 5 12-5v14H6Z" fill="#112f59" />
        </g>
        <path d="M159 112h48" stroke="#14365f" stroke-width="7" />
        <path d="M159 135h86m-86 24h135m-135 24h104" stroke="#b0c6e2" stroke-width="6" />
        <g stroke="#355a8b" stroke-width="1.5" opacity=".8" transform="rotate(-20 290 147)">
          <circle cx="292" cy="148" r="18" />
          <circle cx="292" cy="148" r="13" />
          <path d="M244 143q9-4 17 0t15 0m-32 6q9-4 17 0t15 0m-32 6q9-4 17 0t15 0" />
        </g>
      </g>
      <path d="m93 171 152 96 148-96v154q0 10-10 10H103q-10 0-10-10Z" :fill="'url(#' + id + '-fold)'" stroke="#102b50" stroke-width="2.6" />
      <path d="m94 174 119 97L94 325Zm297 1L269 271l122 55Z" fill="#e7effa" />
      <path d="m95 327 132-91q17-11 33 0l131 91" fill="#8ba8cf" opacity=".48" />
      <path d="m95 331 134-91q14-9 28 0l134 91q-2 5-10 5H105q-8 0-10-5Z" :fill="'url(#' + id + '-paper)'" stroke="#102b50" stroke-width="2.4" />
      <path d="M140 320h76" :stroke="'url(#' + id + '-ink)'" stroke-width="6" stroke-dasharray="10 10" />
      <path d="M150 320h76" stroke="#83a1c8" stroke-width="6" stroke-dasharray="10 10" />
    </g>
    <g fill="currentColor">
      <path d="M90 70q1 17 18 18-17 1-18 18-1-17-18-18 17-1 18-18M449 248q1 13 14 14-13 1-14 14-1-13-14-14 13-1 14-14" />
      <circle cx="68" cy="140" r="4" /><circle cx="322" cy="39" r="3" /><circle cx="423" cy="311" r="3" />
    </g>
    <path d="M56 305h15m-7-7v15m77-269h12m-6-6v12m302 116h13m-6-7v14" stroke="currentColor" stroke-width="2.6" opacity=".65" />
  </svg>
</template>
