import { describe, expect, test } from "bun:test";
import { hyperlinks } from "./command";
import { agentRepo, findRefs, linkify } from "./links";
import { markdown, table, wrap } from "./markdown";
import { Screen } from "./screen";

const pr = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
const urls = (text: string, repo?: string | null) => findRefs(text, repo).map((r) => r.url);

describe("findRefs", () => {
  test("owner/repo#123 links to the pull request URL", () => {
    expect(linkify("See owner/repo#123, then owner-2/my.repo_x#7.")).toEqual([
      { text: "See " },
      { text: "owner/repo#123", url: pr("owner/repo", 123) },
      { text: ", then " },
      { text: "owner-2/my.repo_x#7", url: pr("owner-2/my.repo_x", 7) },
      { text: "." },
    ]);
    expect(urls("(owner/repo#1)")).toEqual([pr("owner/repo", 1)]);
  });

  test("full GitHub URLs keep their URL and show short only when they are just the PR or issue", () => {
    const issue = "https://github.com/owner/repo/issues/45";
    expect(linkify(`Merged ${pr("owner/repo", 12)}. Also ${issue}`)).toEqual([
      { text: "Merged " },
      { text: "owner/repo#12", url: pr("owner/repo", 12) },
      { text: ". Also " },
      { text: "owner/repo#45", url: issue },
    ]);
    const files = `${pr("owner/repo", 12)}/files#diff-1`;
    expect(linkify(files)).toEqual([{ text: files, url: files }]);
    // Without short labels the text stays as written.
    expect(linkify(`at ${pr("owner/repo", 12)}`, null, false)).toEqual([{ text: "at " }, { text: pr("owner/repo", 12), url: pr("owner/repo", 12) }]);
    expect(urls("https://example.com/owner/repo/pull/1")).toEqual([]);
    expect(urls("https://github.com/owner/repo#1")).toEqual([]);
  });

  test("bare #123 links only when the agent's repo is known", () => {
    expect(urls("Opened PR #12 and #3.", "owner/app")).toEqual([pr("owner/app", 12), pr("owner/app", 3)]);
    expect(urls("Opened PR #12.")).toEqual([]);
    expect(urls("Opened PR #12.", null)).toEqual([]);
    expect(urls("Opened PR #12.", "not a repo")).toEqual([]);
    // Not a reference: a word, an HTML entity, a hex colour start, a number with a leading zero.
    expect(urls("issue#12 &#123; #0 #012 #12a #12/3", "owner/app")).toEqual([]);
  });

  test("code, file paths and Markdown links stay as they are", () => {
    expect(urls("`owner/repo#1` and ```owner/repo#2```")).toEqual([]);
    expect(urls("[the fix](https://example.com/x) [owner/repo#3](https://example.com/y)")).toEqual([]);
    expect(urls("src/owner/repo#1 ./owner/repo#2 ~/owner/repo#3 docs/web.md#12 a.b/c#4")).toEqual([]);
    expect(urls("`#5` and src/lib/x#6", "owner/app")).toEqual([]);
  });

  test("GitHub's name rules and 1-7 digit numbers", () => {
    expect(urls("-owner/repo#1 owner-/repo#1 ow--ner/repo#1")).toEqual([]);
    expect(urls(`${"a".repeat(39)}/r#1`)).toEqual([pr(`${"a".repeat(39)}/r`, 1)]);
    expect(urls(`${"a".repeat(40)}/r#1`)).toEqual([]);
    expect(urls("owner/./#1 owner/..#1")).toEqual([]);
    expect(urls("owner/repo#1234567")).toEqual([pr("owner/repo", 1234567)]);
    expect(urls("owner/repo#12345678")).toEqual([]);
    expect(urls(`${pr("owner/repo", 1)}2345678`)).toEqual([]);
  });
});

