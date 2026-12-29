<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { compact, count, dateLabel, estimated, money, tokens, unpriced, type Daily, type Summary } from "./usage";
import { grouped } from "./store";

const props = defineProps<{
  metric: "tokens" | "costUsd" | "workers";
  title: string;
  days: Daily[];
  series: Summary["series"];
}>();
const gradient = useId();
const hovered = ref<number>();
const values = computed(() => props.days.map(d => props.metric === "tokens" ? tokens(d) : d[props.metric]));
const peak = computed(() => {
  const max = Math.max(...values.value);
  const step = Math.max(props.metric === "costUsd" ? 0.01 : 1, 10 ** Math.floor(Math.log10(max / 4)));
  return Math.max(1, Math.ceil(max / (step * 2))) * step * 2;
});
const points = computed(() => values.value.map((v, i) =>
  (i + 0.5) * 100 / props.days.length + "," + (100 - v * 100 / peak.value)).join(" "));
const selected = computed(() => hovered.value === undefined ? undefined : props.days[hovered.value]);
const tick = (v: number) => props.metric === "costUsd" ? (v % 1 ? money(v) : "$" + compact(v)) : compact(v);
function height(day: Daily, key: string) {
  const part = day.parts.get(key);
  if (!part) return;
  return (props.metric === "tokens" ? tokens(part) : part.costUsd) * 100 / peak.value + "%";
}
</script>

<template>
  <div class="usage-chart">
    <h3>{{ title }}</h3>
    <div class="usage-plot" aria-hidden="true" @pointerleave="hovered = undefined">
      <div v-for="n in [0, 1, 2]" :key="n" class="usage-gridline" :style="{ bottom: n * 50 + '%' }">
        <span>{{ tick(peak * n / 2) }}</span>
      </div>
      <svg v-if="metric === 'workers'" viewBox="0 0 100 100" preserveAspectRatio="none" class="blue">
        <linearGradient :id="gradient" x2="0" y2="1">
          <stop stop-color="currentColor" stop-opacity=".28" />
          <stop offset="1" stop-color="currentColor" stop-opacity="0" />
        </linearGradient>
        <polygon :fill="`url(#${gradient})`" :points="`${50 / days.length},100 ${points} ${100 - 50 / days.length},100`" />
        <polyline :points="points" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke" />
      </svg>
      <div v-for="(d, i) in days" :key="d.day" class="usage-day" @pointerenter="hovered = i" @pointerdown="hovered = i">
        <i v-if="metric === 'workers'" class="dot blue" :style="{ bottom: d.workers * 100 / peak + '%' }"></i>
        <span v-else-if="metric === 'costUsd' && unpriced(d)" class="amber">?</span>
        <template v-else v-for="s in series" :key="s.key">
          <i v-if="d.parts.has(s.key)" :style="{ color: s.color, height: height(d, s.key) }"></i>
        </template>
      </div>
      <div v-if="selected" class="usage-tip panel small" :class="{ left: hovered! >= days.length / 2 }">
        <div class="between"><strong>{{ dateLabel(selected.day) }}</strong>
          {{ metric === 'costUsd' ? estimated(selected) : count(metric === 'tokens' ? tokens(selected) : selected.workers) }}
        </div>
        <template v-if="metric !== 'workers'">
          <div v-for="[key, part] in selected.parts" :key="key" class="between">
            <span>{{ part.name }}<span v-if="grouped && part.workspace"> / {{ part.workspace }}</span></span>
            {{ metric === 'tokens' ? count(tokens(part)) : estimated(part) }}
          </div>
        </template>
      </div>
    </div>
    <div class="usage-axis between dim">
      <span>{{ dateLabel(days[0]!.day) }}</span><span>{{ dateLabel(days[Math.floor(days.length / 2)]!.day) }}</span><span>Today</span>
    </div>
  </div>
</template>
