<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { agentRepo } from "../../src/view/links";
import { agentUrl, grouped, live, now, send, space } from "./store";
import { color, count, estimated, tokens, unpriced } from "./usage";
import { duration, stamp, turnSeries } from "./workers";
import Icon from "./Icon.vue";
import ProjectLink from "./ProjectLink.vue";
import Transcript from "./Transcript.vue";
import UsageChart from "./UsageChart.vue";
import UsageTable from "./UsageTable.vue";
import WorkerState from "./WorkerState.vue";

const { workspace, runKey } = defineProps<{ workspace: string; runKey: string }>();
const s = space(workspace);
const online = computed(() => live(workspace));
const run = computed(() => s.run?.key === runKey ? s.run : undefined);
const detail = computed(() => run.value?.detail);
const worker = computed(() => detail.value?.worker);
const tasks = computed(() => detail.value?.tasks ?? worker.value?.live?.tasks);
const expanded = ref(false);
const folded = computed(() => {
  const items = tasks.value?.items ?? [];
  if (expanded.value || items.length <= 6) return items;
  // Include the current task even if it is far down the list.
  const current = items.findIndex(item => item.state === "doing");
  return current < 6 ? items.slice(0, 6) : [...items.slice(0, 5), items[current]!];
});
const taskStates = {
  done: { label: "Done", icon: "done", color: "green" },
  doing: { label: "In progress", icon: "working", color: "blue" },
  todo: { label: "To do", icon: "next", color: "sub" },
} as const;
const repo = computed(() => worker.value?.pr?.repo ?? agentRepo(worker.value, s.projects));
const running = ref(false);
const turns = computed(() => turnSeries(detail.value?.turns ?? [], running.value));
const models = computed(() => Object.entries(detail.value?.byModel ?? {})
  .sort(([, a], [, b]) => tokens(b) - tokens(a)).map(([name, row], i) => ({ ...row, name, color: color(i) })));
const colors = computed(() => new Map(models.value.map(m => [m.name, m.color])));

function refresh() {
  if (!runKey || !online.value) return;
  if (!run.value) s.run = { key: runKey };
  send({ type: "worker", key: runKey }, workspace);
}
function history(before?: string) {
  if (!run.value || run.value.loading) return;
  run.value.loading = send({ type: "worker_history", key: runKey, before, limit: 30 }, workspace);
}
watch(online, connected => {
  if (connected) refresh();
  else if (run.value) run.value.loading = false;
});
watch(detail, (data, _, cleanup) => {
  if (data?.transcript) history();
  if (data && !data.worker.closed) {
    const timer = window.setTimeout(refresh, 30000);
    cleanup(() => window.clearTimeout(timer));
  }
});
onMounted(refresh);
onUnmounted(() => { if (run.value) s.run = undefined; });
</script>