describe("agentRepo", () => {
  const projects = [
    { name: "app", repos: ["owner/app"] },
    { name: "many", repos: ["owner/one", "owner/two"] },
    { name: "none", repos: [] },
  ];
  test("the project's only repo, or the umbrella repo that matches the task repo; else null", () => {
    expect(agentRepo({ project: "app" }, projects)).toBe("owner/app");
    expect(agentRepo({ project: "many" }, projects)).toBeNull();
    expect(agentRepo({ project: "many", child: "Two" }, projects)).toBe("owner/two");
    expect(agentRepo({ project: "many", child: "three" }, projects)).toBeNull();
    expect(agentRepo({ project: "none" }, projects)).toBeNull();
    expect(agentRepo({ project: "gone" }, projects)).toBeNull();
    expect(agentRepo({}, projects)).toBeNull();
    expect(agentRepo(undefined, projects)).toBeNull();
  });
});

describe("terminal hyperlinks", () => {
  const link = (url: string, text: string) => `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
  const on = { repo: "owner/app" };

  test("references become OSC 8 links; code and plain output do not", () => {
    const rows = markdown("Fixed in #12, see owner/repo#3 and `#4`", 80, false, false, on).rows;
    expect(rows).toEqual([`Fixed in ${link(pr("owner/app", 12), "#12")}, see ${link(pr("owner/repo", 3), "owner/repo#3")} and #4`]);
    expect(markdown("Fixed in #12", 80, false, false).rows).toEqual(["Fixed in #12"]);
    // A full URL shows short: the link keeps the URL.
    expect(markdown(`See ${pr("owner/repo", 9)}`, 80, false, false, { repo: null }).rows).toEqual([`See ${link(pr("owner/repo", 9), "owner/repo#9")}`]);
  });

  test("with color the link is underlined inside the link escapes", () => {
    expect(markdown("**owner/repo#3**", 80, true, false, on).rows).toEqual([link(pr("owner/repo", 3), "\x1b[1;4mowner/repo#3\x1b[0m")]);
  });

  test("links take no columns: wrapping and table widths stay the same", () => {
    const text = "one two owner/repository#123 three four five";
    const linked = markdown(text, 20, false, false, on).rows;
    expect(linked.map(Bun.stripANSI)).toEqual(markdown(text, 20, false, false).rows);
    for (const row of linked) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(20);
    // A reference wider than the pane breaks over rows; each row piece keeps the link.
    const long = markdown("owner/a-very-long-repository-name#1234567", 12, false, false, on).rows;
    expect(long.length).toBeGreaterThan(1);
    for (const row of long) {
      expect(Bun.stringWidth(row)).toBeLessThanOrEqual(12);
      expect(row.startsWith("\x1b]8;;https://github.com/owner/a-very-long-repository-name/pull/1234567")).toBe(true);
    }
    const lines = ["| PR | state |", "|---|---|", `| ${pr("owner/repo", 5)} | open |`];
    const box = table(lines, 40, false, on);
    const widths = new Set(box.map((r) => Bun.stringWidth(r)));
    expect(widths.size).toBe(1);
    expect(box.join("\n")).toContain(link(pr("owner/repo", 5), "owner/repo#5"));
    expect(wrap("kmalu: merged owner/repo#5", 80, on)).toEqual([`kmalu: merged ${link(pr("owner/repo", 5), "owner/repo#5")}`]);
  });

  test("the screen links notices and text only when its output allows links", () => {
    const frame = (links: boolean) => {
      const screen = new Screen({ columns: 60, rows: 10, color: false, links, write() {} });
      screen.print([{ text: "Opened #12", style: "text" }, { text: "kmalu: merged owner/repo#5", style: "notice" }]);
      screen.update({ header: { agent: "w1", role: "worker", model: null, state: "idle" }, question: null, input: "", partial: "", repo: "owner/app" });
      const rows = screen.frame();
      screen.close();
      return rows.join("\n");
    };
    expect(frame(true)).toContain(link(pr("owner/app", 12), "#12"));
    expect(frame(true)).toContain(link(pr("owner/repo", 5), "owner/repo#5"));
    expect(frame(false)).not.toContain("\x1b]8");
  });

  test("hyperlinks: a TTY, no NO_COLOR, not TERM=dumb", () => {
    expect(hyperlinks(true, {})).toBe(true);
    expect(hyperlinks(false, {})).toBe(false);
    expect(hyperlinks(true, { NO_COLOR: "1" })).toBe(false);
    expect(hyperlinks(true, { TERM: "dumb" })).toBe(false);
  });
});
