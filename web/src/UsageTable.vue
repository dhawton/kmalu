<script setup lang="ts">
import { computed, ref } from "vue";
import { hourly, count, sorted, tokens, type Breakdown, type Column, type Summary } from "./usage";
import Icon from "./Icon.vue";
import UsageTrends from "./UsageTrends.vue";
import UsageModelDetails from "./UsageModelDetails.vue";
import ProjectLink from "./ProjectLink.vue";
import UsageEstimate from "./UsageEstimate.vue";
import WorkspaceTag from "./WorkspaceTag.vue";

const props = defineProps<{ title: string; label: "Model" | "Project" | "Worker"; rows: Breakdown[]; days?: string[] }>();
defineEmits<{ trends: [model: string] }>();
const open = ref(new Set<string>());
function toggle(name: string) {
  if (open.value.has(name)) open.value.delete(name);
  else open.value.add(name);
}
function isModel(row: Breakdown): row is Summary["models"][number] {
  return "details" in row;
}
const columns = {
  name: props.label, ...(props.label === "Worker" ? { use: "Use" } : {}), turns: "Turns", input: "Tokens in", output: "Tokens out",
  cacheRead: "Cache read", cacheWrite: "Cache write", costUsd: "Estimated cost",
};
const column = ref<Column>("turns");
const ascending = ref(false);
const expanded = ref(false);
const ordered = computed(() => sorted(props.rows, column.value, ascending.value));
const limited = computed(() => props.label === "Worker" && ordered.value.length > 10 && !expanded.value);
function sort(key: Column) {
  ascending.value = column.value === key ? !ascending.value : key === "name" || key === "use";
  column.value = key;
}
</script>

<template>
  <section>
    <div class="sectionhead">
      <h2><Icon class="sub" :name="label === 'Worker' ? 'people' : label === 'Project' ? 'layers' : 'star'" :size="19" />{{ title }}</h2>
    </div>
    <UsageTrends v-if="rows.length && days" :title="title" :rows="ordered" :days="days" :limit="label === 'Worker' ? 10 : undefined" />
    <div v-if="!rows.length" class="panel empty">No workers in this range</div>
    <div v-else class="panel tablewrap usage-table">
      <table :aria-label="title">
        <thead><tr>
          <th v-for="(heading, key) in columns" :key="key" scope="col"
            :aria-sort="column === key ? ascending ? 'ascending' : 'descending' : undefined">
            <button @click="sort(key)">{{ heading }}<Icon v-if="column === key" :name="ascending ? 'up' : 'down'" :size="14" /></button>
          </th>
        </tr></thead>
        <tbody>
          <template v-for="row in limited ? ordered.slice(0, 10) : ordered" :key="JSON.stringify([row.workspace, row.name, row.project])">
            <tr class="tr" :class="{ 'model-open': open.has(row.name) }">
              <td>
                <ProjectLink v-if="label === 'Project'" :name="row.name" :workspace="row.workspace!" labeled />
                <button v-else-if="isModel(row)" class="model-toggle flex" :aria-expanded="open.has(row.name)" @click="toggle(row.name)">
                  <Icon :name="open.has(row.name) ? 'down' : 'right'" class="sub" /><strong>{{ row.name }}</strong>
                </button>
                <template v-else>
                  <i v-if="label === 'Model'" class="dot" :style="{ color: row.color }"></i> <strong>{{ row.name }}</strong>
                  <template v-if="label === 'Worker'">
                    <span class="sub"> / {{ row.project || 'Other' }}</span><WorkspaceTag :name="row.workspace!" />
                    <div class="dim small">{{ row.models?.join(", ") }}</div>
                  </template>
                </template>
              </td>
              <td v-if="label === 'Worker'" class="worker-use" data-label="Use">{{ row.use }}</td>
              <td v-for="key in (['turns', 'input', 'output', 'cacheRead', 'cacheWrite'] as const)" :key="key" :data-label="columns[key]">
                {{ count(row[key]) }}
                <div v-if="key === 'output' && row.reasoning" class="small dim">incl. {{ count(row.reasoning) }} reasoning</div>
              </td>
              <td :data-label="columns.costUsd"><UsageEstimate :row="row" show-source /></td>
            </tr>
            <tr v-if="isModel(row) && open.has(row.name)" class="model-breakdown">
              <td :colspan="Object.keys(columns).length">
                <div class="between wrap">
                  <strong>{{ count(tokens(row)) }} tokens</strong>
                  <button class="flex small mint" @click="$emit('trends', row.name)"><Icon name="chart" />Show {{ days && hourly(days) ? "hourly" : "daily" }} trends</button>
                </div>
                <UsageModelDetails :model="row" />
              </td>
            </tr>
          </template>
        </tbody>
      </table>
      <button v-if="label === 'Worker' && rows.length > 10" class="btn ghost" @click="expanded = !expanded">
        {{ limited ? 'Show all ' + count(rows.length) : 'Show top 10' }}
      </button>
    </div>
  </section>
</template>
