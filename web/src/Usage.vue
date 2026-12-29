<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { grouped, live, send, shown, store } from "./store";
import { change, compact, count, dateLabel, estimated, groups, ranges, summarize, tokens, unpriced, wider, type Group, type Range } from "./usage";
import UsageInsights from "./UsageInsights.vue";
import Icon from "./Icon.vue";
import UsageEstimate from "./UsageEstimate.vue";
import UsageChart from "./UsageChart.vue";
import UsageTable from "./UsageTable.vue";
import WorkspaceFilter from "./WorkspaceFilter.vue";

const range = ref<Range>(7);
const period = computed(() => range.value === 24 ? "Hourly" : "Daily");
const rangeLabel = (n: Range) => n === 24 ? "24 hours" : n + " days";
const group = ref<Group>("model");
const model = ref("");
const trends = ref<HTMLElement>();
const picker = ref<HTMLSelectElement>();
function filterTrends(name: string) {
  model.value = name;
  if (name) group.value = "use";
  picker.value?.focus({ preventScroll: true });
}
function showTrends(name: string) {
  filterTrends(name);
  trends.value?.scrollIntoView();
}
const showDaily = ref(false);
const online = computed(() => shown.value.filter(s => live(s.name)));
function refresh() {
  const history = wider(range.value);
  for (const s of online.value) {
    s.usageError = "";
    send(range.value === 24 ? { type: "usage", hours: 24 } : { type: "usage", days: range.value }, s.name);
    if (history) send({ type: "usage", days: history }, s.name);
  }
}
watch([range, online], refresh);
let timer: number;
onMounted(() => {
  refresh();
  timer = window.setInterval(refresh, 60000);
});
onUnmounted(() => window.clearInterval(timer));

const errors = computed(() => shown.value.filter(s => s.usageError));
const report = computed(() => {
  const n = range.value;
  const history = wider(n);
  const sources = shown.value.flatMap(s => {
    const report = s.usage[n];
    return report ? [{ workspace: s.name, report, past: s.past, history: history ? s.usage[history] : undefined }] : [];
  });
  if (!sources.length || sources.length !== shown.value.length) return;
  if (sources.some(s => s.report.days.at(-1) !== sources[0]!.report.days.at(-1))) return;
  return summarize(sources, group.value, model.value);
});
watch(report, data => {
  if (data && model.value && !data.models.some(m => m.name === model.value)) model.value = "";
});
const dates = computed(() => report.value?.days.map(d => d.day) ?? []);
const headings = { input: "Tokens in", output: "Tokens out", costUsd: "Estimated cost", turns: "Turns", workers: "Workers" };
const metrics = computed(() => {
  if (!report.value) return [];
  const { total, previous } = report.value;
  return (Object.keys(headings) as (keyof typeof headings)[]).map(key => {
    const value = total[key];
    const price = key === "costUsd";
    const unknown = price && (unpriced(total) || (previous && unpriced(previous)));
    return {
      name: headings[key], change: unknown ? "" : change(value, previous?.[key]),
      value: price ? estimated(total) : key === "turns" || key === "workers" ? count(value) : compact(value),
      exact: price ? estimated(total) : count(value),
    };
  });
});
</script>

