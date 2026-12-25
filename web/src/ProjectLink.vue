<script setup lang="ts">
import { computed } from "vue";
import { projectUrl, store } from "./store";

const props = defineProps<{ name: string }>();
const color = computed(() => ["mint", "purple", "blue", "amber"][store.projects.findIndex(p => p.name === props.name) % 4] ?? "sub");
</script>

<template>
  <a class="link project-link" :href="projectUrl(name)">
    <span class="picon" :class="color">{{ (name[0] ?? "O").toUpperCase() }}</span>{{ name || "Other" }}
  </a>
</template>
