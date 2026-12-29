<script setup lang="ts">
import { computed } from "vue";
import type { Space } from "./store";
import { clamp, machinePlot, percent } from "./insights";
import Icon from "./Icon.vue";
import PercentChart from "./PercentChart.vue";

const { space } = defineProps<{ space: Space }>();
const labels = { cpuPercent: "CPU", memPercent: "Memory", diskPercent: "Disk" };
const metrics = computed(() => {
  const report = space.machine;
  if (!report?.now) return [];
  const { history, now } = report;
  return (Object.keys(labels) as (keyof typeof labels)[]).map(key => ({
    label: labels[key], value: now[key], plot: machinePlot(history, now, key),
  }));
});
</script>

<template>
  <section class="machine-stats">
    <div class="sectionhead between wrap">
      <h2><Icon class="sub" name="mac" :size="20" />Machine</h2>
      <span v-if="space.machine" class="small sub">
        {{ space.machine.host.os }} · {{ space.machine.host.cores }} cores
        <template v-if="space.machine.now?.watts != null"> · {{ space.machine.now.watts }} W</template>
        <template v-if="space.machine.now?.celsius != null"> · {{ space.machine.now.celsius }} °C</template>
      </span>
    </div>
    <p v-if="space.reportErrors.machine" class="note amber" role="alert">{{ space.reportErrors.machine }}</p>
    <div v-if="metrics.length" class="panel usage-charts">
      <div v-for="m in metrics" :key="m.label" class="usage-chart" :class="m.value >= 85 ? 'amber' : 'mint'">
        <div class="between">
          <h3>{{ m.label }}</h3>
          <span class="flex">
            <span v-if="m.value >= 85" class="pill"><Icon name="alert" :size="13" />High</span>
            <strong>{{ percent(m.value) }}</strong>
          </span>
        </div>
        <div class="meter" aria-hidden="true"><i :style="{ width: clamp(m.value) + '%' }"></i></div>
        <PercentChart :plot="m.plot" :label="m.label + ' over the last 24 hours'" />
        <div class="between small sub"><span>24h ago</span><span>12h ago</span><span>Now</span></div>
      </div>
    </div>
    <div v-else-if="!space.reportErrors.machine" class="panel empty" role="status">
      {{ space.machine ? "No machine readings yet" : "Loading machine stats…" }}
    </div>
  </section>
</template>
