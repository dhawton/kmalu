<script setup lang="ts">
import { computed } from "vue";
import { age, type Line } from "./store";
import Icon from "./Icon.vue";
import Linked from "./Linked";
import Markdown from "./Markdown";

const props = defineProps<{ lines: Line[]; agent: string; repo?: string | null }>();
const tools = computed(() => {
  const names = new Map<string, string>();
  for (const line of props.lines) if (line.type === "tool_call") names.set(line.id, line.name);
  return names;
});
</script>

<template>
  <template v-for="(line, index) in lines" :key="line.ts + '/' + index">
    <div v-if="line.type === 'user' || line.type === 'assistant'" class="row log">
      <div class="flex">
        <Icon v-if="line.type === 'assistant'" name="star" class="mint" />
        <strong>{{ line.type === "user" ? "You" : line.model ?? agent }}</strong>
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
</template>
