// What the Stitch History view shows: a scope (a file, a folder, or a whole
// working copy) and filters (lines, text, dates, author, message, revision). Pure functions, no vscode.
//
// The view is either *following* (the normal view: the active editor's file, or
// its working copy with `stitch.history.follow: "workingCopy"`, no filters) or
// *held* (anything else), which ignores editor switches until Clear. The exception is
// a line filter: switching to another file ends it (see releasedBy).
import * as path from "path";
import { Commit } from "../backend";
import { VcsKind } from "../resolver";

export type ScopeKind = "file" | "folder" | "workingCopy";

export interface Scope {
  kind: ScopeKind;
  vcs: VcsKind;
  /** The working copy (repository) root the scope is in. */
  root: string;
  /** Absolute local path: the file, the folder, or the root itself for a working copy. */
  path: string;
}

/** 1-based, inclusive line numbers. */
export interface LineRange {
  start: number;
  end: number;
}

/** Inclusive local calendar dates (YYYY-MM-DD). Either end can be open. */
export interface DateRange {
  from?: string;
  to?: string;
}

export interface Filters {
  /**
   * File scope only. `range` is in the file as committed (BASE/HEAD), mapped from
   * the editor selection; it is absent when every selected line is uncommitted.
   */
  lines?: { range?: LineRange; editor: LineRange; uncommitted: boolean };
  /** File scope only, instead of lines. A change in the count of this literal, case-sensitive string. */
  text?: string;
  dates?: DateRange;
  /** `exact`: from "Only this author" (git: the email, svn: the name); otherwise a case-insensitive substring. */
  author?: { text: string; exact?: boolean; label?: string };
  /** Case-insensitive substring of the message. */
  message?: string;
  /** One revision, as parseRevision() gives it: svn a number ("123"), git a hash or its start (lowercase hex). */
  revision?: string;
}

export interface HistorySpec {
  scope: Scope;
  filters: Filters;
  /** History of a changed file starts at this revision and repository-relative path. */
  at?: { rev: string; path: string; remote?: string };
}

export type FollowMode = "file" | "workingCopy";

export const hasFilters = (f: Filters): boolean => !!(f.lines || f.text || f.dates || f.author || f.message || f.revision);

