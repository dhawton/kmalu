<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { compact, count, dateLabel, estimated, money, tokens, unpriced, type Daily, type Series } from "./usage";
import { stamp, timeLabel, turnPositions } from "./workers";
import { grouped } from "./store";

const props = defineProps<{
  metric: "tokens" | "costUsd" | "workers" | "split";
  title: string;
  days: (Daily & { model?: string; changed?: boolean })[];
  runningCost?: boolean;
  colors?: Map<string, string>;
  series: Series[];
  filtered?: boolean;
  section?: string;
  highlight?: string;
}>();
const gradient = useId();
const hovered = ref<number>();
const focused = ref<number>();
const index = computed(() => Math.min(hovered.value ?? focused.value ?? Infinity, props.days.length - 1));
const unit = computed(() => props.days[0]?.model !== undefined ? "turn" : props.days[0]?.day.includes("T") ? "hour" : "day");
const positions = computed(() => unit.value === "turn" ? turnPositions(props.days.map(d => d.day)) : undefined);
const midnight = computed(() => props.days.findIndex((d, i) => i > 0 && d.day.slice(0, 10) !== props.days[i - 1]!.day.slice(0, 10)));
const axis = computed(() => {
  const days = props.days;
  const first = days[0]!.day, middle = days[Math.floor(days.length / 2)]!.day, last = days.at(-1)!.day;
  if (unit.value === "turn") {
    const midTime = new Date((Date.parse(first) + Date.parse(last)) / 2).toISOString();
    return [...new Set([first, midTime, last].map(timeLabel))];
  }
  if (unit.value === "hour") return [first.slice(11) + ":00", middle.slice(11) + ":00", "Now"];
  return [dateLabel(first), dateLabel(middle), "Today"];
});
const selected = computed(() => props.days[index.value]!);
const pointLabel = computed(() => unit.value === "turn" ? stamp(selected.value.day) + " · Turn " + (index.value + 1) : dateLabel(selected.value.day));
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
  const max = Math.max(...props.days.map(d => props.metric === "tokens" ? tokens(d)
    : props.metric === "split" ? Math.max(0, ...[...d.parts.values()].map(tokens)) : d[props.metric]));
  const step = Math.max(props.metric === "costUsd" ? 0.01 : 1, 10 ** Math.floor(Math.log10(max / 4)));
  return Math.max(1, Math.ceil(max / (step * 2))) * step * 2;
});
const tick = (v: number) => props.metric === "costUsd" ? (v % 1 ? money(v) : "$" + compact(v)) : compact(v);
const tokenLines = [
  { key: "total", label: "Combined", color: "var(--mint)", dash: "", value: tokens },
  { key: "input", label: "In", color: "var(--blue)", dash: "6 4", value: (d: Daily) => d.input },
  { key: "output", label: "Out", color: "var(--purple)", dash: "1 4", value: (d: Daily) => d.output },
];
const costLine = { key: "cost", label: "Estimated cost", color: "var(--cyan)", dash: "", value: (d: Daily) => d.costUsd };
const workerLine = { key: "workers", label: "Workers", color: "var(--blue)", dash: "", value: (d: Daily) => d.workers };
const label = (s: Series) => s.name + (grouped.value && s.workspace ? " / " + s.workspace : "");
const lines = computed(() => {
  const step = 100 / props.days.length;
  const series = props.runningCost ? [costLine] : props.metric === "tokens" ? tokenLines : props.metric === "workers" ? [workerLine]
    : props.metric === "split" ? props.series.map(s => ({
      key: s.key, label: label(s), color: s.color, dash: "",
      value: (day: Daily) => {
        const part = day.parts.get(s.key);
        return part ? tokens(part) : 0;
      },
    })) : [];
  return series.map(line => {
    const heights = props.days.map(d => line.value(d) * 100 / peak.value);
    // Horizontal controls keep the curve between adjacent values, including days with zero tokens.
    const start = props.runningCost ? props.days.findIndex(d => !unpriced(d)) : 0;
    const path = heights.map((h, i) => {
      if (start < 0 || i < start) return "";
      const x = positions.value?.[i]?.x ?? step * (i + 0.5);
      const width = positions.value && i ? x - positions.value[i - 1]!.x : step;
      const y = 100 - h;
      return i > start ? `C${x - width * .65} ${100 - heights[i - 1]!} ${x - width * .35} ${y} ${x} ${y}` : `M${x} ${y}`;
    }).join(" ");
    const left = positions.value?.[start]?.x ?? (start + .5) * step;
    return { ...line, heights, path, start, left };
  });
});
const readings = computed(() => {
  const d = selected.value;
  if (props.metric === "workers" || props.metric === "tokens") {
    return lines.value.map(l => ({ ...l, text: count(l.value(d)) }));
  }
  if (props.runningCost) return [];
  return props.series.flatMap(s => {
    const part = d.parts.get(s.key);
    if (!part) return [];
    const partial = part.unpricedTurns && !unpriced(part) ? " · " + count(part.unpricedTurns) + " unpriced" : "";
    return [{ key: s.key, color: s.color, label: label(s), text: props.metric === "split" ? count(tokens(part)) : estimated(part) + partial }];
  });
});
const sum = computed(() => props.metric === "costUsd" ? estimated(selected.value) +
  (props.runningCost && selected.value.unpricedTurns && !unpriced(selected.value) ? " · partial" : "")
  : props.metric === "split" ? count(tokens(selected.value)) : "");
