import { h, type VNode } from "vue";

// Only create known elements. Model text stays in text nodes, including inside code fences.
function inline(text: string) {
  const nodes: (string | VNode)[] = [];
  let start = 0;
  const tokens = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|\b_([^_\n]+)_\b|\[([^\[\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi;
  for (const match of text.matchAll(tokens)) {
    const [, code, bold, strong, italic, em, label, href] = match;
    nodes.push(text.slice(start, match.index));
    if (href) nodes.push(h("a", { href, target: "_blank", rel: "noreferrer" }, label));
    else if (code) nodes.push(h("code", code));
    else if (strong || bold) nodes.push(h("strong", strong ?? bold));
    else nodes.push(h("em", italic ?? em));
    start = match.index + match[0].length;
  }
  nodes.push(text.slice(start));
  return nodes;
}

export default function Markdown({ text }: { text: string }) {
  const lines = text.split(/\r?\n/);
  const blocks: VNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++]!;
    if (!line.trim()) continue;
    if (line.startsWith("```")) {
      const start = i;
      while (i < lines.length && !lines[i]!.startsWith("```")) i++;
      blocks.push(h("pre", h("code", lines.slice(start, i++).join("\n"))));
    } else if (/^#{1,6} /.test(line)) {
      blocks.push(h("h3", inline(line.replace(/^#+ /, ""))));
    } else if (/^[-*+] /.test(line) || /^\d+\. /.test(line)) {
      const ordered = /^\d/.test(line);
      const prefix = ordered ? /^\d+\. / : /^[-*+] /;
      const items = [h("li", inline(line.replace(prefix, "")))];
      while (i < lines.length && prefix.test(lines[i]!)) {
        items.push(h("li", inline(lines[i++]!.replace(prefix, ""))));
      }
      blocks.push(h(ordered ? "ol" : "ul", items));
    } else {
      blocks.push(h("p", inline(line)));
    }
  }
  return h("div", { class: "markdown" }, blocks);
}