<template>
  <div id="usage">
    <div class="between wrap pagehead">
      <h1>Usage</h1>
      <WorkspaceFilter />
    </div>
    <UsageInsights v-if="shown.length && store.live" />
    <div class="between wrap sectionhead usage-heading">
      <h2><Icon class="sub" name="layers" :size="20" />Totals</h2>
      <div class="seg" role="group" aria-label="Date range">
        <button v-for="n in ranges" :key="n" :aria-pressed="range === n" @click="range = n">{{ rangeLabel(n) }}</button>
      </div>
    </div>
    <p v-for="s in errors" :key="s.name" role="alert" class="note amber">{{ s.name }} · {{ s.usageError }}</p>
    <div v-if="!shown.length || !store.live" class="panel empty" role="status">Waiting for the workspace to come online…</div>
    <div v-else-if="!report" class="panel empty" role="status">
      <button v-if="errors.length" class="btn" @click="refresh">Try again</button>
      <template v-else>Loading usage…</template>
    </div>
    <div v-else-if="!report.total.turns" class="panel empty" role="status">
      <Icon name="chart" :size="21" />No usage recorded in the last {{ rangeLabel(range) }}
    </div>
    <template v-else>
      <div class="panel usage-summary">
        <div v-for="m in metrics" :key="m.name">
          <span class="sub">{{ m.name }}</span>
          <div class="flex wrap">
            <strong :title="m.exact">{{ m.value }}</strong>
            <span v-if="m.change" class="small sub">{{ m.change }}</span>
          </div>
        </div>
      </div>
      <div class="usage-notes between wrap small sub">
        <span>{{ dateLabel(report.days[0]!.day) }} – {{ dateLabel(report.days.at(-1)!.day) }}
          <template v-if="report.previous"> · vs. previous {{ rangeLabel(range) }}</template>
        </span>
        <span class="flex wrap">
          <span v-if="report.total.login">Subscription usage estimated at API prices</span>
          <span v-if="report.total.unpricedTurns" class="amber">{{ count(report.total.unpricedTurns) }} {{ report.total.unpricedTurns === 1 ? 'turn has' : 'turns have' }} no price</span>
        </span>
      </div>
      <section ref="trends" class="usage-trends">
        <div class="sectionhead between wrap">
          <h2><Icon class="sub" name="chart" :size="20" />{{ period }} trends</h2>
          <div class="flex wrap trend-controls">
            <div class="flex small model-filter" :class="{ mint: model }">
              <select ref="picker" aria-label="Filter token and cost trends by model" :value="model"
                @change="filterTrends(($event.target as HTMLSelectElement).value)">
                <option value="">All models</option>
                <option v-for="m in report.models" :key="m.name" :value="m.name">{{ m.name }}</option>
              </select>
              <button v-if="model" class="flex" aria-label="Clear model filter" @click="filterTrends('')"><Icon name="x" :size="14" />Clear</button>
            </div>
            <div class="seg" role="group" :aria-label="'Group ' + period.toLowerCase() + ' values and estimated cost by'">
              <button v-for="(label, key) in groups" :key="key" :aria-pressed="group === key" @click="group = key">{{ label }}</button>
            </div>
          </div>
        </div>
        <div class="panel">
          <div :key="range" class="usage-charts">
            <UsageChart title="Tokens" metric="tokens" :days="report.days" :series="report.series" :filtered="!!model" />
            <UsageChart title="Estimated cost" metric="costUsd" :days="report.days" :series="report.series" :filtered="!!model" />
            <UsageChart title="Workers" metric="workers" :days="report.days" :series="report.series" :filtered="!!model" />
          </div>
          <details class="usage-details" @toggle="showDaily = ($event.target as HTMLDetailsElement).open">
            <summary class="small sub">{{ period }} values by {{ group }}</summary>
            <div v-if="showDaily" class="tablewrap">
              <table :aria-label="period + ' values'">
                <thead><tr><th>{{ range === 24 ? "Hour" : "Day" }} / {{ group }}</th><th>Tokens in</th><th>Tokens out</th><th>Combined</th><th>Est. cost</th></tr></thead>
                <tbody v-for="d in report.days" :key="d.day">
                  <tr>
                    <td>
                      <strong>{{ dateLabel(d.day) }}</strong>
                      <span class="small sub">{{ count(d.workers) }} {{ d.workers === 1 ? 'worker' : 'workers' }}{{ model ? ' (all models)' : '' }}</span>
                    </td>
                    <td>{{ count(d.input) }}</td>
                    <td>{{ count(d.output) }}</td>
                    <td>{{ count(tokens(d)) }}</td>
                    <td><UsageEstimate :row="d" /></td>
                  </tr>
                  <tr v-for="[key, part] in d.parts" :key="key" class="sub">
                    <td>{{ part.name }}<template v-if="grouped && part.workspace"> / {{ part.workspace }}</template></td>
                    <td>{{ count(part.input) }}</td>
                    <td>{{ count(part.output) }}</td>
                    <td>{{ count(tokens(part)) }}</td>
                    <td><UsageEstimate :row="part" /></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
        </div>
      </section>
      <UsageTable :days="dates" title="By model" label="Model" :rows="report.models" @trends="showTrends" />
      <UsageTable :days="dates" title="By project" label="Project" :rows="report.projects" />
      <UsageTable :days="dates" title="Top workers" label="Worker" :rows="report.agents" />
    </template>
  </div>
</template>
