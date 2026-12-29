<script setup lang="ts">
import { computed } from "vue";
import { modelName } from "../../src/view/adapter";
import { age, agentUrl, agents, approvals, asks, colors, demand, incoming, memberStates, members, now, questions, shown, stateName, store } from "./store";
import { percent, riskColor, riskLabel, stale, urgentLimit } from "./insights";
import { useReports } from "./useReports";
import Agents from "./Agents.vue";
import Approval from "./Approval.vue";
import Demand from "./Demand.vue";
import FlowBoard from "./FlowBoard.vue";
import IntakeTable from "./IntakeTable.vue";
import Icon from "./Icon.vue";
import Landscape from "./Landscape.vue";
import Question from "./Question.vue";
import WorkspaceFilter from "./WorkspaceFilter.vue";
import WorkspaceTag from "./WorkspaceTag.vue";

useReports("limits");
const urgent = computed(() => urgentLimit(shown.value));
const cards = computed(() => members.value.map(m => {
  const s = store.spaces[m.name];
  const ready = m.online && !!s?.ready;
  return {
    ...m,
    ready,
    orch: ready ? s!.agents.find(a => a.role === "orchestrator") : undefined,
    planning: ready ? s!.planning : null,
    workers: ready ? s!.agents.filter(a => a.role === "worker" && a.state === "working").length : 0,
  };
}));
const failed = computed(() => agents.value.filter(a => a.state === "failed"));
const count = computed(() => failed.value.length + questions.value.length);
</script>

<template>
  <div class="between wrap pagehead">
    <h1>Overview</h1>
    <WorkspaceFilter />
  </div>
  <a v-if="urgent" href="#/usage" class="panel limit-link flex wrap">
    <Icon name="chart" class="sub" />
    <strong>{{ urgent.label }} · {{ urgent.w.name }}</strong>
    <WorkspaceTag :name="urgent.workspace" />
    <span>{{ percent(urgent.w.usedPercent) }} used</span>
    <span class="pill" :class="riskColor[urgent.w.risk]">{{ riskLabel(urgent.w) }}</span>
    <span v-if="stale(urgent.w, now)" class="small amber">{{ age(urgent.w.readAt) }} old</span>
    <span class="link mint">Limits<Icon name="right" /></span>
  </a>
  <div class="workspaces">
    <a v-for="(workspace, i) in cards" :key="workspace.name" class="workspace" :class="{off: !workspace.ready}"
      :href="workspace.orch ? agentUrl(workspace.orch.id, workspace.name) : undefined">
      <Landscape :index="i" />
      <Icon v-if="workspace.orch" name="open" class="arrow" :size="15" />
      <div class="flex wrap">
        <i v-if="workspace.orch" class="dot online" :class="colors[workspace.orch.state]"></i>
        <h3>{{ workspace.name }}</h3>
        <span v-if="workspace.orch" class="pill" :class="colors[workspace.orch.state]">{{ stateName(workspace.orch.state) }}</span>
        <span v-else-if="!workspace.online" class="pill" :class="workspace.state === 'not_grouped' ? 'amber' : 'sub'">{{ memberStates[workspace.state] }}</span>
      </div>
      <div v-if="workspace.planning" class="flex wrap planned" :title="workspace.planning.file">
        <span class="pill purple"><Icon name="pen" :size="12" />Planning: {{ workspace.planning.topic }}</span>
        <code class="small sub">{{ workspace.planning.file }}</code>
      </div>
      <div class="flex machine"><Icon name="mac" :size="14" />{{ workspace.machine }}</div>
      <div v-if="workspace.ready" class="flex model wrap">
        <Icon class="mint" name="star" :size="14" />{{ modelName(workspace.orch?.model) ?? "—" }}
        <span class="sub">· {{ workspace.workers }} {{ workspace.workers === 1 ? "worker" : "workers" }} working</span>
      </div>
      <div v-else-if="workspace.reason" class="small sub reason">{{ workspace.reason }}</div>
    </a>
  </div>
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="inbox" :size="20" />Needs me<span class="counter amber">{{ count }}</span></h2></div>
    <div class="panel">
      <Approval v-for="q in approvals" :key="q.workspace + '/' + q.id" :approval="q" />
      <Question v-for="q in asks" :key="q.workspace + '/' + q.id" :question="q" />
      <a v-for="a in failed" :key="a.workspace + '/' + a.id" class="row request" :href="agentUrl(a.id, a.workspace)">
        <span class="type red"><Icon name="alert" />Failed</span>
        <span class="projtag"><i class="dot red"></i>{{ a.id }}</span>
        <span class="reqtitle"><WorkspaceTag :name="a.workspace" />{{ a.task }} <span v-if="a.detail" class="red small">{{ a.task ? "· " : "" }}{{ a.detail }}</span></span>
        <span class="actions"><span class="btn sm">View log</span></span>
        <time :title="a.lastActivity">{{ age(a.lastActivity) }}</time>
        <Icon name="right" class="chev sub" />
      </a>
      <div v-if="!count" class="empty"><Icon name="done" :size="21" />You're all caught up</div>
    </div>
  </section>
  <FlowBoard />
  <Demand v-if="shown.some(s => s.metrics)" :rows="demand" />
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="inbox" :size="20" />Incoming<span class="counter">{{ incoming.length }}</span></h2></div>
    <IntakeTable mode="incoming" :items="incoming" />
  </section>
  <Agents :agents="agents" />
</template>
