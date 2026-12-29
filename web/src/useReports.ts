import { computed, onMounted, onUnmounted, watch } from "vue";
import { live, send, shown, type Space } from "./store";

/** Poll only while the view is mounted. A newly connected workspace gets its first report immediately. */
export function useReports(...types: (keyof Space["reportErrors"])[]) {
  const online = computed(() => shown.value.filter(s => live(s.name)));
  function refresh(spaces = online.value) {
    for (const s of spaces) for (const type of types) send({ type }, s.name);
  }
  watch(online, (spaces, previous) => refresh(spaces.filter(s => !previous.includes(s))));
  let timer: number;
  onMounted(() => {
    refresh();
    timer = window.setInterval(refresh, 60_000);
  });
  onUnmounted(() => window.clearInterval(timer));
}
