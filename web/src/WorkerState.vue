<script setup lang="ts">
import type { WorkerRecord } from "../../src/daemon/protocol";
import { colors, stateName } from "./store";

defineProps<{ run: WorkerRecord }>();
</script>

<template>
  <span v-if="run.live" class="pill" :class="colors[run.live.state]" :title="run.live.detail">{{ stateName(run.live.state) }}</span>
  <span v-else class="pill" :class="run.outcome === 'done' ? 'mint' : run.outcome === 'failed' ? 'red' : 'sub'">
    {{ run.outcome || (run.closed ? "unknown" : "open") }}
  </span>
  <span v-if="!run.recorded" class="small amber">limited data</span>
</template>
