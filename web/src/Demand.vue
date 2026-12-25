<script setup lang="ts">
import { computed, ref } from "vue";
import type { DemandParts, DemandRow } from "../../src/daemon/protocol";
import { change, sortedDemand, trend, type DemandSort } from "./demand";
import DemandChart from "./DemandChart.vue";
import Icon from "./Icon.vue";
import ProjectLink from "./ProjectLink.vue";
import type { Tagged } from "./store";

const props = defineProps<{ rows: Tagged<DemandRow>[] }>();
const sort = ref<DemandSort>("score");
const sorted = computed(() => sortedDemand(props.rows, sort.value));
const labels: Record<keyof DemandParts, string> = {
  incoming: "Incoming issues", prs: "PRs needing action", queued: "Queued", questions: "Questions", assigned: "Assigned to you",
};
</script>

<template>
  <section id="demand">
    <div class="sectionhead between wrap">
      <h2><Icon name="chart" class="sub" :size="20" />Demand</h2>
      <div class="seg">
        <button :aria-pressed="sort === 'score'" @click="sort = 'score'">Most work</button>
        <button :aria-pressed="sort === 'growth'" @click="sort = 'growth'">Fastest growing</button>
      </div>
    </div>
    <div v-if="!rows.length" class="panel empty">No projects</div>
    <div v-else class="panel tablewrap">
      <table>
        <thead><tr>
          <th>Project</th><th>Score</th>
          <th v-for="label in labels" :key="label" class="part-label">{{ label }}</th>
          <th>14-day trend</th><th>Change</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in sorted" :key="row.workspace + '/' + row.project" class="tr">
            <td><ProjectLink :name="row.project" :workspace="row.workspace" labeled /></td>
            <td class="score">{{ row.score }}</td>
            <td v-for="(label, key) in labels" :key="key" class="part" :class="{dim: !row.parts[key]}" :data-label="label">
              {{ row.parts[key] }}
            </td>
            <td class="line"><DemandChart :row="row" /></td>
            <td class="delta" :class="trend(change(row))">{{ change(row) > 0 ? "+" : "" }}{{ change(row) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
