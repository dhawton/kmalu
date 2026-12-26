<script setup lang="ts">
import type { IntakeItem } from "../../src/daemon/protocol";
import { externalUrl } from "./flow";
import { age, enqueue, live, type Tagged } from "./store";
import Icon from "./Icon.vue";
import ProjectLink from "./ProjectLink.vue";

defineProps<{ items: Tagged<IntakeItem>[]; mode: "incoming" | "issues" | "prs" }>();

const ciColors = { passing: "green", failing: "red", pending: "amber", none: "sub" };
const reviews = { approved: "Approved", changes_requested: "Changes requested", review_required: "Review required", none: "None" };
</script>

<template>
  <div v-if="!items.length" class="panel empty">
    <Icon :name="mode === 'prs' ? 'pr' : mode === 'issues' ? 'issue' : 'inbox'" :size="21" />
    {{ mode === "prs" ? "No open pull requests" : mode === "issues" ? "No open issues" : "No incoming items" }}
  </div>
  <div v-else class="panel tablewrap intake">
    <table>
      <thead><tr>
        <th>Project</th><th>{{ mode === "prs" ? "Pull request" : mode === "issues" ? "Issue" : "Incoming" }}</th>
        <template v-if="mode === 'prs'"><th>CI</th><th>Review</th><th>Mergeable</th></template>
        <template v-else><th>Labels</th><th v-if="mode === 'incoming'">Type</th></template>
        <th>Author</th><th>Age</th><th v-if="mode === 'incoming'"></th>
      </tr></thead>
      <tbody>
        <tr v-for="item in items" :key="item.workspace + '/' + item.url" class="tr">
          <td><ProjectLink :name="item.project" :workspace="item.workspace" labeled /></td>
          <td class="description">
            <a class="link" :href="externalUrl(item.url)" target="_blank" rel="noopener noreferrer">
              <Icon class="sub" :name="item.kind" :size="15" />{{ item.title }}
            </a>
            <div class="flex wrap small sub">
              <a class="link" :href="externalUrl(item.url)" target="_blank" rel="noopener noreferrer">{{ item.repo }}#{{ item.number }}</a>
              <span v-if="item.assignedToMe" class="badge mint">Assigned to me</span>
              <span v-if="item.draft" class="badge sub">Draft</span>
              <span v-if="item.needsMe" class="badge amber">Needs you · {{ item.needsMe === "review" ? "Review" : "LGTM" }}</span>
            </div>
          </td>
          <template v-if="mode === 'prs'">
            <td data-label="CI"><span class="pill" :class="ciColors[item.ci ?? 'none']">{{ item.ci ?? "unknown" }}</span></td>
            <td data-label="Review">{{ item.review ? reviews[item.review] : "—" }}</td>
            <td data-label="Mergeable" :class="{green: item.mergeable === 'yes', red: item.mergeable === 'no'}">{{ item.mergeable ?? "unknown" }}</td>
          </template>
          <template v-else>
            <td class="labels">
              <span v-for="label in item.labels" :key="label" class="badge sub">{{ label }}</span>
              <span v-if="!item.labels.length" class="dim">—</span>
            </td>
            <td v-if="mode === 'incoming'">{{ item.kind === "pr" ? "Pull request" : "Issue" }}</td>
          </template>
          <td>@{{ item.author }}</td>
          <td><time :title="item.created">{{ age(item.created) }}</time></td>
          <td v-if="mode === 'incoming'">
            <button class="btn sm good" :disabled="!live(item.workspace)" @click="enqueue(item)"><Icon name="plus" :size="14" />Queue</button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
