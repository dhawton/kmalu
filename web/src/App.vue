<script setup lang="ts">
import { ref, watchEffect } from "vue";
import logo from "../../assets/logo.svg";
import { age, connect, follow, now, store } from "./store";
import Agent from "./Agent.vue";
import Health from "./Health.vue";
import Icon from "./Icon.vue";
import Overview from "./Overview.vue";

const light = ref(localStorage.getItem("theme") === "light");
watchEffect(() => {
  document.documentElement.classList.toggle("light", light.value);
  localStorage.setItem("theme", light.value ? "light" : "dark");
});

const health = ref(false);
function route() {
  const id = location.hash.match(/^#\/agent\/([^/]+)$/)?.[1];
  health.value = location.hash === "#/health";
  try { follow(id ? decodeURIComponent(id) : ""); }
  catch { follow(""); }
  document.title = "kmalu · " + (store.agentId || (health.value ? "Health" : "Overview"));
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
          <a class="navlink" :class="{active: !store.agentId && !health}" href="#/"><Icon name="grid" />Overview</a>
          <a class="navlink" :class="{active: health}" href="#/health"><Icon name="pulse" />Health</a>
        </nav>
        <div class="flex tools">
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
        <Health v-else-if="health" />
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
