import * as path from "path";
import { ChangedFile, Commit, fileDiff } from "../backend";
import { HistorySpec, isInside, normalSpec, sameSpec, Scope } from "./scope";

/** A view chosen by the user. Keep the line selection's optional Open Changes action with it. */
export interface Location<T> {
  spec?: HistorySpec;
  ref?: string;
  uncommitted?: T;
}

/** Record deliberate changes of scope, filters and ref. Refreshes and editor switches don't push entries. */
export class HistoryNavigation<T> {
  private readonly previous: Location<T>[] = [];
  private readonly following: Location<T>[] = [];

  get canBack(): boolean {
    return this.previous.length > 0;
  }

  get canForward(): boolean {
    return this.following.length > 0;
  }

  /** `current` without a spec (a view that didn't load) clears Forward but isn't kept. */
  visit(current: Location<T>, next: Location<T>): void {
    if (current.ref === next.ref && (current.spec === next.spec || sameSpec(current.spec, next.spec))) return;
    this.following.length = 0;
    if (!current.spec) return;
    this.previous.push(current);
    if (this.previous.length > 50) this.previous.shift();
  }

  /** `current` without a spec (a view that didn't load) isn't kept, like in visit(). */
  move(direction: "back" | "forward", current: Location<T>): Location<T> | undefined {
    const back = direction === "back";
    const destination = (back ? this.previous : this.following).pop();
    if (destination && current.spec) (back ? this.following : this.previous).push(current);
    return destination;
  }
}

/** Resolve SVN moves we already know about without scanning the server's whole log. */
export function newerSvnPath(file: string, revision: string, loaded: Commit[]): string {
  for (const c of loaded.filter((c) => Number(c.rev) > Number(revision)).sort((a, b) => Number(a.rev) - Number(b.rev))) {
    const move = c.files?.find((f) => f.status === "R" && f.oldPath === file);
    if (move) file = move.path;
  }
  return file;
}

/** Prefer ordinary unfiltered history, including incoming changes. Only a
 * missing path needs a fixed revision. For deletions use the previous side. */
export function changedFileSpec(
  scope: Scope, commit: Commit, file: ChangedFile, remote?: string,
  current?: { path: string; rev?: string }
): HistorySpec | undefined {
  if (current && !current.rev) {
    const local = path.join(scope.root, current.path);
    if (!isInside(local, scope.root)) return undefined;
    return normalSpec(local, scope.vcs, scope.root, "file");
  }
  const { left, right } = fileDiff(commit, file);
  const side = current?.rev ? { kind: "rev" as const, rev: current.rev, path: current.path } : right.kind === "empty" ? left : right;
  if (side.kind !== "rev") return undefined;
  // Only a concrete revision from the file row can become a new starting point.
  if (scope.vcs === "git" ? !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(side.rev) : !/^[1-9]\d*$/.test(side.rev)) return undefined;
  return {
    scope: { ...scope, kind: "file", path: path.join(scope.root, side.path) },
    at: { rev: side.rev, path: side.path, remote },
    filters: {},
  };
}
