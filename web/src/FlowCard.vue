<script setup lang="ts">
import { computed } from "vue";
import { externalUrl, type Card } from "./flow";
import { age, agentUrl, colors, enqueue, live as isLive, send, stateName } from "./store";
import Icon from "./Icon.vue";
import WorkspaceTag from "./WorkspaceTag.vue";

const props = defineProps<{ card: Card; workspace: string; previous?: Card; next?: Card }>();
const live = computed(() => isLive(props.workspace));
const move = (message: { id: string; state?: "queued" | "next" | "dropped"; before?: string }) =>
  send({ type: "queue_move", ...message }, props.workspace);
const q = computed(() => props.card.queue);
const item = computed(() => props.card.incoming);
const source = computed(() => item.value ?? q.value?.source);
const agent = computed(() => props.card.worker?.id ?? q.value?.agent);
const href = computed(() => externalUrl(source.value?.url) ?? externalUrl(q.value?.pr?.url)
  ?? (agent.value ? agentUrl(agent.value, props.workspace) : undefined));
</script>

<template>
  <article class="task">
    <div class="flex wrap meta sub">
      <span v-if="source?.kind === 'issue' || source?.kind === 'pr'" class="flex" :title="source.repo">
        <Icon :name="source.kind" :size="14" />{{ source.number ? "#" + source.number : q?.id }}
      </span>
      <span v-else-if="q">{{ q.id }}</span>
      <a v-if="q?.pr && q.pr.url !== source?.url" class="link purple" :href="externalUrl(q.pr.url)" :title="q.pr.repo" target="_blank" rel="noopener noreferrer">
        <Icon name="pr" :size="14" />#{{ q.pr.number }}
      </a>
      <span v-if="q?.state === 'review'" class="badge purple">Review</span>
      <span v-if="card.worker" class="badge" :class="colors[card.worker.state]">{{ stateName(card.worker.state) }}</span>
      <span v-if="item?.assignedToMe" class="badge mint">Assigned to me</span>
      <span v-if="item?.needsMe" class="badge amber">{{ item.needsMe === "review" ? "Needs review" : "Needs LGTM" }}</span>
      <span v-else-if="item?.draft" class="badge sub">Draft</span>
      <span v-else-if="item?.ci && item.ci !== 'none'" :class="{passing: 'green', pending: 'amber', failing: 'red'}[item.ci]">CI {{ item.ci }}</span>
      <WorkspaceTag :name="workspace" />
      <time :title="card.at">{{ age(card.at) }}</time>
    </div>
    <a v-if="href" class="title link" :href="href" draggable="false">{{ card.title }}</a>
    <span v-else class="title">{{ card.title }}</span>
    <div v-if="item || agent || q?.state === 'queued' || q?.state === 'next'" class="between wrap meta">
      <template v-if="item">
        <span class="dim grow">{{ item.labels[0] || '@' + item.author }}</span>
        <button class="btn sm good" :disabled="!live" @click="enqueue({ ...item, workspace })"><Icon name="plus" :size="13" />Queue</button>
      </template>
      <a v-if="agent" class="link sub" :href="agentUrl(agent, workspace)"><Icon name="people" :size="14" />{{ agent }}</a>
      <div v-if="q && (q.state === 'next' || q.state === 'queued')" class="flex moves">
        <button class="btn sm" :disabled="!live"
          @click="move({ id: q.id, state: q.state === 'next' ? 'queued' : 'next' })">
          To {{ q.state === "next" ? "Queued" : "Next" }}
        </button>
        <button class="iconbtn ghost" title="Move up" :disabled="!live || !previous?.queue"
          @click="move({ id: q.id, before: previous?.queue?.id })"><Icon name="up" /></button>
        <button class="iconbtn ghost" title="Move down" :disabled="!live || !next?.queue"
          @click="next?.queue && move({ id: next.queue.id, before: q.id })"><Icon name="down" /></button>
        <button class="iconbtn ghost" title="Drop" :disabled="!live"
          @click="move({ id: q.id, state: 'dropped' })"><Icon name="x" /></button>
      </div>
    </div>
  </article>
</template>
