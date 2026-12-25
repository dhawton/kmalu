<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { send, store } from "./store";
import Icon from "./Icon.vue";

// Planning mode of the orchestrator: a badge with the plan file, and the Plan / Start the work / Drop plan buttons.
const asking = ref(false);
const confirming = ref(false);
const topic = ref("");
const file = ref("");
const field = ref<HTMLInputElement>();
const notSaved = computed(() => !!store.planning && /not saved/.test(store.planError));

async function open() {
  asking.value = true;
  store.planError = "";
  await nextTick();
  field.value?.focus();
}

function start() {
  const message = { type: "plan_start" as const, topic: topic.value.trim(), ...(file.value.trim() ? { file: file.value.trim() } : {}) };
  if (message.topic && send(message)) {
    asking.value = false;
    topic.value = file.value = "";
  }
}

function done(force: boolean) {
  confirming.value = false;
  send({ type: "plan_done", ...(force ? { force } : {}) });
}
</script>

<template>
  <div class="planning">
    <div v-if="store.planning" class="flex wrap">
      <span class="badge purple" :title="'Since ' + store.planning.since"><Icon name="pen" :size="13" />Planning: {{ store.planning.topic }}</span>
      <code class="small sub">{{ store.planning.file }}</code>
      <div class="sep"></div>
      <button class="btn sm good" :disabled="!store.live" @click="done(false)"><Icon name="send" :size="14" />Start the work</button>
      <button class="btn sm bad" :disabled="!store.live" :aria-expanded="confirming" @click="confirming = !confirming">
        <Icon name="x" :size="14" />Drop plan
      </button>
    </div>
    <div v-else-if="!asking" class="flex">
      <button class="btn sm" :disabled="!store.live" @click="open"><Icon name="pen" :size="14" />Plan</button>
    </div>
    <form v-else class="flex wrap planform" @submit.prevent="start">
      <input ref="field" v-model="topic" class="grow" aria-label="Plan topic" placeholder="What to plan, in one line" maxlength="200" />
      <input v-model="file" aria-label="Existing plan file (optional)" placeholder="plans/existing.md (optional)" />
      <button class="btn sm primary" :disabled="!store.live || !topic.trim()">Start planning</button>
      <button type="button" class="btn sm ghost" @click="asking = false">Cancel</button>
    </form>
    <div v-if="confirming && store.planning" class="flex wrap note red small" role="alert">
      Drop the plan? Planning ends and no work starts. A saved plan file stays.
      <button class="btn sm bad" :disabled="!store.live" @click="done(true)">Drop plan</button>
      <button class="btn sm ghost" @click="confirming = false">Keep planning</button>
    </div>
    <div v-else-if="store.planError" class="flex wrap note red small" role="alert">
      {{ store.planError }}
      <button v-if="notSaved" class="btn sm bad" @click="confirming = true">Drop plan</button>
    </div>
  </div>
</template>
