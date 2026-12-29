<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { age, agentUrl, live, now, send, shown, store, workerUrl } from "./store";
import { compact, count, dateLabel, estimated, tokens } from "./usage";
import { closedDays, columns, duration, filters, options, sumRuns, timeLabel, type Sort } from "./workers";
import Icon from "./Icon.vue";
import ProjectLink from "./ProjectLink.vue";
import UsageEstimate from "./UsageEstimate.vue";
import WorkerState from "./WorkerState.vue";
import WorkspaceFilter from "./WorkspaceFilter.vue";
import WorkspaceTag from "./WorkspaceTag.vue";

function lastActive(at?: string) {
  const value = age(at);
  return at && value !== "now" ? value + " ago" : value;
}
const online = computed(() => shown.value.filter(s => live(s.name)));
function refresh() {
  for (const s of online.value) send({ type: "workers" }, s.name);
}
watch(online, (spaces, previous) => {
  for (const s of spaces) if (!previous.includes(s)) send({ type: "workers" }, s.name);
});
// Only open runs need a sparkline. Keep just the points, and reuse them until another turn finishes.
watch(() => new Map(online.value.map(s => [s, s.workers])), (reports, previous) => {
  for (const [s, report] of reports) {
    if (!report || report === previous.get(s)) continue;
    for (const w of report.open) {
      if (w.turns && s.sparks[w.key]?.turns !== w.turns) send({ type: "worker", key: w.key }, s.name);
    }
  }
});
let timer: number;
onMounted(() => {
  refresh();
  timer = window.setInterval(refresh, 30000);
});
onUnmounted(() => window.clearInterval(timer));

const loading = computed(() => online.value.some(s => !s.workers && !s.workersError));
const errors = computed(() => online.value.filter(s => s.workersError));
const runs = (kind: "open" | "closed") => online.value.flatMap(s =>
  (s.workers?.[kind] ?? []).map(w => ({ ...w, workspace: s.name })));
const open = computed(() => runs("open").sort((a, b) => (b.live?.lastActivity ?? b.started).localeCompare(a.live?.lastActivity ?? a.started)));
const closed = computed(() => runs("closed"));
const total = computed(() => sumRuns([...open.value, ...closed.value]));
const blank = { search: "", project: "", role: "", outcome: "", model: "" };
const filter = reactive({ ...blank });
watch(() => store.filter, () => Object.assign(filter, blank));
const column = ref<Sort>("closed");
const ascending = ref(false);
function sort(key: Sort) {
  ascending.value = key === column.value ? !ascending.value : ["title", "project", "role", "outcome", "models"].includes(key);
  column.value = key;
}
const choices = computed(() => ({
  project: options(closed.value, "project"), role: options(closed.value, "role"),
  model: options(closed.value, "model"), outcome: options(closed.value, "outcome"),
}));
const groups = computed(() => closedDays(closed.value, filter, column.value, ascending.value));
</script>

