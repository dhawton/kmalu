// Find GitHub pull request and issue references in agent text, for the terminal view and the web page.
// Pure string code: no Bun, no DOM, so both builds can use it.
import type { AgentStatus, ProjectRepos } from "../daemon/protocol";

/** One reference in a text: `text.slice(start, end)` links to `url`; `label` is the short form to show. */
export interface Ref {
  start: number;
  end: number;
  url: string;
  label: string;
}

/** A piece of text, with a URL when it is a reference. */
export interface Piece {
  text: string;
  url?: string;
}

// GitHub's rules: an owner is 1-39 letters, digits or single inner hyphens; a repo is 1-100 of [A-Za-z0-9._-].
const OWNER = String.raw`[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}`;
const REPO = String.raw`[A-Za-z0-9._-]{1,100}`;
// PR and issue numbers start at 1. Seven digits at most.
const NUMBER = String.raw`[1-9][0-9]{0,6}`;

const URL_REF = String.raw`https://(?:www\.)?github\.com/(${OWNER})/(${REPO})/(?:pull|issues)/(${NUMBER})(?![0-9])(?:[/?#][^\s<>"'\x60()\[\]]*)?`;
// Not inside a path or a word: "src/owner/repo#1" and "x.owner/repo#1" are not references.
const SHORT_REF = String.raw`(?<![\w./#@:~-])(${OWNER})/(${REPO})#(${NUMBER})(?![\w/-])`;
const BARE_REF = String.raw`(?<![\w./#&@:~-])#(${NUMBER})(?![\w/-])`;
// Code spans and Markdown links are left alone: they are matched first and skipped.
const SKIP = String.raw`\x60[^\x60\n]*\x60|\[[^\[\]\n]*\]\([^()\s]*\)`;

const PATTERN = new RegExp(`(${SKIP})|${URL_REF}|${SHORT_REF}|${BARE_REF}`, "g");

// A repo name that ends like a document is a file with an anchor ("docs/web.md#12"), not a repo.
const FILE_LIKE = /\.(?:md|markdown|html?|txt|rst|adoc)$/i;

/** True for a repo name GitHub allows: "." and ".." are not repos. */
function repoName(name: string): boolean {
  return name !== "." && name !== ".." && !FILE_LIKE.test(name);
}

/**
 * The references in `text`. `repo` ("owner/name") is the agent's repo when kmalu knows it: only then does a bare
 * "#123" link. Full GitHub URLs keep their URL; the label is "owner/repo#123" when the URL is only the PR or issue.
 */
export function findRefs(text: string, repo?: string | null): Ref[] {
  const refs: Ref[] = [];
  const home = repo && /^[^/\s]+\/[^/\s]+$/.test(repo) ? repo : null;
  for (const m of text.matchAll(PATTERN)) {
    const [whole, skip, uOwner, uRepo, uNumber, sOwner, sRepo, sNumber, bNumber] = m;
    if (skip) continue;
    const start = m.index;
    if (uOwner) {
      // A sentence may end right after a URL. Keep its punctuation out of the link.
      const url = whole.replace(/[.,;:!?]+$/, "");
      const short = new RegExp(String.raw`^https://(?:www\.)?github\.com/[^/]+/[^/]+/(?:pull|issues)/[0-9]+/?$`).test(url);
      refs.push({ start, end: start + url.length, url, label: short ? `${uOwner}/${uRepo}#${uNumber}` : url });
    } else if (sOwner) {
      if (!repoName(sRepo!)) continue;
      refs.push({ start, end: start + whole.length, url: `https://github.com/${sOwner}/${sRepo}/pull/${sNumber}`, label: whole });
    } else if (bNumber && home) {
      refs.push({ start, end: start + whole.length, url: `https://github.com/${home}/pull/${bNumber}`, label: whole });
    }
  }
  return refs;
}

/**
 * Split `text` into plain pieces and reference pieces. With `short`, a full GitHub URL shows as "owner/repo#123";
 * without it the text stays as written (for output that cannot hide the URL).
 */
export function linkify(text: string, repo?: string | null, short = true): Piece[] {
  const pieces: Piece[] = [];
  let at = 0;
  for (const r of findRefs(text, repo)) {
    if (r.start > at) pieces.push({ text: text.slice(at, r.start) });
    pieces.push({ text: short ? r.label : text.slice(r.start, r.end), url: r.url });
    at = r.end;
  }
  if (at < text.length || !pieces.length) pieces.push({ text: text.slice(at) });
  return pieces;
}

/**
 * The GitHub repo ("owner/name") of an agent's work, from its project's origin remotes. Null when kmalu does not
 * know it for sure: no project, no remote, or an umbrella whose task repo does not match exactly one remote.
 */
export function agentRepo(agent: Pick<AgentStatus, "project" | "child" | "projectMoved"> | undefined, projects: ProjectRepos[]): string | null {
  if (!agent?.project || agent.projectMoved) return null;
  const repos = projects.find((p) => p.name === agent.project)?.repos ?? [];
  if (agent.child) {
    const child = agent.child.toLowerCase();
    const hits = repos.filter((r) => r.split("/")[1]?.toLowerCase() === child);
    return hits.length === 1 ? hits[0]! : null;
  }
  return repos.length === 1 ? repos[0]! : null;
}