/** A single day or a range like "2026-01-01..2026-01-31", "..2026-01-31" or "2026-01-01..". */
export function parseDateRange(input: string): DateRange | undefined {
  const parts = input.split("..").map((s) => s.trim());
  if (parts.length > 2) return undefined;
  const [from, to = from] = parts;
  if ((!from && !to) || (from && to && from > to)) return undefined;
  for (const day of parts) {
    if (!day) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return undefined;
    // Reject dates that Date rolls into the next month, such as February 30.
    const [year, month, date] = day.split("-").map(Number);
    const d = new Date(day + "T00:00:00");
    if (d.getFullYear() !== year || d.getMonth() + 1 !== month || d.getDate() !== date) return undefined;
  }
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

export function dateRangeText({ from, to }: DateRange): string {
  return from && from === to ? from : `${from ?? ""}..${to ?? ""}`;
}

/** Inclusive Unix seconds. Use the next local midnight even on 23- or 25-hour days. */
export function dateBounds({ from, to }: DateRange): { from?: number; to?: number } {
  const bounds: { from?: number; to?: number } = {};
  if (from) bounds.from = new Date(from + "T00:00:00").getTime() / 1000;
  if (to) bounds.to = new Date(to + "T00:00:00").setHours(24, 0, 0, 0) / 1000 - 1;
  return bounds;
}

/**
 * What the revision filter's box accepts, normalized, or undefined if it isn't a
 * revision: svn "123" or "r123" (→ "123"), git 4 to 40 hex digits (→ lowercase).
 * The result is safe to pass to git as part of an argument (hex only).
 */
export function parseRevision(text: string, vcs: VcsKind): string | undefined {
  const t = text.trim();
  if (vcs === "svn") {
    const m = /^r?(\d+)$/i.exec(t);
    return m && Number(m[1]) > 0 ? String(Number(m[1])) : undefined;
  }
  return /^[0-9a-f]{4,40}$/i.test(t) ? t.toLowerCase() : undefined;
}

/**
 * The view with a revision filter set (or removed, with `revision` undefined). A
 * revision filter always looks at the whole working copy: the scope widens to it,
 * and the file-only filters (lines, text) and a changed file's starting point go.
 */
export function withRevision(spec: HistorySpec, revision: string | undefined): HistorySpec {
  const { revision: _drop, ...rest } = spec.filters;
  if (!revision) return { ...spec, filters: rest };
  const { lines: _lines, text: _text, ...kept } = rest;
  const { vcs, root } = spec.scope;
  return { scope: { kind: "workingCopy", vcs, root, path: root }, filters: { ...kept, revision } };
}

/** "r123", or a hash's first 7 digits. */
export const revisionText = (rev: string, vcs: VcsKind): string => (vcs === "svn" ? `r${rev}` : rev.slice(0, 7));

/** Identifies a spec (source caches, tree ids, comparing with the normal view). */
export function specKey(s: HistorySpec): string {
  const f = s.filters;
  return JSON.stringify([
    s.scope.kind,
    s.scope.vcs,
    s.scope.root,
    s.scope.path,
    s.at && [s.at.rev, s.at.path, s.at.remote],
    f.lines?.range ?? (f.lines ? "none" : null),
    f.text,
    f.dates?.from,
    f.dates?.to,
    f.author ? [f.author.text, !!f.author.exact] : null,
    f.message ?? null,
    f.revision ?? null,
  ]);
}

export const sameSpec = (a: HistorySpec | undefined, b: HistorySpec | undefined): boolean =>
  !!a && !!b && specKey(a) === specKey(b);

/** The normal view for the active file in its working copy. */
export function normalSpec(file: string, vcs: VcsKind, root: string, follow: FollowMode): HistorySpec {
  return follow === "workingCopy"
    ? { scope: { kind: "workingCopy", vcs, root, path: root }, filters: {} }
    : { scope: { kind: "file", vcs, root, path: file }, filters: {} };
}

/** Scope with a path: a folder that is the working-copy root is the working-copy scope. */
export function folderScope(vcs: VcsKind, root: string, dir: string): Scope {
  return samePath(dir, root) ? { kind: "workingCopy", vcs, root, path: root } : { kind: "folder", vcs, root, path: dir };
}

/** Same folder or file. path.relative compares Windows paths case-insensitively ("c:\\x" from VS Code, "C:/x" from git). */
export function samePath(a: string, b: string): boolean {
  return path.relative(a, b) === "";
}

/** Whether `p` is `dir` or inside it. */
export function isInside(p: string, dir: string): boolean {
  const rel = path.relative(dir, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Whether a file is part of what the scope shows. */
export function scopeContains(scope: Scope, file: string): boolean {
  return scope.kind === "file" ? samePath(scope.path, file) : isInside(file, scope.path);
}

/**
 * Whether switching the editor to `file` ends a held view: only a line filter does,
 * and only for another file. Lines are a look at one spot of one file; other filters
 * and scopes stay until Clear. Anything stacked on the lines goes with them.
 */
export function releasedBy(held: HistorySpec, file: string): boolean {
  return !!held.filters.lines && !scopeContains(held.scope, file);
}

/**
 * The scopes the filter menu offers for a file, narrowest first: the file, each
 * folder from its own up to (not including) the working-copy root, then the working copy.
 */
export function scopesFor(file: string, vcs: VcsKind, root: string): Scope[] {
  const out: Scope[] = [{ kind: "file", vcs, root, path: file }];
  let dir = path.dirname(file);
  while (isInside(dir, root) && !samePath(dir, root)) {
    out.push({ kind: "folder", vcs, root, path: dir });
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  out.push({ kind: "workingCopy", vcs, root, path: root });
  return out;
}

/** "a.txt", "src/history" (relative to the working copy), "stitch" (the working copy's folder name). */
export function scopeName(scope: Scope): string {
  if (scope.kind === "workingCopy") return path.basename(scope.root) || scope.root;
  if (scope.kind === "file") return path.basename(scope.path);
  return path.relative(scope.root, scope.path).split(path.sep).join("/");
}

/** Repository-relative path with "/" separators ("" for the root). */
export function relPath(scope: Scope): string {
  return path.relative(scope.root, scope.path).split(path.sep).join("/");
}

export function linesText(r: LineRange): string {
  return r.start === r.end ? `line ${r.start}` : `lines ${r.start}–${r.end}`;
}

function dateSummary({ from, to }: DateRange): string {
  if (!from) return `through ${to}`;
  if (!to) return `from ${from}`;
  return from === to ? `on ${from}` : `from ${from} through ${to}`;
}

/** The filters in words: "r123 · author brian · message “fix” · lines 10–20". */
export function filterSummary(f: Filters, vcs: VcsKind): string {
  const bits: string[] = [];
  if (f.revision) bits.push(revisionText(f.revision, vcs));
  if (f.lines) bits.push(linesText(f.lines.editor));
  if (f.text) bits.push(`added or removed “${f.text}”`);
  if (f.author) bits.push(`author ${f.author.label ?? f.author.text}`);
  if (f.message) bits.push(`message “${f.message}”`);
  if (f.dates) bits.push(dateSummary(f.dates));
  return bits.join(" · ");
}

/**
 * The last row of a filtered history once nothing older matches: "No more commits by brian".
 * With a revision filter: the row when that revision isn't listed ("No revision r12 in this history").
 */
export function endText(f: Filters, vcs: VcsKind): string {
  const what = vcs === "svn" ? "revisions" : "commits";
  if (f.lines && !f.author && !f.message && !f.dates && !f.revision) return `No older ${what} changed these lines`;
  const bits: string[] = [];
  if (f.author) bits.push(`by ${f.author.label ?? f.author.text}`);
  if (f.message) bits.push(`matching “${f.message}”`);
  if (f.lines) bits.push(`changing ${linesText(f.lines.editor)}`);
  if (f.text) bits.push(`adding or removing “${f.text}”`);
  if (f.dates) bits.push(dateSummary(f.dates));
  // Shown only when the revision isn't listed (see Held.oneRevision).
  if (f.revision) return [`No ${vcs === "svn" ? "revision" : "commit"} ${revisionText(f.revision, vcs)} in this history`, ...bits].join(" ");
  return `No more ${what} ${bits.join(" ")}`;
}

const lower = (s: string) => s.toLocaleLowerCase();

/** Whether a commit is the filter's revision: svn the same number, git a hash that starts with it. */
export function isRevision(c: Commit, rev: string): boolean {
  return c.rev === rev || (c.rev.length === 40 && rev.length >= 4 && c.rev.startsWith(rev));
}

/**
 * Whether a commit passes the metadata filters. The backends check lines and text.
 */
export function matchesFilters(c: Commit, f: Filters): boolean {
  if (f.revision && !isRevision(c, f.revision)) return false;
  if (f.dates) {
    const { from, to } = dateBounds(f.dates);
    const time = Math.floor(c.date.getTime() / 1000);
    if (!Number.isFinite(time) || (from !== undefined && time < from) || (to !== undefined && time > to)) return false;
  }
  if (f.author) {
    const a = f.author;
    if (a.exact ? c.author !== a.text && c.email !== a.text : !lower(`${c.author} ${c.email}`).includes(lower(a.text))) {
      return false;
    }
  }
  if (f.message) {
    const msg = c.body ? `${c.subject}\n${c.body}` : c.subject;
    if (!lower(msg).includes(lower(f.message))) return false;
  }
  return true;
}
