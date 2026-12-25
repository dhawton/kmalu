<script setup lang="ts">
import { computed, ref, watchEffect } from "vue";
import logo from "../../assets/logo.svg";
import { age, connect, follow, now, pageTitle, prs, send, store } from "./store";
import Agent from "./Agent.vue";
import Health from "./Health.vue";
import Icon from "./Icon.vue";
import IntakeTable from "./IntakeTable.vue";
import Project from "./Project.vue";
import Overview from "./Overview.vue";

const light = ref(localStorage.getItem("theme") === "light");
watchEffect(() => {
  document.documentElement.classList.toggle("light", light.value);
  localStorage.setItem("theme", light.value ? "light" : "dark");
});

const page = ref("Overview");
const title = ref("kmalu");
watchEffect(() => document.title = pageTitle(title.value, store.questions.length));
const project = ref("");
const github = computed(() => {
  const { error, fetched } = store.intake;
  if (error) return error;
  if (store.refreshing) return "Refreshing…";
  if (!fetched) return "";
  const time = age(fetched);
  return time === "now" ? "just now" : time.replace(/m$/, " min") + " ago";
});
function route() {
  const match = location.hash.match(/^#\/(agent|project)\/([^/]*)$/);
  let name = "";
  try { name = decodeURIComponent(match?.[2] ?? ""); }
  catch { name = ""; }
  follow(match?.[1] === "agent" ? name : "");
  project.value = name;
  page.value = match?.[1] === "project" ? "Project" : location.hash === "#/prs" ? "Pull requests"
    : location.hash === "#/health" ? "Health" : "Overview";
  title.value = "kmalu · " + (name || (page.value === "Project" ? "Other" : page.value));
  window.scrollTo(0, 0);
}
route();
window.addEventListener("hashchange", route);
window.setInterval(() => now.value = Date.now(), 10000);
connect();
</script>

<template>
  <main v-if="store.login" class="frame login">Run <code>kmalu web</code> to log in.</main>
  <template v-else>
    <header>
      <div class="frame flex top">
        <a class="brand" href="#/"><img :src="logo" width="32" height="32" alt="" />kmalu</a>
        <span v-if="store.info" class="badge mint">{{ store.info.workspace }}</span>
        <div class="sep"></div>
        <nav>
          <a class="navlink" :class="{active: !store.agentId && page === 'Overview'}" href="#/"><Icon name="grid" />Overview</a>
          <a class="navlink" :class="{active: page === 'Pull requests'}" href="#/prs"><Icon name="pr" />Pull requests<span class="counter">{{ prs.length }}</span></a>
          <a class="navlink" :class="{active: page === 'Health'}" href="#/health"><Icon name="pulse" />Health</a>
        </nav>
        <div class="flex tools">
          <div class="flex github sub small">
            <span :class="{red: store.intake.error}" :title="store.intake.error ?? store.intake.fetched">GitHub {{ github }}</span>
            <button class="iconbtn ghost" aria-label="Refresh GitHub" :disabled="!store.live || store.refreshing"
              @click="store.refreshing = send({ type: 'intake_refresh' })"><Icon name="refresh" /></button>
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
      <main v-if="store.ready">
        <Agent v-if="store.agentId" :key="store.agentId" />
        <Health v-else-if="page === 'Health'" />
        <Project v-else-if="page === 'Project'" :key="project" :name="project" />
        <template v-else-if="page === 'Pull requests'">
          <h1 class="pagehead flex">Pull requests<span class="counter">{{ prs.length }}</span></h1>
          <IntakeTable mode="prs" :items="prs" />
        </template>
        <Overview v-else />
        <section v-if="store.notices.length">
          <div class="sectionhead"><h2><Icon name="inbox" />Notices</h2></div>
          <div class="panel">
            <div v-for="(notice, index) in store.notices" :key="index" class="row between notice">
              {{ notice.text }}<time :title="notice.at">{{ age(notice.at) }}</time>
            </div>
          </div>
        </section>
      </main>
    </div>
    <div id="toast" role="status">{{ store.toast }}</div>
  </template>
</template>