const description = computed(() => [pointLabel.value, selected.value.model, sum.value,
  ...readings.value.map(r => r.label + " " + r.text)].filter(Boolean).join(", "));
</script>

<template>
  <div class="usage-chart">
    <div class="between">
      <h3>{{ title }}</h3>
      <span v-if="metric === 'workers' && filtered" class="small sub">All models</span>
    </div>
    <div class="usage-plot" :class="{ dense: days.length > 30 }" role="slider" tabindex="0" :aria-label="[section, title + ' by ' + unit].filter(Boolean).join(' · ')" :aria-valuemin="1"
      :aria-valuemax="days.length" :aria-valuenow="index + 1" :aria-valuetext="description"
      @focus="focused = index" @blur="focused = undefined" @keydown="navigate" @pointerleave="hovered = undefined">
      <div v-for="n in [0, 1, 2]" :key="n" class="usage-gridline" :style="{ bottom: n * 50 + '%' }">
        <span>{{ tick(peak * n / 2) }}</span>
      </div>
      <svg v-if="lines.length" viewBox="0 0 100 100" preserveAspectRatio="none" :style="{ color: lines[0]!.color }">
        <linearGradient :id="gradient" x2="0" y2="1">
          <stop stop-color="currentColor" stop-opacity=".24" />
          <stop offset="1" stop-color="currentColor" stop-opacity=".01" />
        </linearGradient>
        <path v-if="metric !== 'split' && lines[0]!.start >= 0" :fill="`url(#${gradient})`" :d="lines[0]!.path + ' V100 H' + lines[0]!.left + ' Z'" />
        <path v-for="l in lines" :key="l.key" :style="{ color: l.color }" :d="l.path"
          :opacity="highlight && highlight !== l.key ? .12 : 1" fill="none" stroke="currentColor"
          :stroke-dasharray="l.dash || undefined" stroke-width="2" stroke-linecap="round" vector-effect="non-scaling-stroke" />
      </svg>
      <div v-for="(d, i) in days" :key="i" class="usage-day" :style="positions?.[i]?.cell" :class="{ active: showing && index === i }"
        @pointerenter="hovered = i" @pointerdown="hovered = i">
        <span v-if="d.changed" class="model-change" :style="{ color: colors?.get(d.model!), left: positions?.[i]?.offset }"></span>
        <span v-if="runningCost && unpriced(d)" class="amber">?</span>
        <template v-else-if="lines.length">
          <i v-for="l in lines" :key="l.key" class="dot"
            :style="{ color: l.color, left: positions?.[i]?.offset, bottom: l.heights[i] + '%', opacity: highlight && highlight !== l.key ? .12 : 1 }"></i>
        </template>
        <span v-else-if="unpriced(d)" class="amber">?</span>
        <template v-else v-for="s in series" :key="s.key">
          <i v-if="d.parts.has(s.key)" :style="{ color: s.color, opacity: highlight && highlight !== s.key ? .15 : 1, height: d.parts.get(s.key)!.costUsd * 100 / peak + '%' }"></i>
        </template>
      </div>
      <div v-if="showing" class="usage-tip panel small" :class="{ left: index >= days.length / 2 }">
        <div class="between"><strong>{{ pointLabel }}</strong>
          {{ sum }}
        </div>
        <div v-if="selected.model">{{ selected.model }}</div>
        <div v-for="r in readings" :key="r.key" class="between">
          <span class="flex"><i class="dot" :style="{ color: r.color }"></i>{{ r.label }}</span>{{ r.text }}
        </div>
      </div>
    </div>
    <div class="usage-axis between dim">
      <span v-for="(label, i) in axis" :key="i">{{ label }}</span>
      <span v-if="unit === 'hour' && midnight > 0" class="midnight" :style="{ left: `clamp(36px, ${(midnight + .5) * 100 / days.length}%, 100% - 36px)` }">
        {{ dateLabel(days[midnight]!.day) }}
      </span>
    </div>
    <div v-if="metric === 'tokens'" class="usage-legend flex wrap small sub">
      <span v-for="l in lines" :key="l.key" class="flex">
        <svg width="22" height="8" :style="{ color: l.color }" aria-hidden="true">
          <path d="M1 4H21" stroke="currentColor" stroke-width="2" stroke-linecap="round" :stroke-dasharray="l.dash || undefined" />
        </svg>{{ l.label }}
      </span>
    </div>
    <div v-if="metric === 'costUsd' && !section && !runningCost" class="usage-legend flex wrap small sub">
      <span v-for="s in series" :key="s.key" class="flex">
        <i class="dot" :style="{ color: s.color }"></i>{{ label(s) }}<template v-if="s.turns && s.unpricedTurns === s.turns"> · cost unknown</template>
      </span>
    </div>
  </div>
</template>
