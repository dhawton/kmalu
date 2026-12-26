import { h, type VNode } from "vue";
import { linkify } from "../../src/view/links";

/** Text with its PR and issue references as links. Vue escapes the text: agent text never becomes HTML. */
export function refNodes(text: string, repo?: string | null): (string | VNode)[] {
  return linkify(text, repo).map(p => p.url
    ? h("a", { class: "link", href: p.url, target: "_blank", rel: "noopener noreferrer", title: p.url }, p.text)
    : p.text);
}

export default function Linked({ text, repo }: { text: string; repo?: string | null }) {
  return refNodes(text, repo);
}
