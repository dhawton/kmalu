import { COMPILED } from "./self";
import { getVersion } from "./version";

/** Fixed diagnostics safe for a daemon log. Never echo subprocess output or its environment. */
export class UpdateError extends Error {}

export const RELEASE_REPO = "dhawton/kmalu";
export const target = `${process.platform}-${process.arch}`;
const assets: Readonly<Record<string, string>> = {
  "darwin-arm64": "kmalu-darwin-arm64",
  "linux-x64": "kmalu-linux-x64",
};
export const releaseAsset = assets[target];

export const CHECK_HOURS = 6;
export const calver = /^\d{4}\.(0[1-9]|1[0-2])\.(0|[1-9]\d*)$/;

export function compareRelease(current: string, asset: string, data: unknown) {
  const release = data as { tag_name?: unknown; draft?: boolean; prerelease?: boolean; assets?: unknown };
  if (release?.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
    throw new UpdateError("expected a published, stable GitHub release");
  }
  const tag = release.tag_name;
  if (typeof tag !== "string" || !tag.startsWith("v") || !calver.test(tag.slice(1)) || !calver.test(current)) {
    throw new UpdateError("expected a release version in YYYY.MM.MICRO format");
  }
  const latest = tag.slice(1);
  const file = release.assets.find(a => a?.name === asset && a.state === "uploaded");
  const supported = !!file;
  return { latest, supported, available: newerThan(latest, current) && supported, asset, digest: file?.digest as unknown, size: file?.size as unknown };
}

export type Release = ReturnType<typeof compareRelease>;

export function newerThan(latest: string, current: string) {
  // Year and month are fixed-width. MICRO can have any number of digits.
  return latest.slice(0, 7) === current.slice(0, 7)
    ? BigInt(latest.slice(8)) > BigInt(current.slice(8))
    : latest.slice(0, 7) > current.slice(0, 7);
}

/** Only automatic checks opt into gh's on-disk cache, shared across viewer processes. */
export async function fetchRelease(signal?: AbortSignal, timeout = 10_000): Promise<unknown> {
  const args = ["gh", "api", "--hostname", "github.com", `repos/${RELEASE_REPO}/releases/latest`];
  if (signal) args.push("--cache", `${CHECK_HOURS}h`);
  const gh = Bun.spawn(args, {
    cwd: "/",
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
    stdin: "ignore", stdout: "pipe", stderr: "ignore",
    signal, timeout, killSignal: "SIGKILL",
  });
  const [code, body] = await Promise.all([gh.exited, new Response(gh.stdout).text()]);
  if (gh.signalCode) throw new UpdateError("GitHub release check timed out or was interrupted");
  if (code !== 0) throw new UpdateError("gh could not read the latest release. Check your connection and gh auth status");
  try {
    return JSON.parse(body);
  } catch {
    throw new UpdateError("invalid GitHub release response");
  }
}

export type UpdateCheck = (signal: AbortSignal) => Promise<boolean>;

export function viewerCheck(interactive: boolean): UpdateCheck | undefined {
  if (!interactive || !COMPILED || !releaseAsset) return;
  const current = getVersion().version;
  if (!calver.test(current)) return;
  return async signal => compareRelease(current, releaseAsset, await fetchRelease(signal)).available;
}

export function watchUpdates(check: UpdateCheck, show: (available: boolean) => void): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    try {
      const available = await check(signal);
      if (!signal.aborted) show(available);
    } catch {
      // Keep the last known result when offline or gh is unavailable.
    }
    if (!signal.aborted) timer = setTimeout(refresh, CHECK_HOURS * 3_600_000);
  }
  void refresh();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
