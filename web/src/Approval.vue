<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import type { OpenQuestion } from "../../src/daemon/protocol";
import { age, agentUrl, live as isLive, send, type Tagged } from "./store";
import Icon from "./Icon.vue";
import WorkspaceTag from "./WorkspaceTag.vue";

const { approval } = defineProps<{ approval: Tagged<OpenQuestion> }>();
const live = computed(() => isLive(approval.workspace));
const agent = computed(() => approval.agent ?? approval.from);
const input = computed(() => approval.input ?? "");
/** Long input is folded: the first lines show, the rest opens on a click. */
const long = computed(() => input.value.length > 240 || input.value.split("\n").length > 6);
const reasoning = ref(false);
const reason = ref("");
const field = ref<HTMLInputElement>();

async function toggle() {
  reasoning.value = !reasoning.value;
  await nextTick();
  field.value?.focus();
}

function reply(text: string) {
  send({ type: "user_reply", re: approval.id, text }, approval.workspace);
}

function deny() {
  reply(reason.value.trim() ? `no: ${reason.value.trim()}` : "no");
}
</script>

<template>
  <div class="row request approval">
    <span class="type amber"><Icon name="shield" />Approval</span>
    <a class="projtag" :href="agentUrl(agent, approval.workspace)"><i class="dot amber"></i>{{ agent }}</a>
    <div class="reqtitle">
      <div><WorkspaceTag :name="approval.workspace" />Run <code class="toolname">{{ approval.tool ?? "a tool" }}</code>?</div>
      <details v-if="long" class="toolinput">
        <summary class="small sub">Input · {{ input.split("\n").length }} lines</summary>
        <pre><code>{{ input }}</code></pre>
      </details>
      <pre v-else-if="input" class="toolinput"><code>{{ input }}</code></pre>
    </div>
    <div class="actions flex wrap">
      <button class="btn sm good" :disabled="!live" @click="reply('yes')"><Icon name="done" :size="14" />Allow</button>
      <button class="btn sm bad" :disabled="!live" @click="deny"><Icon name="x" :size="14" />Deny</button>
      <button class="btn sm other" :aria-expanded="reasoning" @click="toggle"><Icon name="pen" :size="14" />Reason…</button>
      <form v-if="reasoning" class="flex" @submit.prevent="deny">
        <input ref="field" v-model="reason" class="grow" aria-label="Why not (optional)" placeholder="Why not? The agent gets this." />
        <button class="btn bad" :disabled="!live">Deny</button>
      </form>
    </div>
    <time :title="approval.at">{{ age(approval.at) }}</time>
    <a class="chev sub" :href="agentUrl(agent, approval.workspace)" :aria-label="'Open ' + agent"><Icon name="right" /></a>
  </div>
</template>
