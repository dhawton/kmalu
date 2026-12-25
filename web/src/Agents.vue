<script setup lang="ts">
import type { AgentStatus } from "../../src/daemon/protocol";
import { modelName } from "../../src/view/adapter";
import { age, agentUrl, colors, grouped, stateName, type Tagged } from "./store";
import Icon from "./Icon.vue";

defineProps<{ agents: Tagged<AgentStatus>[] }>();
</script>

<template>
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="people" :size="20" />Agents<span class="counter">{{ agents.length }}</span></h2></div>
    <div v-if="!agents.length" class="panel empty">No agents</div>
    <div v-else class="panel tablewrap">
      <table>
        <thead><tr>
          <th>Agent</th><th v-if="grouped">Workspace</th><th>Role</th><th>State</th><th>Model</th><th>Project</th><th>Task</th><th>Branch</th><th>Last activity</th>
        </tr></thead>
        <tbody>
          <tr v-for="a in agents" :key="a.workspace + '/' + a.id" class="tr">
            <td><a :href="agentUrl(a.id, a.workspace)" class="agent-link"><strong>{{ a.id }}</strong></a></td>
            <td v-if="grouped">{{ a.workspace }}</td>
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
