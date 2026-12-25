<script setup lang="ts">
import { ref } from "vue";
import { send, store } from "./store";
import Icon from "./Icon.vue";

const props = defineProps<{ project?: string }>();
const dialog = ref<HTMLDialogElement>();
const selected = ref("");
const title = ref("");

function open() {
  selected.value = props.project ?? store.projects[0]?.name ?? "";
  title.value = "";
  dialog.value?.showModal();
}
function submit() {
  if (title.value.trim() && send({
    type: "queue_add", project: selected.value, title: title.value.trim(), source: { kind: "asked" },
  })) dialog.value?.close();
}
</script>

<template>
  <button class="btn good" :disabled="!store.live" @click="open"><Icon name="plus" />Add to queue</button>
  <dialog ref="dialog" class="panel" aria-labelledby="add-title">
    <form @submit.prevent="submit">
      <h2 id="add-title">Add to queue</h2>
      <label>Project
        <select v-model="selected">
          <option v-for="p in store.projects" :key="p.name" :value="p.name">{{ p.name }}</option>
          <option value="">Other</option>
        </select>
      </label>
      <label>Title<input v-model="title" autofocus required maxlength="200" placeholder="What needs doing?" /></label>
      <div class="flex actions">
        <button type="button" class="btn" @click="dialog?.close()">Cancel</button>
        <button class="btn primary" :disabled="!store.live || !title.trim()">Add to queue</button>
      </div>
    </form>
  </dialog>
</template>
