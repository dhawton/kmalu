<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, useId } from "vue";
import type { DemandRow } from "../../src/daemon/protocol";
import { change, chart, trend } from "./demand";

const props = defineProps<{ row: DemandRow; large?: boolean }>();
const gradient = useId();
const svg = ref<SVGSVGElement>();
const width = ref(props.large ? 650 : 120);
const plot = computed(() => chart(props.row.history, width.value, !!props.large));

// Keep labels and markers the same size as the project chart resizes.
let observer: ResizeObserver | undefined;
onMounted(() => {
  if (!props.large || !svg.value) return;
  observer = new ResizeObserver(([entry]) => {
    if (entry?.contentRect.width) width.value = entry.contentRect.width;
  });
  observer.observe(svg.value);
});
onUnmounted(() => observer?.disconnect());
</script>

<template>
  <svg ref="svg" role="img" :aria-label="'Daily demand, oldest first, ' + row.history.join(', ')"
    :class="large ? 'history mint' : ['spark', trend(change(row))]" :viewBox="`0 0 ${width} ${plot.height}`"
    :width="large ? '100%' : width" :height="plot.height">
    <defs>
      <linearGradient :id="gradient" x2="0" y2="1">
        <stop stop-color="currentColor" stop-opacity=".24" />
        <stop offset="1" stop-color="currentColor" stop-opacity="0" />
      </linearGradient>
    </defs>
    <g v-if="large" fill="var(--muted)" font-size="11">
      <g v-for="tick in plot.ticks" :key="tick.value">
        <text :y="tick.y + 4">{{ tick.value }}</text>
        <line :x1="plot.left" :x2="plot.right" :y1="tick.y" :y2="tick.y" stroke="var(--line)" />
      </g>
      <text v-if="plot.points.length > 1" :x="plot.left" :y="plot.height - 3">{{ plot.points.length - 1 }}d ago</text>
      <text :x="plot.right" :y="plot.height - 3" text-anchor="end">Today</text>
    </g>
    <template v-if="plot.points.length > 1">
      <polygon :fill="`url(#${gradient})`" :points="`${plot.left},${plot.base} ${plot.line} ${plot.right},${plot.base}`" />
      <polyline fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"
        :stroke-width="large ? 2.3 : 1.6" :points="plot.line" />
    </template>
    <circle v-for="p in plot.points" :key="p.daysAgo" :cx="p.x" :cy="p.y" :r="large ? 3 : 2.4"
      fill="currentColor" :opacity="large || !p.daysAgo ? 1 : 0">
      <title>{{ p.daysAgo ? p.daysAgo + "d ago" : "Today" }} · {{ p.value }}</title>
    </circle>
  </svg>
</template>
