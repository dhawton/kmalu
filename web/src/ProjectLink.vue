<script setup lang="ts">
import { computed } from "vue";
import { grouped, projectUrl, store } from "./store";

const props = defineProps<{ name: string; workspace: string; labeled?: boolean }>();
const color = computed(() => ["mint", "purple", "blue", "amber"][(store.spaces[props.workspace]?.projects ?? []).findIndex(p => p.name === props.name) % 4] ?? "sub");
</script>

<template>
  <a class="link project-link" :href="projectUrl(name, workspace)">
    <span class="picon" :class="color">{{ (name[0] ?? "O").toUpperCase() }}</span>{{ name || "Other" }}
    <span v-if="labeled && grouped" class="small dim">/ {{ workspace }}</span>
  </a>
</template>
