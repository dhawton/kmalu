<script setup lang="ts">
import { grouped } from "./store";

defineProps<{ name: string }>();
</script>

<template>
  <span v-if="grouped" class="badge sub wstag" :title="'Workspace ' + name">{{ name }}</span>
</template>
