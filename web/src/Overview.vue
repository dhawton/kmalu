<script setup lang="ts">
import { computed } from "vue";
import { modelName } from "../../src/view/adapter";
import { age, agentUrl, colors, stateName, store } from "./store";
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
      <Question v-for="q in store.questions" :key="q.id" :question="q" />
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
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="people" :size="20" />Agents<span class="counter">{{ store.agents.length }}</span></h2></div>
    <div class="panel tablewrap">
      <table>
        <thead><tr>
          <th>Agent</th><th>Role</th><th>State</th><th>Model</th><th>Project</th><th>Task</th><th>Branch</th><th>Last activity</th>
        </tr></thead>
        <tbody>
          <tr v-for="a in store.agents" :key="a.id" class="tr">
            <td><a :href="agentUrl(a.id)" class="agent-link"><strong>{{ a.id }}</strong></a></td>
            <td>{{ a.role }}</td>
            <td><span class="pill" :class="colors[a.state]" :title="a.detail">{{ stateName(a.state) }}</span></td>
            <td><span class="flex"><Icon v-if="a.model" class="mint" name="star" :size="14" />{{ modelName(a.model) ?? "—" }}</span></td>
            <td>{{ a.project ?? "—" }}</td><td class="description">{{ a.task ?? "—" }}</td>
            <td><code>{{ a.branch ?? "—" }}</code></td><td><time :title="a.lastActivity">{{ age(a.lastActivity) }}</time></td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
