<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import type { IntakeItem } from "../../src/daemon/protocol";
import { board, columns, incomingItems } from "./flow";
import { enqueue, grouped, live, now, shown, type Tagged } from "./store";
import AddToQueue from "./AddToQueue.vue";
import FlowCard from "./FlowCard.vue";
import Icon from "./Icon.vue";
import ProjectLink from "./ProjectLink.vue";

// One lane per workspace and project: each workspace keeps its own queue and intake.
const rows = computed(() => shown.value.flatMap(s =>
  board(s.projects, s.queue, s.agents, incomingItems(s.intake.items, s.queue), now.value)
    .map(row => ({ ...row, workspace: s.name, key: s.name + "/" + row.name }))));
const list = ref(window.matchMedia("(max-width: 760px)").matches);
const collapsed = ref(new Set<string>());
const expanded = ref(false);
const dragging = ref<Tagged<IntakeItem>>();
const target = (row: { name: string; workspace: string }) =>
  dragging.value?.project === row.name && dragging.value.workspace === row.workspace;

function drag(event: DragEvent, item?: IntakeItem) {
  if (!item || !event.dataTransfer) return;
  dragging.value = item as Tagged<IntakeItem>;
  event.dataTransfer.setData("text/plain", item.url);
  event.dataTransfer.effectAllowed = "move";
}
function drop(row: { name: string; workspace: string }) {
  if (dragging.value && target(row)) enqueue(dragging.value);
  dragging.value = undefined;
}
function escape(event: KeyboardEvent) {
  if (event.key === "Escape" && !document.querySelector("dialog[open]")) expanded.value = false;
}
onMounted(() => window.addEventListener("keydown", escape));
onUnmounted(() => window.removeEventListener("keydown", escape));
</script>

<template>
  <section id="board" :class="{expanded, list}">
    <div class="sectionhead between wrap">
      <h2><Icon class="sub" name="board" :size="20" />Flow board<span class="counter">{{ rows.reduce((n, r) => n + r.count, 0) }}</span></h2>
      <div class="flex board-tools">
        <AddToQueue />
        <div class="seg">
          <button :aria-pressed="!list" @click="list = false"><Icon name="board" :size="14" />Board</button>
          <button :aria-pressed="list" @click="list = true"><Icon name="list" :size="14" />List</button>
        </div>
        <button class="iconbtn" :title="expanded ? 'Exit full screen' : 'Full screen'" @click="expanded = !expanded">
          <Icon :name="expanded ? 'shrink' : 'expand'" />
        </button>
      </div>
    </div>
    <div class="panel boardpanel">
      <div v-if="rows.length" class="boardgrid">
        <div v-if="!list" class="cols">
          <div v-for="col in columns" :key="col.key" class="flex">
            <Icon :name="col.icon" :class="col.color" :size="17" />{{ col.label }}<small v-if="col.key === 'done'" class="dim">24h</small>
            <span class="counter">{{ rows.reduce((n, r) => n + r.slots[col.key].length, 0) }}</span>
          </div>
        </div>
        <template v-for="row in rows" :key="row.key">
          <div class="flex lane">
            <button class="iconbtn ghost" :aria-expanded="!collapsed.has(row.key)"
              :title="(collapsed.has(row.key) ? 'Expand ' : 'Collapse ') + (row.name || 'Other') + (grouped ? ' / ' + row.workspace : '')"
              @click="collapsed.has(row.key) ? collapsed.delete(row.key) : collapsed.add(row.key)">
              <Icon :name="collapsed.has(row.key) ? 'right' : 'down'" />
            </button>
            <ProjectLink :name="row.name" :workspace="row.workspace" />
            <span class="small dim">/ {{ row.workspace }}</span>
            <span class="grow"></span>
            <span class="small dim">{{ row.count }} {{ row.count === 1 ? "item" : "items" }}</span>
          </div>
          <template v-if="!collapsed.has(row.key)">
            <div v-if="!row.count" class="empty">No active work</div>
            <div v-else class="slots">
              <div v-for="col in columns" :key="col.key" class="slot" :class="[col.key, {drag: col.key === 'queued' && target(row)}]"
                @dragover="col.key === 'queued' && target(row) && $event.preventDefault()"
                @drop.prevent="col.key === 'queued' && drop(row)">
                <div v-for="(card, i) in row.slots[col.key]" :key="card.key" class="card"
                  :draggable="!!card.incoming && !list && live(row.workspace)" @dragstart="drag($event, card.incoming)" @dragend="dragging = undefined">
                  <span v-if="list" class="flex small" :class="col.color">
                    <Icon :name="col.icon" />{{ col.label }}{{ col.key === "done" ? " · 24h" : "" }}
                  </span>
                  <FlowCard :card="card" :workspace="row.workspace" :previous="row.slots[col.key][i-1]" :next="row.slots[col.key][i+1]" />
                </div>
              </div>
            </div>
          </template>
        </template>
      </div>
      <div v-else class="empty">No active work</div>
    </div>
  </section>
</template>
