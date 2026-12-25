<script setup lang="ts">
import { computed } from "vue";
import { modelName } from "../../src/view/adapter";
import { age, agentUrl, approvals, asks, colors, incoming, stateName, store } from "./store";
import Agents from "./Agents.vue";
import Approval from "./Approval.vue";
import Demand from "./Demand.vue";
import FlowBoard from "./FlowBoard.vue";
import IntakeTable from "./IntakeTable.vue";
import Icon from "./Icon.vue";
import Landscape from "./Landscape.vue";
import Question from "./Question.vue";

const orch = computed(() => store.agents.find(a => a.role === "orchestrator"));
const workers = computed(() => store.agents.filter(a => a.role === "worker" && a.state === "working").length);
const failed = computed(() => store.agents.filter(a => a.state === "failed"));
const count = computed(() => failed.value.length + store.questions.length);
</script>

<template>
  <h1 class="pagehead">Overview</h1>
  <div class="workspaces">
    <a v-for="(workspace, i) in store.info?.workspaces" :key="workspace.name" class="workspace"
      :href="workspace.local && orch ? agentUrl(orch.id) : undefined">
      <Landscape :index="i" />
      <Icon v-if="workspace.local && orch" name="open" class="arrow" :size="15" />
      <div class="flex wrap">
        <i v-if="workspace.local && orch" class="dot online" :class="colors[orch.state]"></i>
        <h3>{{ workspace.name }}</h3>
        <span v-if="workspace.local && orch" class="pill" :class="colors[orch.state]">{{ stateName(orch.state) }}</span>
      </div>
      <div v-if="workspace.local && store.planning" class="flex wrap planned" :title="store.planning.file">
        <span class="pill purple"><Icon name="pen" :size="12" />Planning: {{ store.planning.topic }}</span>
        <code class="small sub">{{ store.planning.file }}</code>
      </div>
      <div class="flex machine"><Icon name="mac" :size="14" />{{ workspace.machine }}</div>
      <div v-if="workspace.local" class="flex model wrap">
        <Icon class="mint" name="star" :size="14" />{{ modelName(orch?.model) ?? "—" }}
        <span class="sub">· {{ workers }} {{ workers === 1 ? "worker" : "workers" }} working</span>
      </div>
    </a>
  </div>
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="inbox" :size="20" />Needs me<span class="counter amber">{{ count }}</span></h2></div>
    <div class="panel">
      <Approval v-for="q in approvals" :key="q.id" :approval="q" />
      <Question v-for="q in asks" :key="q.id" :question="q" />
      <a v-for="a in failed" :key="a.id" class="row request" :href="agentUrl(a.id)">
        <span class="type red"><Icon name="alert" />Failed</span>
        <span class="projtag"><i class="dot red"></i>{{ a.id }}</span>
        <span class="reqtitle">{{ a.task }} <span v-if="a.detail" class="red small">{{ a.task ? "· " : "" }}{{ a.detail }}</span></span>
        <span class="actions"><span class="btn sm">View log</span></span>
        <time :title="a.lastActivity">{{ age(a.lastActivity) }}</time>
        <Icon name="right" class="chev sub" />
      </a>
      <div v-if="!count" class="empty"><Icon name="done" :size="21" />You're all caught up</div>
    </div>
  </section>
  <FlowBoard />
  <Demand v-if="store.metrics" :rows="store.metrics.demand" />
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="inbox" :size="20" />Incoming<span class="counter">{{ incoming.length }}</span></h2></div>
    <IntakeTable mode="incoming" :items="incoming" />
  </section>
  <Agents :agents="store.agents" />
</template>
