<script setup lang="ts">
import { computed, ref, watchEffect } from "vue";
import logo from "../../assets/logo.svg";
import { age, connect, follow, grouped, live, members, memberStates, now, own, pageTitle, prs, ready, refresh, shown, store, waiting } from "./store";
import Agent from "./Agent.vue";
import Health from "./Health.vue";
import Icon from "./Icon.vue";
import IntakeTable from "./IntakeTable.vue";
import Linked from "./Linked";
import Project from "./Project.vue";
import Overview from "./Overview.vue";
import Workers from "./Workers.vue";
import Worker from "./Worker.vue";
import Usage from "./Usage.vue";
import WorkspaceFilter from "./WorkspaceFilter.vue";

const light = ref(localStorage.getItem("theme") === "light");
watchEffect(() => {
  document.documentElement.classList.toggle("light", light.value);
  localStorage.setItem("theme", light.value ? "light" : "dark");
});

const page = ref("Overview");
const title = ref("kmalu");
watchEffect(() => document.title = pageTitle(title.value, waiting.value));
const target = ref("");
const workspace = ref("");
const intake = computed(() => {
  const failed = shown.value.find(s => s.intake.error);
  const times = shown.value.map(s => s.intake.fetched).filter(t => t !== undefined).sort();
  return {
    error: failed && (grouped.value ? failed.name + ": " : "") + failed.intake.error,
    fetched: times[0],
    refreshing: shown.value.some(s => s.refreshing),
    live: shown.value.some(s => live(s.name)),
  };
});
const github = computed(() => {
  const { error, fetched } = intake.value;
  if (error) return error;
  if (intake.value.refreshing) return "Refreshing…";
  if (!fetched) return "";
  const time = age(fetched);
  return time === "now" ? "just now" : time.replace(/m$/, " min") + " ago";
});
function route() {
  // #/agent/<id> and #/project/<name> are the own workspace; #/w/<workspace>/agent/<id> another one.
  const match = location.hash.match(/^#\/(?:w\/([^/]*)\/)?(agent|project|worker)\/([^/]*)$/);
  let name = "", where = "";
  try {
    name = decodeURIComponent(match?.[3] ?? "");
    where = decodeURIComponent(match?.[1] ?? "");
  } catch { name = ""; }
  workspace.value = where || own.value;
  follow(match?.[2] === "agent" ? name : "", workspace.value);
  target.value = name;
  page.value = match?.[2] === "worker" ? "Worker" : location.hash === "#/workers" ? "Workers"
    : match?.[2] === "project" ? "Project" : location.hash === "#/prs" ? "Pull requests"
    : location.hash === "#/usage" ? "Usage" : location.hash === "#/health" ? "Health" : "Overview";
  title.value = "kmalu · " + (name || (page.value === "Project" ? "Other" : page.value));
  window.scrollTo(0, 0);
}
route();
window.addEventListener("hashchange", route);
window.setInterval(() => now.value = Date.now(), 10000);
// The own workspace's name comes with /api/info: route again so that short links point at it.
connect().then(route);
</script>

<template>
  <main v-if="store.login" class="frame login">Run <code>kmalu web</code> to log in.</main>
  <template v-else>
    <header>
      <div class="frame flex top">
        <a class="brand" href="#/"><img :src="logo" width="32" height="32" alt="" />kmalu</a>
        <template v-if="store.info">
          <span v-for="m in members" :key="m.name" class="badge" :class="m.online ? 'mint' : 'sub'"
            :title="grouped ? memberStates[m.state] + (m.reason ? ' · ' + m.reason : '') : undefined">{{ m.name }}</span>
        </template>
        <div class="sep"></div>
        <nav>
          <a class="navlink" :class="{active: !store.agentId && page === 'Overview'}" href="#/"><Icon name="grid" />Overview</a>
          <a class="navlink" :class="{active: page === 'Pull requests'}" href="#/prs"><Icon name="pr" />Pull requests<span class="counter">{{ prs.length }}</span></a>
          <a class="navlink" :class="{active: page === 'Usage'}" href="#/usage"><Icon name="chart" />Usage</a>
          <a class="navlink" :class="{active: page === 'Workers' || page === 'Worker'}" href="#/workers"><Icon name="people" />Workers</a>
          <a class="navlink" :class="{active: page === 'Health'}" href="#/health"><Icon name="pulse" />Health</a>
        </nav>
        <div class="flex tools">
          <div class="flex github sub small">
            <span :class="{red: intake.error}" :title="intake.error ?? intake.fetched">GitHub {{ github }}</span>
            <button class="iconbtn ghost" aria-label="Refresh GitHub" :disabled="!intake.live || intake.refreshing"
              @click="refresh()"><Icon name="refresh" /></button>
          </div>
          <span class="flex live sub" role="status"><i class="dot online" :class="store.live ? 'green' : 'amber'"></i>
            {{ store.live ? "Live" : "Offline, reconnecting" }}
          </span>
          <button class="iconbtn ghost" :aria-label="'Switch to ' + (light ? 'dark' : 'light') + ' theme'" @click="light = !light">
            <Icon :name="light ? 'moon' : 'sun'" :size="19" />
          </button>
        </div>
      </div>
    </header>
    <div class="frame">
      <main v-if="ready">
        <Agent v-if="store.agentId" :key="store.agentWorkspace + '/' + store.agentId" />
        <Usage v-else-if="page === 'Usage'" />
        <Workers v-else-if="page === 'Workers'" />
        <Worker v-else-if="page === 'Worker'" :key="workspace + '/' + target" :workspace="workspace" :run-key="target" />
        <Health v-else-if="page === 'Health'" />
        <Project v-else-if="page === 'Project'" :key="workspace + '/' + target" :name="target" :workspace="workspace" />
        <template v-else-if="page === 'Pull requests'">
          <div class="between wrap pagehead">
            <h1 class="flex">Pull requests<span class="counter">{{ prs.length }}</span></h1>
            <WorkspaceFilter />
          </div>
          <IntakeTable mode="prs" :items="prs" />
        </template>
        <Overview v-else />
        <section v-if="store.notices.length">
          <div class="sectionhead"><h2><Icon name="inbox" />Notices</h2></div>
          <div class="panel">
            <div v-for="(notice, index) in store.notices" :key="index" class="row between notice">
              <span><Linked :text="notice.text" /></span><time :title="notice.at">{{ age(notice.at) }}</time>
            </div>
          </div>
        </section>
      </main>
      <main v-else-if="page === 'Workers' || page === 'Worker'">
        <div class="panel empty" role="status">{{ store.live ? "Loading workers…" : "Daemon offline, reconnecting…" }}</div>
      </main>
    </div>
    <div id="toast" role="status">{{ store.toast }}</div>
  </template>
</template>
