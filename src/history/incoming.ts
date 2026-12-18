// "Compare with incoming changes": what all the incoming commits change together, as
// one diff per file between the working copy's revision (svn BASE; git: where the branch
// and its upstream part) and the newest one (svn HEAD; git: the upstream).
import { ChangedFile, Side } from "../backend";

/** One file's two sides: as of `base`, and as of `tip`. */
export interface IncomingChange {
  left: Side;
  right: Side;
}

/** What clicking the separator opens. */
export interface IncomingCompare {
  /** Names for the two sides in titles ("r120", "a1b2c3d"; "r135", "origin/main"). */
  baseName: string;
  tipName: string;
  changes: IncomingChange[];
  /** Set when some changed files may be missing from `changes`, saying why. */
  partial?: string;
}

/**
 * Folds the changed files of consecutive commits, oldest first, into one change per
 * file from `base` to `tip`. Renames are followed (a file renamed twice is one
 * change, from its first name to its last); a file added and deleted again within the
 * range drops out. A copy ("C") is a new file, unless `copyIsRename` (a single file's
 * history, where the copy is how the file came to be at its path).
 */
export function combineChanges(commits: ChangedFile[][], base: string, tip: string, copyIsRename = false): IncomingChange[] {
  /** Current path → its path at `base` (null: it didn't exist there). */
  const live = new Map<string, string | null>();
  /** Paths at `base` whose file is gone by now. */
  const gone = new Set<string>();
  /** Where a path's file came from, as of now; a path never touched is itself at `base`. */
  const origin = (p: string): string | null => (live.has(p) ? live.get(p)! : gone.has(p) ? null : p);
  for (const files of commits) {
    // Within one commit, every rename reads the state before the commit.
    const moves = files.filter((f) => f.oldPath !== undefined && (f.status[0] === "R" || (copyIsRename && f.status[0] === "C")));
    const from = new Map(moves.map((f) => [f.path, origin(f.oldPath!)]));
    for (const f of moves) {
      if (!files.some((g) => g.path === f.oldPath)) drop(f.oldPath!);
    }
    for (const f of files) {
      if (from.has(f.path)) {
        live.set(f.path, from.get(f.path)!);
        continue;
      }
      const s = f.status[0];
      if (s === "D") {
        drop(f.path);
      } else if (s === "A" || s === "C") {
        // A new file where `base` had one that has gone since: compare with that one.
        if (!live.has(f.path)) live.set(f.path, gone.has(f.path) ? f.path : null);
        gone.delete(f.path);
      } else if (!live.has(f.path)) {
        live.set(f.path, origin(f.path));
      }
    }
  }
  function drop(p: string): void {
    const o = origin(p);
    live.delete(p);
    if (o !== null) gone.add(o);
  }

  const out: IncomingChange[] = [];
  const reused = new Set([...live.values()].filter((o): o is string => o !== null));
  for (const [p, o] of live) {
    out.push({
      left: o === null ? { kind: "empty", path: p } : { kind: "rev", rev: base, path: o },
      right: { kind: "rev", rev: tip, path: p },
    });
  }
  for (const o of gone) {
    if (reused.has(o)) continue;
    out.push({ left: { kind: "rev", rev: base, path: o }, right: { kind: "empty", path: o } });
  }
  return out.sort((a, b) => a.right.path.localeCompare(b.right.path));
}
