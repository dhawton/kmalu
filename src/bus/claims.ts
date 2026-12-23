// Claims board: who works on which paths or areas. A claim never blocks; it warns with the owner's name.

export interface ClaimConflict {
  /** The path the caller asked for. */
  path: string;
  /** The path the owner holds (equal to, above or below `path`). */
  heldPath: string;
  owner: string;
}

/** Strip "./", repeated and trailing "/". Areas (e.g. "service:api") stay as they are. */
export function normalizePath(p: string): string {
  return p.trim().replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
}

/** Two paths overlap when they are equal or one is a folder above the other. */
export function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

export class ClaimsBoard {
  private byOwner = new Map<string, Set<string>>();

  /** Records the claim (also on conflict) and returns the conflicts with other owners. */
  claim(owner: string, paths: string[]): ClaimConflict[] {
    const mine = this.byOwner.get(owner) ?? new Set<string>();
    this.byOwner.set(owner, mine);
    const conflicts: ClaimConflict[] = [];
    for (const raw of paths) {
      const path = normalizePath(raw);
      if (!path) continue;
      conflicts.push(...this.conflicts(owner, path));
      mine.add(path);
    }
    return conflicts;
  }

  /** Conflicts of `path` with claims of other owners. Use it before an edit. */
  conflicts(caller: string, path: string): ClaimConflict[] {
    const p = normalizePath(path);
    const out: ClaimConflict[] = [];
    for (const [owner, held] of this.byOwner) {
      if (owner === caller) continue;
      for (const heldPath of held) if (overlaps(p, heldPath)) out.push({ path: p, heldPath, owner });
    }
    return out;
  }

  /** Release the given paths, or everything the owner holds when `paths` is empty. Returns what was released. */
  release(owner: string, paths: string[] = []): string[] {
    const mine = this.byOwner.get(owner);
    if (!mine) return [];
    const targets = paths.length ? paths.map(normalizePath) : [...mine];
    const done = targets.filter((p) => mine.delete(p));
    if (!mine.size) this.byOwner.delete(owner);
    return done;
  }

  of(owner: string): string[] {
    return [...(this.byOwner.get(owner) ?? [])].sort();
  }
}

export function describeConflicts(conflicts: ClaimConflict[]): string[] {
  return conflicts.map(
    (c) => `warning: ${c.path} overlaps ${c.heldPath}, claimed by ${c.owner}. Talk to ${c.owner} before you edit it.`,
  );
}
