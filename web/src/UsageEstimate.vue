<script setup lang="ts">
import { computed } from "vue";
import { costSource, count, estimated, unpriced, type Totals } from "./usage";

const props = defineProps<{ row: Totals; showSource?: boolean }>();
const note = computed(() => [
  props.showSource && costSource(props.row),
  props.row.login && "at API prices",
].filter(Boolean).join(" · "));
</script>

<template>
  {{ estimated(row) }}
  <div v-if="note" class="small dim">{{ note }}</div>
  <div v-if="row.unpricedTurns && !unpriced(row)" class="small amber">{{ count(row.unpricedTurns) }} unpriced</div>
</template>
