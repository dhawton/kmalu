<script setup lang="ts">
import { nextTick, ref } from "vue";
import type { OpenQuestion } from "../../src/daemon/protocol";
import { age, agentUrl, live, send, type Tagged } from "./store";
import Icon from "./Icon.vue";
import WorkspaceTag from "./WorkspaceTag.vue";

const { question } = defineProps<{ question: Tagged<OpenQuestion> }>();
const other = ref(false);
const text = ref("");
const input = ref<HTMLInputElement>();

async function toggle() {
  other.value = !other.value;
  await nextTick();
  input.value?.focus();
}

function reply(answer: string) {
  if (answer.trim()) send({ type: "user_reply", re: question.id, text: answer }, question.workspace);
}
</script>

<template>
  <div class="row request">
    <span class="type purple"><Icon name="question" />Question</span>
    <a class="projtag" :href="agentUrl(question.from, question.workspace)"><i class="dot purple"></i>{{ question.from }}</a>
    <span class="reqtitle"><WorkspaceTag :name="question.workspace" />{{ question.text }}</span>
    <div class="actions flex wrap">
      <button v-for="(option, i) in question.options" :key="i" class="btn sm" :disabled="!live(question.workspace)" @click="reply(option)">
        {{ option }}
      </button>
      <button v-if="question.options.length" class="btn sm other" :aria-expanded="other" @click="toggle">
        <Icon name="pen" :size="14" />Other…
      </button>
      <form v-if="other || !question.options.length" class="flex" @submit.prevent="reply(text)">
        <input ref="input" v-model="text" class="grow" aria-label="Your answer" placeholder="Your answer…" />
        <button class="btn good" :disabled="!live(question.workspace) || !text.trim()">Reply</button>
      </form>
    </div>
    <time :title="question.at">{{ age(question.at) }}</time>
    <a class="chev sub" :href="agentUrl(question.from, question.workspace)" :aria-label="'Open ' + question.from"><Icon name="right" /></a>
  </div>
</template>
