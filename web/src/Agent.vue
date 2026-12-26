<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { modelName } from "../../src/view/adapter";
import { age, colors, current, grouped, isApproval, live as isLive, members, send, stateName, store } from "./store";
import Approval from "./Approval.vue";
import Icon from "./Icon.vue";
import Linked from "./Linked";
import Markdown from "./Markdown";
import { agentRepo } from "../../src/view/links";
import Planning from "./Planning.vue";
import Question from "./Question.vue";

const draft = ref("");
// The page's key holds the workspace, so it is fixed for the page's life.
const workspace = store.agentWorkspace;
const live = computed(() => isLive(workspace));
const chat = ref<HTMLElement>();

// Follow streamed text only while the reader is at the end of the transcript.
watch(() => {
  const last = store.lines.at(-1);
  return [store.lines.length, last?.type === "assistant" ? last.text : last];
}, async () => {
  if (!chat.value || chat.value.getBoundingClientRect().bottom > window.innerHeight + 40) return;
  await nextTick();
  if (chat.value && chat.value.getBoundingClientRect().bottom > window.innerHeight) {
    chat.value.scrollIntoView({ block: "end" });
  }
});
// Bare "#123" links only when kmalu knows the agent's repo.
const repo = computed(() => agentRepo(current.value, store.spaces[workspace]?.projects ?? []));
const questions = computed(() => (store.spaces[workspace]?.questions ?? []).filter(q => q.from === current.value?.id));
const tools = computed(() => {
  const names = new Map<string, string>();
  for (const line of store.lines) if (line.type === "tool_call") names.set(line.id, line.name);
  return names;
});
const fields = computed(() => ({
  Workspace: workspace,
  Host: members.value.find(m => m.name === workspace)?.machine ?? store.info?.machine,
  State: current.value && stateName(current.value.state),
  Model: modelName(current.value?.model),
  Project: current.value?.project,
  Task: current.value?.task,
  Branch: current.value?.branch,
  Worktree: current.value?.worktree,
  Pending: current.value?.pending,
}));

function submit() {
  if (draft.value.trim() && send({ type: "input", agent: store.agentId, text: draft.value }, workspace)) draft.value = "";
}
</script>

<template>
  <div class="flex crumb"><a class="link" href="#/"><Icon name="back" />Overview</a><Icon name="right" /><template v-if="grouped">{{ workspace }} / </template>{{ store.agentId }}</div>
  <h1 v-if="!current">Agent unavailable</h1>
  <template v-else>
    <div class="between pagehead">
      <div class="flex wrap">
        <h1>{{ current.role === "orchestrator" ? workspace + " orchestrator" : current.task || current.id }}</h1>
        <span class="badge" :class="colors[current.state]">{{ stateName(current.state) }}</span>
      </div>
      <button class="btn bad" :disabled="!live" @click="send({ type: 'interrupt', agent: current.id }, workspace)">
        <Icon name="stop" />Interrupt
      </button>
    </div>
    <Planning v-if="current.role === 'orchestrator'" :workspace="workspace" />
    <div class="agent">
      <div ref="chat" class="panel chat">
        <template v-for="(line, index) in store.lines" :key="index">
          <div v-if="line.type === 'user' || line.type === 'assistant'" class="row log">
            <div class="flex">
              <Icon v-if="line.type === 'assistant'" name="star" class="mint" />
              <strong>{{ line.type === "user" ? "You" : line.model ?? current.id }}</strong>
              <time :title="line.ts">{{ age(line.ts) }}</time>
            </div>
            <Markdown v-if="line.type === 'assistant'" :text="line.text" :repo="repo" />
            <p v-else><Linked :text="line.text" :repo="repo" /></p>
          </div>
          <details v-else-if="line.type === 'tool_call' || line.type === 'tool_result'" class="tool">
            <summary class="small sub">
              <Icon name="terminal" :size="15" />
              <span v-if="line.type === 'tool_call'">Tool call · {{ line.name }}</span>
              <span v-else :class="{red: line.isError}">Tool {{ line.isError ? "error" : "result" }} · {{ tools.get(line.id) ?? line.id }}</span>
            </summary>
            <code>{{ line.type === "tool_call" ? JSON.stringify(line.input, null, 2) : line.output }}</code>
          </details>
          <div v-else-if="line.type === 'warning'" class="row flex small note amber"><Icon name="alert" /><span><Linked :text="line.message" :repo="repo" /></span></div>
          <div v-else-if="line.type === 'model_switch' || line.type === 'info'" class="row flex small note dim">
            <Icon name="refresh" /><span><Linked :text="line.text" :repo="repo" /></span>
          </div>
          <div v-else-if="line.type === 'turn_end'" class="row flex small note" :class="line.stopReason === 'error' ? 'red' : 'dim'">
            <i class="dot"></i>Turn {{ line.stopReason }} <Linked :text="line.error ?? ''" :repo="repo" />
          </div>
        </template>
        <div v-if="current.detail" class="row note" :class="colors[current.state]"><Linked :text="current.detail" :repo="repo" /></div>
        <template v-for="q in questions" :key="q.id">
          <Approval v-if="isApproval(q)" :approval="q" />
          <Question v-else :question="q" />
        </template>
        <form class="composer" @submit.prevent="submit">
          <textarea v-model="draft" aria-label="Message agent" :placeholder="'Message ' + current.id + '…'"
            @keydown.meta.enter.prevent="submit" @keydown.ctrl.enter.prevent="submit"></textarea>
          <div class="between">
            <span class="small dim">⌘ / Ctrl + Enter to send</span>
            <button class="btn primary" :disabled="!live || !draft.trim()"><Icon name="send" />Send</button>
          </div>
        </form>
      </div>
      <aside class="panel aside">
        <h3>{{ current.role }}</h3>
        <div v-for="(value, key) in fields" :key="key" class="row between data">
          <span>{{ key }}</span><span>{{ value ?? "—" }}</span>
        </div>
      </aside>
    </div>
  </template>
</template>
