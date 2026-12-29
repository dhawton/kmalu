<script setup lang="ts">
import { computed } from "vue";
import { count, tokens, type Summary } from "./usage";
import { grouped } from "./store";
import UsageEstimate from "./UsageEstimate.vue";

const props = defineProps<{ model: Summary["models"][number] }>();
const sections = computed(() => [
  { title: "By use", rows: props.model.details.uses },
  { title: "By project", rows: props.model.details.projects },
  { title: "Top agents", rows: props.model.details.agents },
]);
const total = computed(() => tokens(props.model));
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
</script>

<template>
  <div class="model-details">
    <template v-for="section in sections" :key="section.title">
      <table v-if="section.rows.length" :aria-label="model.name + ' · ' + section.title">
        <thead><tr>
          <th>{{ section.title }}</th><th>Token share</th><th>Turns</th><th>Tokens in</th><th>Tokens out</th><th>Estimated cost</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in section.rows" :key="JSON.stringify([row.workspace, row.name, row.project])">
            <td>{{ row.name }}<span v-if="row.use" class="sub"> · {{ row.use }} / {{ row.project || 'Other' }}</span>
              <span v-if="grouped && row.workspace" class="sub"> / {{ row.workspace }}</span>
            </td>
            <td>
              <div class="token-share flex">
                <span><i :style="{ width: (total ? tokens(row) / total * 100 : 0) + '%' }"></i></span>
                {{ total ? percent.format(tokens(row) / total) : '—' }}
              </div>
            </td>
            <td data-label="Turns">{{ count(row.turns) }}</td>
            <td data-label="Tokens in">{{ count(row.input) }}</td>
            <td data-label="Tokens out">{{ count(row.output) }}</td>
            <td data-label="Est. cost"><UsageEstimate :row="row" /></td>
          </tr>
        </tbody>
      </table>
    </template>
    <p v-if="model.details.agents.length" class="small sub">Agents show their last use across models, excluding summaries. Numbers are for {{ model.name }} only.</p>
  </div>
</template>
