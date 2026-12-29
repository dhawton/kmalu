<script setup lang="ts">
import { computed } from "vue";
import { age, now, shown, workerUrl } from "./store";
import { clamp, limitPlot, percent, riskColor, riskLabel, stale } from "./insights";
import { count, money } from "./usage";
import { stamp } from "./workers";
import { useReports } from "./useReports";
import Icon from "./Icon.vue";
import PercentChart from "./PercentChart.vue";
import ProjectLink from "./ProjectLink.vue";
import WorkspaceTag from "./WorkspaceTag.vue";

useReports("limits", "burn");
const subscriptions = computed(() => shown.value.flatMap(s => s.limits?.subscriptions.map(sub => ({
  ...sub, workspace: s.name, windows: sub.windows.map(w => ({ ...w, plot: limitPlot(w) })),
})) ?? []));
const rows = computed(() => shown.value.flatMap(s => s.burn?.rows.map(r => ({
  ...r, workspace: s.name,
  rates: r.limits?.map(l => {
    const sub = s.limits?.subscriptions.find(sub => sub.backend === l.backend && sub.provider === l.provider);
    return (sub?.label ?? l.provider) + " " + l.window + " " + l.percentPerHour + "%";
  }),
})) ?? []));
const hasRates = computed(() => rows.value.some(r => r.rates?.length));
</script>

<template>
  <section class="limits">
    <div class="sectionhead between wrap">
      <h2><Icon class="sub" name="clock" :size="20" />Limits</h2>
      <div v-if="subscriptions.some(s => s.windows.length)" class="limit-key flex wrap small sub">
        <span>Recorded</span><span>Even pace</span><span>Projected</span>
      </div>
    </div>
    <div class="panel">
      <p v-for="s in shown.filter(s => s.reportErrors.limits)" :key="s.name" class="note amber" role="alert">
        {{ s.name }} · {{ s.reportErrors.limits }}
      </p>
      <div v-if="shown.some(s => !s.limits && !s.reportErrors.limits)" class="empty" role="status">Loading limits…</div>
      <div v-else-if="!subscriptions.length && !shown.some(s => s.reportErrors.limits)" class="empty">No subscription logins</div>
      <div v-for="sub in subscriptions" :key="JSON.stringify([sub.workspace, sub.backend, sub.provider, sub.label])" class="row limit-row">
        <div class="limit-name">
          <h3>{{ sub.label }}</h3>
          <WorkspaceTag :name="sub.workspace" />
        </div>
        <div v-if="sub.note || !sub.windows.length" class="small sub">{{ sub.note || "No limit readings yet" }}</div>
        <div v-for="w in sub.windows" :key="w.name" class="limit-window">
          <div class="grow">
            <div class="between wrap">
              <strong>{{ w.name }} · {{ percent(w.usedPercent) }} used</strong>
              <span class="pill" :class="riskColor[w.risk]">{{ riskLabel(w) }}</span>
            </div>
            <div class="meter" :class="riskColor[w.risk]" aria-hidden="true">
              <i :style="{ width: clamp(w.usedPercent) + '%' }"></i>
              <i v-if="w.projectedPercent != null" class="extra" :style="{ width: Math.max(0, clamp(w.projectedPercent) - clamp(w.usedPercent)) + '%' }"></i>
              <b v-if="w.pacePercent != null" :style="{ left: clamp(w.pacePercent) + '%' }"></b>
            </div>
            <div class="between wrap small sub">
              <span v-if="w.pacePercent != null">Even pace {{ percent(w.pacePercent) }}</span>
              <span v-if="w.projectedPercent != null">Projected {{ percent(w.projectedPercent) }}</span>
            </div>
            <div class="flex wrap small sub">
              <span v-if="!w.resetsAt">Reset unknown</span>
              <span v-else-if="Date.parse(w.resetsAt) <= now">Reset {{ stamp(w.resetsAt) }} · awaiting reading</span>
              <span v-else-if="w.risk !== 'exhausted'">Resets {{ stamp(w.resetsAt) }}</span>
              <span v-if="stale(w, now)" class="amber" :title="w.readAt">Reading {{ age(w.readAt) }} old</span>
            </div>
          </div>
          <PercentChart :plot="w.plot" :label="sub.label + ' ' + w.name + ' recorded use'" :class="riskColor[w.risk]" />
        </div>
      </div>
    </div>
  </section>
  <section class="burn">
    <div class="between sectionhead">
      <h2><Icon class="sub" name="pulse" :size="20" />Burning now</h2>
      <span class="small sub">Last hour</span>
    </div>
    <div class="panel usage-table">
      <p v-for="s in shown.filter(s => s.reportErrors.burn)" :key="s.name" class="note amber" role="alert">
        {{ s.name }} · {{ s.reportErrors.burn }}
      </p>
      <div v-if="shown.some(s => !s.burn && !s.reportErrors.burn)" class="empty" role="status">Loading activity…</div>
      <div v-else-if="!rows.length && !shown.some(s => s.reportErrors.burn)" class="empty">Nothing ran in the last hour</div>
      <table v-if="rows.length" aria-label="Burning now">
        <thead><tr><th>Project or worker</th><th>Tokens / h</th><th>Est. cost / h</th><th v-if="hasRates">Est. limit use / h</th><th>Models</th></tr></thead>
        <tbody>
          <tr v-for="r in rows" :key="JSON.stringify([r.workspace, r.kind, r.key, r.project])" class="tr">
            <td>
              <ProjectLink v-if="r.kind === 'project'" :name="r.project" :workspace="r.workspace" />
              <template v-else>
                <a class="link" :href="workerUrl(r.key, r.workspace)"><Icon name="people" class="sub" :size="14" />{{ r.label }}</a>
                <span class="small sub"> / {{ r.project || 'Other' }}</span>
              </template>
              <WorkspaceTag :name="r.workspace" />
            </td>
            <td data-label="Tokens / h">{{ count(r.tokensPerHour) }}</td>
            <td data-label="Est. cost / h">
              {{ r.costPerHour == null ? "unknown" : money(r.costPerHour) }}
              <span v-if="r.unpricedTurns && r.costPerHour != null" class="small amber"> · {{ r.unpricedTurns }} unpriced</span>
            </td>
            <td v-if="hasRates" data-label="Est. limit use / h" class="burn-rates">{{ r.rates?.join(" · ") || "—" }}</td>
            <td data-label="Models" class="small sub">{{ r.models.join(", ") || "—" }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
