// The GitHub side of intake: one GraphQL `search` per [[intake]] query, run with the owner's `gh` login.
// Only the fields of IntakeItem are asked for. Never a body, a description or comments.
import type { IntakeItem } from "../daemon/protocol";

/** Most results kept per query (3 pages of 100). */
export const MAX_RESULTS = 300;
const PAGE = 100;

const COMMON = `number title url createdAt updatedAt
        repository { nameWithOwner }
        author { login }
        labels(first: 20) { nodes { name } }
        milestone { title }
        assignees(first: 20) { nodes { login } }`;

/** The search query. `$q` is the GitHub search text, `$after` the page cursor. */
export const SEARCH_QUERY = `query($q: String!, $after: String) {
  viewer { login }
  search(query: $q, type: ISSUE, first: ${PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on Issue {
        ${COMMON}
      }
      ... on PullRequest {
        ${COMMON}
        prState: state isDraft mergeable reviewDecision
        reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } } } }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      }
    }
  }
}`;

/** The raw node shape of one search result (Issue or PullRequest). */
export interface SearchNode {
  __typename?: string;
  number?: number;
  title?: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  /** PR state (OPEN, CLOSED, MERGED), aliased: Issue.state has another enum type. */
  prState?: string;
  repository?: { nameWithOwner?: string } | null;
  author?: { login?: string } | null;
  labels?: { nodes?: ({ name?: string } | null)[] } | null;
  milestone?: { title?: string } | null;
  assignees?: { nodes?: ({ login?: string } | null)[] } | null;
  isDraft?: boolean;
  mergeable?: string;
  reviewDecision?: string | null;
  reviewRequests?: { nodes?: ({ requestedReviewer?: { __typename?: string; login?: string } | null } | null)[] } | null;
  commits?: { nodes?: ({ commit?: { statusCheckRollup?: { state?: string } | null } | null } | null)[] } | null;
}

/** One page of `gh api graphql` output. */
export interface SearchResponse {
  data?: {
    viewer?: { login?: string };
    search?: { pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }; nodes?: (SearchNode | null)[] };
  } | null;
  errors?: { message?: string }[];
}

/** Runs one search page. The daemon's runs `gh api graphql`; tests feed fixture JSON. Throws on failure. */
export interface IntakeSource {
  search(query: string, after?: string): Promise<SearchResponse>;
}

export type Exec = (cmd: string[], cwd: string) => Promise<{ code: number; out: string; err: string }>;

/** The real source: `gh api graphql` in `cwd`, with the daemon's (the owner's) gh login. */
export function ghSource(exec: Exec, cwd: string): IntakeSource {
  return {
    async search(query, after) {
      const cmd = ["gh", "api", "graphql", "-f", `query=${SEARCH_QUERY}`, "-f", `q=${query}`];
      if (after) cmd.push("-f", `after=${after}`);
      const r = await exec(cmd, cwd);
      let parsed: SearchResponse | undefined;
      try {
        parsed = JSON.parse(r.out) as SearchResponse;
      } catch {
        parsed = undefined;
      }
      if (r.code !== 0) {
        const why = parsed?.errors?.map((e) => e.message).filter(Boolean).join("; ") || r.err || r.out;
        throw new Error(`gh api graphql failed: ${oneLine(why)}`);
      }
      if (!parsed) throw new Error("gh api graphql gave no JSON");
      return parsed;
    },
  };
}

/** Text on one line, at most 300 chars. */
export function oneLine(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 300 ? `${t.slice(0, 299)}…` : t || "unknown error";
}

/** All results of one query (pages up to MAX_RESULTS), and the viewer's login. */
export async function searchAll(source: IntakeSource, query: string): Promise<{ viewer: string; nodes: SearchNode[] }> {
  const nodes: SearchNode[] = [];
  let viewer = "";
  let after: string | undefined;
  for (;;) {
    const r = await source.search(query, after);
    const search = r.data?.search;
    if (!search) {
      const why = r.errors?.map((e) => e.message).filter(Boolean).join("; ");
      throw new Error(`search "${query}" failed: ${oneLine(why || "no data")}`);
    }
    viewer ||= r.data?.viewer?.login ?? "";
    for (const n of search.nodes ?? []) if (n && nodes.length < MAX_RESULTS) nodes.push(n);
    const cursor = search.pageInfo?.endCursor;
    if (!search.pageInfo?.hasNextPage || !cursor || nodes.length >= MAX_RESULTS) break;
    after = cursor;
  }
  return { viewer, nodes };
}

const CI: Record<string, IntakeItem["ci"]> = { SUCCESS: "passing", FAILURE: "failing", ERROR: "failing", PENDING: "pending", EXPECTED: "pending" };
const REVIEW: Record<string, IntakeItem["review"]> = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" };
const MERGEABLE: Record<string, IntakeItem["mergeable"]> = { MERGEABLE: "yes", CONFLICTING: "no" };

/** One search node as an IntakeItem (project left ""). Null for anything that is not a usable Issue or PullRequest. */
export function toItem(n: SearchNode, viewer: string): IntakeItem | null {
  const kind = n.__typename === "Issue" ? "issue" : n.__typename === "PullRequest" ? "pr" : null;
  const repo = n.repository?.nameWithOwner;
  if (!kind || !repo || typeof n.number !== "number" || !n.url) return null;
  const me = viewer.toLowerCase();
  const assignees = logins(n.assignees?.nodes?.map((a) => a?.login));
  const author = n.author?.login ?? "";
  const item: IntakeItem = {
    kind,
    repo,
    number: n.number,
    title: (n.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
    url: n.url,
    project: "",
    labels: logins(n.labels?.nodes?.map((l) => l?.name)),
    ...(n.milestone?.title ? { milestone: n.milestone.title } : {}),
    assignees,
    author,
    assignedToMe: !!me && assignees.some((a) => a.toLowerCase() === me),
    created: n.createdAt ?? "",
    updated: n.updatedAt ?? n.createdAt ?? "",
  };
  if (kind === "issue") return item;
  const draft = !!n.isDraft;
  const state = n.commits?.nodes?.at(-1)?.commit?.statusCheckRollup?.state;
  const ci = (state && CI[state]) || "none";
  const review = (n.reviewDecision && REVIEW[n.reviewDecision]) || "none";
  const mergeable = (n.mergeable && MERGEABLE[n.mergeable]) || "unknown";
  const open = !n.prState || n.prState === "OPEN";
  const asked = !!me && (n.reviewRequests?.nodes ?? []).some((r) => r?.requestedReviewer?.login?.toLowerCase() === me);
  let needsMe: IntakeItem["needsMe"];
  if (open && asked) needsMe = "review";
  else if (open && me && author.toLowerCase() === me && !draft && ci === "passing" && review !== "approved") needsMe = "lgtm";
  return { ...item, draft, ci, review, mergeable, ...(needsMe ? { needsMe } : {}) };
}

function logins(xs: (string | undefined)[] | undefined): string[] {
  return (xs ?? []).filter((x): x is string => !!x);
}
