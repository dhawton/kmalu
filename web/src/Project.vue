<script setup lang="ts">
import { computed } from "vue";
import type { QueueState } from "../../src/daemon/protocol";
import { queueCard } from "./flow";
import { prs, store } from "./store";
import AddToQueue from "./AddToQueue.vue";
import Agents from "./Agents.vue";
import FlowCard from "./FlowCard.vue";
import Icon from "./Icon.vue";
import IntakeTable from "./IntakeTable.vue";

const props = defineProps<{ name: string }>();
const project = computed(() => store.projects.find(p => p.name === props.name));
const issues = computed(() => store.intake.items.filter(i => i.project === props.name && i.kind === "issue"));
const pulls = computed(() => prs.value.filter(i => i.project === props.name));
const agents = computed(() => store.agents.filter(a => a.project === props.name || (!props.name && !a.project && a.role === "worker")));
const states: QueueState[] = ["next", "queued", "working", "review", "done", "dropped"];
const queue = computed(() => store.queue.filter(q => q.project === props.name)
  .sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) || a.order - b.order).map(queueCard));
</script>

<template>
  <div class="flex crumb"><a class="link" href="#/"><Icon name="back" />Overview</a><Icon name="right" />{{ store.info?.workspace }} / {{ name || "Other" }}</div>
  <div class="between pagehead">
    <h1>{{ name || "Other" }}</h1>
    <AddToQueue v-if="project || !name" :project="name" />
  </div>
  <p v-if="project?.repos.length" class="sub repos">{{ project.repos.join(" · ") }}</p>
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
        <FlowCard :card="card" :previous="queue[i-1]?.queue?.state === card.queue?.state ? queue[i-1] : undefined"
          :next="queue[i+1]?.queue?.state === card.queue?.state ? queue[i+1] : undefined" />
      </div>
      <div v-if="!queue.length" class="empty">No queue items</div>
    </div>
  </section>
  <Agents :agents="agents" />
</template>
