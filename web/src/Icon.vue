<script setup lang="ts">
const paths = {
  pr: "M6 8v8M4 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M4 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M16 19a2 2 0 1 0 4 0 2 2 0 1 0-4 0M18 16V9q0-4-4-4h-3m3-3-3 3 3 3",
  layers: "M12 3 2 8l10 5 10-5z M2 12l10 5 10-5M2 16l10 5 10-5",
  down: "m6 9 6 6 6-6",
  x: "M6 6l12 12M6 18 18 6",
  chart: "M4 20v-6m6 6V4m6 16V9m5 11v-4",
  board: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M9 3v18m6-18v18",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1",
  expand: "M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5",
  shrink: "M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5",
  working: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 6v12a6 6 0 0 0 0-12Z",
  next: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M10 8l5 4-5 4",
  issue: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  plus: "M12 5v14M5 12h14",
  up: "m6 15 6-6 6 6",
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.5 1.5m11.2 11.2 1.5 1.5m0-14.2-1.5 1.5M6.4 17.6l-1.5 1.5",
  moon: "M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z",
  right: "m9 6 6 6-6 6",
  back: "M21 12H3m7-7-7 7 7 7",
  open: "M6 18 18 6M6 6h12v12",
  mac: "M4 3h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V5q0-2 2-2M12 17v4M8 21h8",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 7v5l3 2",
  inbox: "M3 13 6 4h12l3 9v5q0 2-2 2H5q-2 0-2-2z M3 13h5l2 3h4l2-3h5",
  question: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 4.7 2.5q-1.7 1-1.7 2.5M12 17h.01",
  shield: "M12 2Q8 5 4 5v6q0 7 8 11 8-4 8-11V5q-4 0-8-3M8.5 12l2.5 2.5 4.5-5",
  alert: "M10 4q2-3 4 0l8 14q1 3-2 3H4q-3 0-2-3z M12 9v5m0 3h.01",
  pen: "m4 16 13-13q1-1 2 0l2 2q1 1 0 2L8 20l-5 1z M15 5l4 4",
  done: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M7 12l3 3 7-7",
  people: "M16 21v-2q0-4-4-4H7q-5 0-5 4v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M17 5a3 3 0 0 1 0 6m1 4q4 0 4 5",
  stop: "M5 5h14v14H5z",
  send: "M3 3 22 12 3 21l3-9zM6 12h16",
  terminal: "m4 6 6 6-6 6m9 0h7",
  refresh: "M3 11a9 9 0 0 1 15-6l3 3M21 3v5h-5M21 13a9 9 0 0 1-15 6l-3-3M3 21v-5h5",
  star: "M12 2C14 9 15 10 22 12C15 14 14 15 12 22C10 15 9 14 2 12C9 10 10 9 12 2Z",
};
defineProps<{ name: keyof typeof paths; size?: number }>();
</script>

<template>
  <svg :width="size ?? 16" :height="size ?? 16" viewBox="0 0 24 24" :fill="name === 'star' ? 'currentColor' : 'none'"
    stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path :d="paths[name]" />
  </svg>
</template>
