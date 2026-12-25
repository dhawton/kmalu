<script setup lang="ts">
import { computed, ref } from "vue";
import { grouped, live, members, own, send, store } from "./store";
import Icon from "./Icon.vue";

const props = defineProps<{ project?: string; workspace?: string }>();
const dialog = ref<HTMLDialogElement>();
/** `workspace` and `project` joined by a newline (neither can hold one). */
const selected = ref("");
const title = ref("");
// The workspaces to choose from: the given one, else every live one (the filter's choice first).
const targets = computed(() => (props.workspace ? [props.workspace] : members.value.map(m => m.name).filter(name => live(name)))
  .map(name => ({ name, projects: store.spaces[name]?.projects ?? [] })));
const choice = computed(() => {
  const [workspace = own.value, project = ""] = selected.value.split("\n");
  return { workspace, project };
});
const anyLive = computed(() => targets.value.some(t => live(t.name)));

function open() {
  const first = targets.value.find(t => t.name === store.filter) ?? targets.value[0];
  const workspace = first?.name ?? own.value;
  selected.value = workspace + "\n" + (props.project ?? first?.projects[0]?.name ?? "");
  title.value = "";
  dialog.value?.showModal();
}
function submit() {
  const { workspace, project } = choice.value;
  if (title.value.trim() && send({
    type: "queue_add", project, title: title.value.trim(), source: { kind: "asked" },
  }, workspace)) dialog.value?.close();
}
</script>

<template>
  <button class="btn good" :disabled="!anyLive" @click="open"><Icon name="plus" />Add to queue</button>
  <dialog ref="dialog" class="panel" aria-labelledby="add-title">
    <form @submit.prevent="submit">
      <h2 id="add-title">Add to queue</h2>
      <label>Project
        <select v-model="selected">
          <template v-for="t in targets" :key="t.name">
            <optgroup v-if="grouped" :label="t.name">
              <option v-for="p in t.projects" :key="p.name" :value="t.name + '\n' + p.name">{{ p.name }}</option>
              <option :value="t.name + '\n'">Other</option>
            </optgroup>
            <template v-else>
              <option v-for="p in t.projects" :key="p.name" :value="t.name + '\n' + p.name">{{ p.name }}</option>
              <option :value="t.name + '\n'">Other</option>
            </template>
          </template>
        </select>
      </label>
      <label>Title<input v-model="title" autofocus required maxlength="200" placeholder="What needs doing?" /></label>
      <div class="flex actions">
        <button type="button" class="btn" @click="dialog?.close()">Cancel</button>
        <button class="btn primary" :disabled="!live(choice.workspace) || !title.trim()">Add to queue</button>
      </div>
    </form>
  </dialog>
</template>
