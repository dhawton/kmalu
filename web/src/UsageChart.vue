<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { compact, count, dateLabel, estimated, money, tokens, unpriced, type Daily, type Summary } from "./usage";
import { grouped } from "./store";

const props = defineProps<{
  metric: "tokens" | "costUsd" | "workers";
  title: string;
  days: Daily[];
  series: Summary["series"];
  filtered: boolean;
}>();
const gradient = useId();
const hovered = ref<number>();
const focused = ref<number>();
const index = computed(() => hovered.value ?? focused.value ?? props.days.length - 1);
const selected = computed(() => props.days[index.value]!);
const showing = computed(() => hovered.value !== undefined || focused.value !== undefined);
function navigate(event: KeyboardEvent) {
  const i = index.value;
  switch (event.key) {
    case "ArrowUp": case "ArrowRight": focused.value = Math.min(i + 1, props.days.length - 1); break;
    case "ArrowDown": case "ArrowLeft": focused.value = Math.max(i - 1, 0); break;
    case "Home": focused.value = 0; break;
    case "End": focused.value = props.days.length - 1; break;
    case "Escape": focused.value = undefined; break;
    default: return;
  }
  hovered.value = undefined;
  event.preventDefault();
}
const peak = computed(() => {
  const max = Math.max(...props.days.map(d => props.metric === "tokens" ? tokens(d) : d[props.metric]));
  const step = Math.max(props.metric === "costUsd" ? 0.01 : 1, 10 ** Math.floor(Math.log10(max / 4)));
  return Math.max(1, Math.ceil(max / (step * 2))) * step * 2;
});
const tick = (v: number) => props.metric === "costUsd" ? (v % 1 ? money(v) : "$" + compact(v)) : compact(v);
const tokenLines = [
  { label: "Combined", color: "mint", dash: "", value: tokens },
  { label: "In", color: "blue", dash: "6 4", value: (d: Daily) => d.input },
  { label: "Out", color: "purple", dash: "1 4", value: (d: Daily) => d.output },
];
const workerLine = { label: "Workers", color: "blue", dash: "", value: (d: Daily) => d.workers };
const lines = computed(() => {
  const step = 100 / props.days.length;
  const series = props.metric === "tokens" ? tokenLines : props.metric === "workers" ? [workerLine] : [];
  return series.map(line => {
    const heights = props.days.map(d => line.value(d) * 100 / peak.value);
    // Horizontal controls keep the curve between adjacent values, including days with zero tokens.
    const path = heights.map((h, i) => {
      const x = step * (i + 0.5);
      const y = 100 - h;
      return i ? `C${x - step * .65} ${100 - heights[i - 1]!} ${x - step * .35} ${y} ${x} ${y}` : `M${x} ${y}`;
    }).join(" ");
    return { ...line, heights, path };
  });
});
const description = computed(() => {
  const d = selected.value;
  return [dateLabel(d.day), ...lines.value.map(l => l.label + " " + count(l.value(d))),
    ...(props.metric === "costUsd" ? [estimated(d)] : [])].join(", ");
});
</script>

<template>
  <div class="usage-chart">
    <div class="between">
      <h3>{{ title }}</h3>
      <span v-if="metric === 'workers' && filtered" class="small sub">All models</span>
    </div>
    <div class="usage-plot" :class="{ dense: days.length > 30 }" role="slider" tabindex="0" :aria-label="title + ' by day'" :aria-valuemin="1"
      :aria-valuemax="days.length" :aria-valuenow="index + 1" :aria-valuetext="description"
      @focus="focused = index" @blur="focused = undefined" @keydown="navigate" @pointerleave="hovered = undefined">
      <div v-for="n in [0, 1, 2]" :key="n" class="usage-gridline" :style="{ bottom: n * 50 + '%' }">
        <span>{{ tick(peak * n / 2) }}</span>
      </div>
      <svg v-if="lines.length" viewBox="0 0 100 100" preserveAspectRatio="none" :class="lines[0]!.color">
        <linearGradient :id="gradient" x2="0" y2="1">
          <stop stop-color="currentColor" stop-opacity=".24" />
          <stop offset="1" stop-color="currentColor" stop-opacity=".01" />
        </linearGradient>
        <path :fill="`url(#${gradient})`" :d="lines[0]!.path + ' V100 H' + 50 / days.length + ' Z'" />
        <path v-for="l in lines" :key="l.label" :class="l.color" :d="l.path" fill="none" stroke="currentColor"
          :stroke-dasharray="l.dash || undefined" stroke-width="2" stroke-linecap="round" vector-effect="non-scaling-stroke" />
      </svg>
      <div v-for="(d, i) in days" :key="d.day" class="usage-day" :class="{ active: showing && index === i }"
        @pointerenter="hovered = i" @pointerdown="hovered = i">
        <template v-if="lines.length">
          <i v-for="l in lines" :key="l.label" class="dot" :class="l.color" :style="{ bottom: l.heights[i] + '%' }"></i>
        </template>
        <span v-else-if="unpriced(d)" class="amber">?</span>
        <template v-else v-for="s in series" :key="s.key">
          <i v-if="d.parts.has(s.key)" :style="{ color: s.color, height: d.parts.get(s.key)!.costUsd * 100 / peak + '%' }"></i>
        </template>
      </div>
      <div v-if="showing" class="usage-tip panel small" :class="{ left: index >= days.length / 2 }">
        <div class="between"><strong>{{ dateLabel(selected.day) }}</strong>
          <template v-if="metric === 'costUsd'">{{ estimated(selected) }}</template>
        </div>
        <div v-for="l in lines" :key="l.label" class="between">
          <span :class="l.color">{{ l.label }}</span>{{ count(l.value(selected)) }}
        </div>
        <template v-if="metric === 'costUsd'">
          <div v-for="[key, part] in selected.parts" :key="key" class="between">
            <span>{{ part.name }}<span v-if="grouped && part.workspace"> / {{ part.workspace }}</span></span>
            {{ estimated(part) }}
          </div>
        </template>
      </div>
    </div>
    <div class="usage-axis between dim">
      <span>{{ dateLabel(days[0]!.day) }}</span><span>{{ dateLabel(days[Math.floor(days.length / 2)]!.day) }}</span><span>Today</span>
    </div>
    <div v-if="metric === 'tokens'" class="usage-legend flex wrap small sub">
      <span v-for="l in lines" :key="l.label" class="flex">
        <svg width="22" height="8" :class="l.color" aria-hidden="true">
          <path d="M1 4H21" stroke="currentColor" stroke-width="2" stroke-linecap="round" :stroke-dasharray="l.dash || undefined" />
        </svg>{{ l.label }}
      </span>
    </div>
    <div v-if="metric === 'costUsd'" class="usage-legend flex wrap small sub">
      <span v-for="s in series" :key="s.key" class="flex">
        <i class="dot" :style="{ color: s.color }"></i>{{ s.name }}<template v-if="grouped && s.workspace"> / {{ s.workspace }}</template>
      </span>
    </div>
  </div>
</template>
