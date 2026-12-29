<script setup lang="ts">
import { computed, ref } from "vue";
import { grouped } from "./store";
import { hourly, sectionTrends, unpriced, type Breakdown } from "./usage";
import UsageChart from "./UsageChart.vue";

const props = defineProps<{ title: string; rows: Breakdown[]; days: string[]; limit?: number }>();
const trends = computed(() => sectionTrends(props.rows, props.days, props.limit));
const preview = ref<string>();
const pinned = ref<string>();
const highlight = computed(() => preview.value ?? trends.value?.series.find(s => s.key === pinned.value)?.key);
function toggle(key: string) {
  preview.value = undefined;
  pinned.value = pinned.value === key ? undefined : key;
}
</script>

<template>
  <div v-if="trends" class="panel section-trends">
    <div class="usage-legend flex wrap small sub" role="group" :aria-label="'Highlight a series in ' + title">
      <button v-for="s in trends.series" :key="s.key" class="flex" :aria-pressed="pinned === s.key"
        @pointerenter="preview = s.key" @pointerleave="preview = undefined" @focus="preview = s.key" @blur="preview = undefined"
        @click="toggle(s.key)">
        <i class="dot" :style="{ color: s.color }"></i>
        <span>{{ s.name }}<template v-if="grouped && s.workspace"> / {{ s.workspace }}</template>
          <span v-if="unpriced(s)" class="amber"> · cost unknown</span>
        </span>
      </button>
    </div>
    <div :key="days.length" class="usage-charts">
      <UsageChart title="Tokens in + out" metric="split" :section="title" v-bind="trends" :highlight="highlight" />
      <UsageChart title="Estimated cost" metric="costUsd" :section="title" v-bind="trends" :highlight="highlight" />
    </div>
  </div>
  <p v-else class="small sub">{{ hourly(days) ? "Hourly" : "Daily" }} worker totals are unavailable in this report.</p>
</template>
