<script setup lang="ts">
import { grouped, members, store } from "./store";
</script>

<template>
  <div v-if="grouped" class="seg" role="group" aria-label="Workspace">
    <button :aria-pressed="!store.filter" @click="store.filter = ''">All</button>
    <button v-for="m in members" :key="m.name" :aria-pressed="store.filter === m.name" @click="store.filter = m.name">{{ m.name }}</button>
  </div>
</template>