<template>
  <div class="workers run-detail">
    <div class="flex crumb"><a class="link" href="#/workers"><Icon name="back" />Workers</a><Icon name="right" />
      <template v-if="grouped">{{ workspace }} / </template>{{ worker?.agent || runKey }}
    </div>
    <div v-if="!online" class="panel empty" role="status">Daemon offline. Waiting for the workspace to come online…</div>
    <div v-else-if="!runKey || run?.error" class="panel empty" role="alert">
      {{ run?.error || "Unknown worker" }} <button v-if="runKey" class="btn" @click="refresh">Try again</button>
    </div>
    <div v-else-if="!worker || !detail" class="panel empty" role="status">Loading worker…</div>
    <template v-else>
      <div class="between wrap pagehead">
        <div class="flex wrap"><h1>{{ worker.title || worker.agent }}</h1><WorkerState :run="worker" /></div>
        <a v-if="!worker.closed" class="btn good" :href="agentUrl(worker.agent, workspace)">Live agent<Icon name="right" /></a>
      </div>
      <div class="panel run-info">
        <div class="run-fields">
          <div><span>Project</span><ProjectLink :name="worker.project" :workspace="workspace" /> {{ worker.child }}</div>
          <div><span>Role</span>{{ worker.role }}<template v-if="worker.work"> · {{ worker.work }}</template></div>
          <div><span>Started</span><time :title="worker.started">{{ stamp(worker.started) }}</time></div>
          <div><span>Closed</span><time :title="worker.closed">{{ worker.closed ? stamp(worker.closed) : "Open" }}</time></div>
          <div><span>Duration</span>{{ duration(worker, now) }}</div>
          <div><span>Branch</span><code>{{ worker.branch || "—" }}</code></div>
          <div><span>Base</span><code>{{ worker.base || "—" }}</code></div>
          <div class="run-path"><span>Worktree</span><code>{{ worker.worktree || "—" }}</code></div>
          <div><span>Pull request / Queue</span>
            <a v-if="worker.pr" class="link mint" :href="worker.pr.url" target="_blank" rel="noopener noreferrer">#{{ worker.pr.number }}</a>
            <template v-else>—</template> / {{ worker.queue || "—" }}
          </div>
        </div>
        <div class="flex wrap run-meta">
          <span class="sub">Models</span>
          <span v-for="name in worker.models" :key="name" class="flex"><i class="dot" :style="{ color: colors.get(name) }"></i>{{ name }}</span>
          <template v-if="!worker.models.length">{{ worker.live?.model?.name || "—" }}</template>
        </div>
        <details v-if="detail.brief" class="run-brief" :open="detail.brief.length <= 160 && detail.brief.split('\n').length <= 3">
          <summary>Brief</summary><p>{{ detail.brief }}</p>
        </details>
        <div class="usage-summary">
          <div><span class="sub">Tokens in</span><strong>{{ count(worker.input) }}</strong></div>
          <div><span class="sub">Tokens out</span><strong>{{ count(worker.output) }}</strong></div>
          <div><span class="sub">Cache read</span><strong>{{ count(worker.cacheRead) }}</strong></div>
          <div><span class="sub">Cache write</span><strong>{{ count(worker.cacheWrite) }}</strong></div>
          <div><span class="sub">Estimated cost</span><strong>{{ estimated(worker) }}</strong></div>
        </div>
      </div>
      <div class="usage-notes between wrap small sub">
        <span>Subscription usage estimated at API prices</span>
        <span v-if="worker.unpricedTurns" class="amber">{{ count(worker.unpricedTurns) }} unpriced turns</span>
      </div>
      <section v-if="tasks?.total">
        <div class="sectionhead between">
          <h2><Icon name="list" class="sub" />Tasks<span class="counter">{{ tasks.done }}/{{ tasks.total }}</span></h2>
          <button v-if="tasks.total > 6" class="btn sm" :aria-expanded="expanded" @click="expanded = !expanded">
            {{ expanded ? "Show fewer" : "Show all " + tasks.total }}
          </button>
        </div>
        <ol class="panel task-list">
          <li v-for="(item, i) in folded" :key="i" class="row flex">
            <span class="flex small" :class="taskStates[item.state].color">
              <Icon :name="taskStates[item.state].icon" />{{ taskStates[item.state].label }}
            </span>
            <span :class="{ sub: item.state === 'done' }">{{ item.text }}</span>
          </li>
        </ol>
      </section>
      <section>
        <div class="sectionhead between wrap">
          <h2><Icon name="chart" class="sub" />Usage<span class="counter">{{ count(worker.turns) }} turns</span></h2>
          <div v-if="turns.length" class="seg" role="group" aria-label="Token values">
            <button :aria-pressed="!running" @click="running = false">Per turn</button>
            <button :aria-pressed="running" @click="running = true">Running total</button>
          </div>
        </div>
        <div v-if="!turns.length" class="panel empty">No turns recorded yet</div>
        <div v-else class="panel">
          <div class="usage-charts">
            <UsageChart title="Tokens" metric="tokens" :days="turns" :colors="colors" :series="[]" />
            <div v-if="unpriced(worker)" class="usage-chart"><h3>Estimated cost</h3><div class="empty">Cost unknown</div></div>
            <UsageChart v-else title="Estimated cost · running total" metric="costUsd" running-cost :days="turns" :colors="colors" :series="[]" />
          </div>
          <div v-if="models.length > 1" class="run-changes flex wrap small sub">
            <span>Model changes</span>
            <template v-for="(turn, i) in turns" :key="i">
              <span v-if="turn.changed" class="flex"><i class="dot" :style="{ color: colors.get(turn.model) }"></i>Turn {{ i + 1 }} · {{ turn.model }}</span>
            </template>
          </div>
        </div>
      </section>
      <UsageTable v-if="models.length" title="By model" label="Model" :rows="models" />
      <section>
        <div class="sectionhead"><h2><Icon name="list" class="sub" />Chat log</h2></div>
        <div v-if="!detail.transcript" class="panel empty">No chat log available</div>
        <div v-else class="panel chat">
          <p v-if="run?.chatError" role="alert" class="note amber">{{ run.chatError }}
            <button class="btn" @click="history()">Try again</button>
          </p>
          <div v-if="run?.loading || run?.more" class="row">
            <button class="btn" :disabled="run.loading" @click="history(run.chat?.[0]?.ts)">{{ run.loading ? "Loading…" : "Load older entries" }}</button>
          </div>
          <Transcript v-if="run?.chat" :lines="run.chat" :agent="worker.agent" :repo="repo" />
        </div>
      </section>
    </template>
  </div>
</template>