<template>
  <div class="workers">
    <div class="between wrap pagehead"><h1>Workers</h1><WorkspaceFilter /></div>
    <p v-for="s in errors" :key="s.name" class="note amber" role="alert">{{ s.name }} · {{ s.workersError }}
      <button class="btn" @click="refresh">Try again</button>
    </p>
    <div v-if="!online.length" class="panel empty" role="status">Daemon offline. Waiting for the workspace to come online…</div>
    <div v-else-if="loading" class="panel empty" role="status">Loading workers…</div>
    <div v-else-if="!open.length && !closed.length && !errors.length" class="panel empty" role="status">No workers yet</div>
    <template v-else-if="open.length || closed.length">
      <div class="panel usage-summary run-summary">
        <div><span class="sub">Open now</span><strong>{{ count(open.length) }}</strong></div>
        <div><span class="sub">Closed in 30 days</span><strong>{{ count(closed.length) }}</strong></div>
        <div><span class="sub">Tokens in + out</span><strong :title="count(tokens(total))">{{ compact(tokens(total)) }}</strong></div>
        <div><span class="sub">Estimated cost</span><strong>{{ estimated(total) }}</strong></div>
      </div>
      <div class="usage-notes between wrap small sub">
        <span>Subscription usage estimated at API prices</span>
        <span v-if="total.unpricedTurns" class="amber">{{ count(total.unpricedTurns) }} unpriced turns</span>
      </div>
      <section>
        <div class="sectionhead"><h2><Icon name="pulse" class="sub" />Open now</h2></div>
        <div v-if="!open.length" class="panel empty">No workers open</div>
        <div v-else class="open-runs">
          <article v-for="w in open" :key="workerUrl(w.key, w.workspace)" class="panel run-card">
            <div class="between wrap">
              <div class="flex wrap"><ProjectLink :name="w.project" :workspace="w.workspace" labeled />
                <span class="sub small">{{ w.agent }} · {{ w.role }}</span>
              </div>
              <WorkerState :run="w" />
            </div>
            <h3><a class="link" :href="workerUrl(w.key, w.workspace)">{{ w.title || w.agent }}</a></h3>
            <div class="flex wrap small sub">
              <code>{{ w.branch || "—" }}</code>
              <a v-if="w.pr" class="link mint" :href="w.pr.url" target="_blank" rel="noopener noreferrer"><Icon name="pr" :size="14" />#{{ w.pr.number }}</a>
              <code>{{ w.worktree }}</code>
            </div>
            <p v-if="w.live?.tasks?.total" class="task-line flex">
              <strong class="counter" :aria-label="w.live.tasks.done + ' of ' + w.live.tasks.total + ' tasks done'">{{ w.live.tasks.done }}/{{ w.live.tasks.total }}</strong>
              <span>{{ w.live.tasks.items.find(item => item.state === "doing")?.text
                ?? (w.live.tasks.done === w.live.tasks.total ? "All tasks done" : "No task in progress") }}</span>
            </p>
            <p class="doing flex"><Icon name="terminal" class="sub" :size="15" /><span :title="w.live?.doing">{{ w.live?.doing || w.live?.detail || "No recent activity" }}</span></p>
            <div class="between small sub">
              <div>
                {{ w.live?.model?.name || w.models.join(", ") || "—" }}
                <div><strong :title="count(tokens(w))">{{ compact(tokens(w)) }}</strong> tokens · Est. cost <UsageEstimate :row="w" /></div>
              </div>
              <svg v-if="store.spaces[w.workspace]?.sparks[w.key]" class="spark mint" viewBox="0 0 100 30" role="img"
                :aria-label="'Tokens per turn, last ' + Math.min(w.turns, 50) + ' turns'">
                <polyline :points="store.spaces[w.workspace]?.sparks[w.key]?.points" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
              </svg>
            </div>
            <div class="between wrap small sub">
              <span class="flex"><Icon name="clock" :size="14" />{{ duration(w, now) }} · Last active
                <time :title="w.live?.lastActivity">{{ lastActive(w.live?.lastActivity) }}</time>
              </span>
              <a class="link mint" :href="agentUrl(w.agent, w.workspace)">Live agent<Icon name="right" :size="14" /></a>
            </div>
          </article>
        </div>
      </section>
      <section>
        <div class="sectionhead"><h2><Icon name="clock" class="sub" />Closed, last 30 days</h2></div>
        <div v-if="!closed.length" class="panel empty">No workers closed in the last 30 days</div>
        <template v-else>
          <div class="run-filters flex wrap">
            <input v-model="filter.search" type="search" aria-label="Search title, agent or branch" placeholder="Search title, agent or branch" />
            <select v-for="(label, key) in filters" :key="key" v-model="filter[key]" :aria-label="'Filter by ' + key">
              <option value="">All {{ label }}</option>
              <option v-for="name in choices[key]" :key="name">{{ name }}</option>
            </select>
            <button v-if="Object.values(filter).some(Boolean)" class="btn ghost" @click="Object.assign(filter, blank)">Clear</button>
          </div>
          <div v-if="!groups.length" class="panel empty" role="status">No matching workers</div>
          <div v-else class="panel tablewrap usage-table closed-runs">
            <table aria-label="Closed workers">
              <thead><tr>
                <th v-for="(heading, key) in columns" :key="key" scope="col" :aria-sort="column === key ? ascending ? 'ascending' : 'descending' : undefined">
                  <button @click="sort(key)">{{ heading }}<Icon v-if="column === key" :name="ascending ? 'up' : 'down'" :size="14" /></button>
                </th>
              </tr></thead>
              <tbody v-for="[day, rows] in groups" :key="day">
                <tr class="run-date"><th scope="rowgroup" :colspan="Object.keys(columns).length">{{ dateLabel(day) }} · {{ rows.length }}</th></tr>
                <tr v-for="w in rows" :key="workerUrl(w.key, w.workspace)" class="tr">
                  <td><a class="link" :href="workerUrl(w.key, w.workspace)">{{ w.title || w.agent }}</a>
                    <div class="flex wrap small sub">{{ w.agent }}<WorkspaceTag :name="w.workspace" /></div>
                  </td>
                  <td><ProjectLink :name="w.project" :workspace="w.workspace" /></td>
                  <td>{{ w.role }}</td>
                  <td><WorkerState :run="w" /></td>
                  <td><a v-if="w.pr" class="link mint" :href="w.pr.url" target="_blank" rel="noopener noreferrer">#{{ w.pr.number }}</a><template v-else>—</template></td>
                  <td data-label="Closed">{{ timeLabel(w.closed!) }}</td>
                  <td data-label="Duration">{{ duration(w, now) }}</td>
                  <td class="run-models" data-label="Models">{{ w.models.join(", ") || "—" }}</td>
                  <td data-label="Tokens">{{ count(tokens(w)) }}</td>
                  <td data-label="Est. cost"><UsageEstimate :row="w" /></td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </section>
    </template>
  </div>
</template>
