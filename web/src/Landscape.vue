<script setup lang="ts">
const { index } = defineProps<{ index: number }>();
const peak = [0.69, 0.55, 0.81, 0.65][index % 4]!;
const phase = index * 1.53;

function point(x: number, y: number) {
  const a = x / 36, b = y / 19;
  const wave = Math.exp(-((a - peak + 0.17 * b) ** 2) / 0.024) * (42 + 6 * Math.cos(phase)) * (1 - b * 0.56);
  const height = 85 + b * 42 - wave - 12 * Math.sin(a * 8 + phase + b * 5)
    - 9 * Math.cos(a * 13 - phase - b * 4) - 5 * Math.cos(a * 4 + b * 8);
  return (a * 240 + b * 22 - 24).toFixed(1) + "," + height.toFixed(1);
}

const rows = Array.from({ length: 20 }, (_, y) => Array.from({ length: 37 }, (_, x) => point(x, y)));
const columns = Array.from({ length: 37 }, (_, x) => rows.map(row => row[x]));
</script>

<template>
  <svg class="landscape" viewBox="0 0 200 112" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient :id="'fade'+index">
        <stop stop-color="white" stop-opacity="0" />
        <stop offset=".25" stop-color="white" stop-opacity=".12" />
        <stop offset=".55" stop-color="white" stop-opacity=".95" />
        <stop offset="1" stop-color="white" />
      </linearGradient>
      <mask :id="'mask'+index"><rect width="200" height="112" :fill="'url(#fade'+index+')'" /></mask>
    </defs>
    <g :mask="'url(#mask'+index+')'" opacity=".82">
      <circle v-for="j in 18" :key="j" fill="currentColor" :cx="(j*j*17+41*j+index*67)%172+16"
        :cy="(j*j*5+j*7+11*index)%43+10" :r="j%3 ? .6 : 1" :opacity=".28+.12*(j%5)" />
      <g stroke="currentColor" stroke-width=".85" fill="none">
        <polyline v-for="(row, k) in rows" :key="'r'+k" :points="row.join(' ')" :opacity=".88-k*.029" />
        <polyline v-for="(col, k) in columns" :key="'c'+k" :points="col.join(' ')" opacity=".26" />
      </g>
    </g>
  </svg>
</template>
