<script setup lang="ts">
import { computed, ref } from "vue";
import { clamp, percent, type Plot } from "./insights";
import { stamp } from "./workers";

const { label, plot } = defineProps<{ label: string; plot: Plot }>();
const points = computed(() => plot.readings.map(p => ({
  ...p, x: plot.end > plot.start ? clamp(100 * (Date.parse(p.t) - plot.start) / (plot.end - plot.start)) : 100,
  y: 100 - clamp(p.value),
})));
const last = computed(() => points.value.at(-1)!);
const recorded = computed(() => points.value.map((p, i, all) => {
  const previous = all[i - 1];
  const gap = previous && plot.maxGap && Date.parse(p.t) - Date.parse(previous.t) > plot.maxGap;
  return (previous && !gap ? "L" : "M") + p.x.toFixed(2) + "," + p.y.toFixed(2);
}).join(" "));
const index = ref<number>();
const active = computed(() => Math.min(index.value ?? points.value.length - 1, points.value.length - 1));
const point = computed(() => points.value[active.value]!);
const description = computed(() => stamp(point.value.t) + " · " + percent(point.value.value));

function hover(event: PointerEvent) {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const x = (event.clientX - box.left) * 100 / box.width;
  let nearest = 0;
  for (const [i, p] of points.value.entries()) {
    if (Math.abs(p.x - x) < Math.abs(points.value[nearest]!.x - x)) nearest = i;
  }
  index.value = nearest;
}
function navigate(event: KeyboardEvent) {
  switch (event.key) {
    case "ArrowUp": case "ArrowRight": index.value = Math.min(points.value.length - 1, active.value + 1); break;
    case "ArrowDown": case "ArrowLeft": index.value = Math.max(0, active.value - 1); break;
    case "Home": index.value = 0; break;
    case "End": index.value = points.value.length - 1; break;
    case "Escape": index.value = undefined; break;
    default: return;
  }
  event.preventDefault();
}
</script>

<template>
  <div class="percent-chart" tabindex="0" role="slider" :aria-label="label" aria-valuemin="1" :aria-valuemax="points.length"
    :aria-valuenow="active + 1" :aria-valuetext="description" @keydown="navigate" @focus="index = active"
    @blur="index = undefined" @pointermove="hover" @pointerleave="index = undefined">
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 50H100" stroke="var(--line)" />
      <line v-if="plot.pace != null" x1="0" y1="100" x2="100" y2="0" stroke="var(--sub)" stroke-dasharray="2 4" />
      <line v-if="plot.projection != null && last.x < 100" :x1="last.x" :y1="last.y" x2="100" :y2="100 - plot.projection"
        stroke="currentColor" stroke-dasharray="5 3" stroke-width="2" />
      <path :d="recorded" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
    </svg>
    <i class="dot" :style="{ left: point.x + '%', top: point.y + '%' }"></i>
    <div v-if="index != null" class="usage-tip panel small" :class="{ left: point.x > 50 }">{{ description }}</div>
  </div>
</template>
