<script setup lang="ts">
import { onMounted } from "vue";
import { age, send, store } from "./store";
import Icon from "./Icon.vue";

onMounted(() => send({ type: "status" }));
</script>

<template>
  <h1 class="pagehead">Health</h1>
  <p class="sub">{{ store.info?.version }}</p>
  <section>
    <div class="sectionhead"><h2><Icon class="sub" name="shield" :size="20" />Backend logins</h2></div>
    <div class="panel tablewrap">
      <table v-if="store.backends.length">
        <thead><tr>
          <th>Backend</th><th>Provider</th><th>Status</th><th>Detail</th><th>Remaining</th><th>Resets</th><th>Checked</th>
        </tr></thead>
        <tbody>
          <tr v-for="b in store.backends" :key="b.backend + b.provider">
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
      <table v-if="store.cooldowns.length">
        <thead><tr><th>Model</th><th>Provider</th><th>Reason</th><th>Until</th></tr></thead>
        <tbody>
          <tr v-for="c in store.cooldowns" :key="c.provider + c.model">
            <td>{{ c.model }}</td><td>{{ c.provider }}</td><td class="amber">{{ c.reason }}</td>
            <td>{{ c.until ? new Date(c.until).toLocaleString() : "Next healthy check" }}</td>
          </tr>
        </tbody>
      </table>
      <div v-else class="empty">No active cooldowns</div>
    </div>
  </section>
</template>
