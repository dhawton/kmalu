<script setup lang="ts">
import { computed } from "vue";
import type { QueueState } from "../../src/daemon/protocol";
import { change, trend, waitTime } from "./demand";
import { pullRequests, queueCard } from "./flow";
import { grouped, space } from "./store";
import AddToQueue from "./AddToQueue.vue";
import Agents from "./Agents.vue";
import DemandChart from "./DemandChart.vue";
import FlowCard from "./FlowCard.vue";
import Icon from "./Icon.vue";
import IntakeTable from "./IntakeTable.vue";

const props = defineProps<{ name: string; workspace: string }>();
// The page's key holds the workspace, so the space is fixed for its life.
const s = space(props.workspace);
const project = computed(() => s.projects.find(p => p.name === props.name));
const demand = computed(() => s.metrics?.demand.find(row => row.project === props.name));
const delta = computed(() => demand.value ? change(demand.value) : 0);
const stats = computed(() => s.metrics?.projects.find(row => row.project === props.name));
const issues = computed(() => s.intake.items.filter(i => i.project === props.name && i.kind === "issue"));
const pulls = computed(() => pullRequests(s.intake.items).filter(i => i.project === props.name));
const agents = computed(() => s.agents.filter(a => a.project === props.name || (!props.name && !a.project && a.role === "worker")));
const states: QueueState[] = ["next", "queued", "working", "review", "done", "dropped"];
const queue = computed(() => s.queue.filter(q => q.project === props.name)
  .sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || a.order - b.order).map(queueCard));
</script>

<template>
  <div class="flex crumb"><a class="link" href="#/"><Icon name="back" />Overview</a><Icon name="right" />{{ workspace }} / {{ name || "Other" }}</div>
  <div class="between pagehead">
    <h1>{{ name || "Other" }}<span v-if="grouped" class="sub"> · {{ workspace }}</span></h1>
    <AddToQueue v-if="project || !name" :project="name" :workspace="workspace" />
  </div>
  <p v-if="project?.repos.length" class="sub repos">{{ project.repos.join(" · ") }}</p>
  <section v-if="demand || stats" class="panel flex chartrow">
    <div v-if="demand" class="grow">
      <div class="between wrap">
        <h3>Demand history <span class="counter">{{ demand.score }}</span></h3>
        <span class="small sub"><span :class="trend(delta)">{{ delta > 0 ? "+" : "" }}{{ delta }}</span> over 14 days</span>
      </div>
      <DemandChart :row="demand" large />
    </div>
    <div v-if="stats" class="metrics">
      <div>Open issues<strong>{{ stats.openIssues }}</strong></div>
      <div>Open PRs<strong>{{ stats.openPrs }}</strong></div>
      <div>Started · 14 days<strong>{{ stats.started14 }}</strong></div>
      <div>Done · 14 days<strong>{{ stats.done14 }}</strong></div>
      <div>Merged · 14 days<strong>{{ stats.merged14 }}</strong></div>
      <div v-if="stats.questionWaitMs14 !== undefined">Median question wait · 14 days<strong>{{ waitTime(stats.questionWaitMs14) }}</strong></div>
    </div>
  </section>
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="issue" :size="20" />Issues<span class="counter">{{ issues.length }}</span></h2></div>
    <IntakeTable mode="issues" :items="issues" />
  </section>
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="pr" :size="20" />Pull requests<span class="counter">{{ pulls.length }}</span></h2></div>
    <IntakeTable mode="prs" :items="pulls" />
  </section>
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="layers" :size="20" />Queue<span class="counter">{{ queue.length }}</span></h2></div>
    <div class="panel list">
      <div v-for="(card, i) in queue" :key="card.key" class="card">
        <span class="small sub">{{ card.queue?.state }}</span>
        <FlowCard :card="card" :workspace="workspace" :previous="queue[i-1]?.queue?.state === card.queue?.state ? queue[i-1] : undefined"
          :next="queue[i+1]?.queue?.state === card.queue?.state ? queue[i+1] : undefined" />
      </div>
      <div v-if="!queue.length" class="empty">No queue items</div>
    </div>
  </section>
  <Agents :agents="agents" />
</template>
