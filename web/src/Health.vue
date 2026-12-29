<script setup lang="ts">
import { onMounted } from "vue";
import { age, grouped, send, shown, store } from "./store";
import Machine from "./Machine.vue";
import { useReports } from "./useReports";
import Icon from "./Icon.vue";
import WorkspaceFilter from "./WorkspaceFilter.vue";

useReports("machine");
onMounted(() => { for (const s of shown.value) send({ type: "status" }, s.name); });
</script>

<template>
  <div class="between wrap pagehead">
    <h1>Health</h1>
    <WorkspaceFilter />
  </div>
  <p class="sub">{{ store.info?.version }}</p>
  <template v-for="s in shown" :key="s.name">
    <h2 v-if="grouped" class="wshead">{{ s.name }}</h2>
    <Machine :space="s" />
    <section>
      <div class="sectionhead"><h2><Icon class="sub" name="shield" :size="20" />Backend logins</h2></div>
      <div class="panel tablewrap">
        <table v-if="s.backends.length">
          <thead><tr>
            <th>Backend</th><th>Provider</th><th>Status</th><th>Detail</th><th>Remaining</th><th>Resets</th><th>Checked</th>
          </tr></thead>
          <tbody>
            <tr v-for="b in s.backends" :key="b.backend + b.provider">
              <td>{{ b.backend }}</td><td>{{ b.provider }}</td>
              <td><span class="pill" :class="b.ok ? 'green' : 'red'">{{ b.ok ? "Healthy" : b.reason ?? "Unhealthy" }}</span></td>
              <td class="description">{{ b.detail ?? "—" }}</td><td>{{ b.remaining ?? "—" }}</td>
              <td>{{ b.resetsAt ? new Date(b.resetsAt).toLocaleString() : "—" }}</td>
              <td><time :title="b.checkedAt">{{ age(b.checkedAt) }}</time></td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">No backend checks yet</div>
      </div>
    </section>
    <section>
      <div class="sectionhead"><h2><Icon class="sub" name="clock" :size="20" />Model cooldowns</h2></div>
      <div class="panel tablewrap">
        <table v-if="s.cooldowns.length">
          <thead><tr><th>Model</th><th>Provider</th><th>Reason</th><th>Until</th></tr></thead>
          <tbody>
            <tr v-for="c in s.cooldowns" :key="c.provider + c.model">
              <td>{{ c.model }}</td><td>{{ c.provider }}</td><td class="amber">{{ c.reason }}</td>
              <td>{{ c.until ? new Date(c.until).toLocaleString() : "Next healthy check" }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty">No active cooldowns</div>
      </div>
    </section>
  </template>
</template>
