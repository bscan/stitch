// SVN file history over HTTP, shaped like the git trunk view:
//   - top level: `svn log -v` of the file from its BASE revision, following copies;
//   - a revision that changed the file and set properties on it or a parent folder
//     may be a merge; it gets `svn log -g` for that one revision, lazily (count()
//     and expand()), and is expandable when that lists merged revisions.
// The file's path is tracked through copies and renames using the changed paths,
// so every row knows the path and revision of the file before it changed.
import * as path from "path";
import { ChangedFile, Commit, PropChange } from "../backend";
import { decodeText, LineSpan, mapRange } from "../history/patch";
import { dateBounds, Filters, hasFilters, matchesFilters } from "../history/scope";
import { combineChanges, IncomingCompare } from "../history/incoming";
import { HistorySource, Incoming, Level, Next, SourcePage, TopPage } from "../history/source";
import { log } from "../log";
import { ChangedPath, DavClient, DavError, FileRev, LogItem, RepoInfo } from "./dav";
import { Props } from "./props";
import { applySvndiff } from "./svndiff";

interface At {
  /** Absolute repository path ("/trunk/a.txt"). */
  path: string;
  rev: number;
}

interface Located {
  action: ChangedPath["action"];
  /** Where the file came from, when this revision copied it. */
  src?: At;
  renamed: boolean;
}

/** How old a youngest-revision answer may be for the incoming list (ms). */
export const RECENT_YOUNGEST_MS = 60_000;
/** Compare with incoming changes: the most revisions after BASE whose changed files are combined. */
const COMPARE_REVS = 5000;

const isUnder = (p: string, dir: string) => dir === "/" || p.startsWith(dir + "/");

/** How `item` changed the file at `p`, and where it came from. */
export function locate(item: LogItem, p: string): Located {
  const exact = item.paths.find((c) => c.path === p);
  if (exact && (exact.action === "A" || exact.action === "R") && exact.copyFromPath && exact.copyFromRev !== undefined) {
    const from = exact.copyFromPath;
    return {
      action: exact.action,
      src: { path: from, rev: exact.copyFromRev },
      renamed: from !== p && item.paths.some((c) => c.action === "D" && c.path === from),
    };
  }
  const parent = parentAdd(item.paths, p);
  const viaParent = (action: ChangedPath["action"]): Located =>
    parent?.copyFromPath && parent.copyFromRev !== undefined
      ? {
          action,
          src: { path: parent.copyFromPath + p.slice(parent.path.length), rev: parent.copyFromRev },
          renamed: item.paths.some((c) => c.action === "D" && c.path === parent.copyFromPath),
        }
      : { action, renamed: false };
  // Edited in the revision that copied a parent folder (folder move, branch creation):
  // svn lists it as M at its new path, but before it was at the copy source.
  // An exact A/R without copyfrom is a new file and D a deletion: no source.
  if (exact) return exact.action === "M" ? viaParent("M") : { action: exact.action, renamed: false };
  // Copied or added along with a parent folder (e.g. branch creation).
  if (parent) return viaParent("A");
  return { action: "M", renamed: false };
}

/** The nearest parent folder of `p` that `paths` added or replaced (with or without history). */
function parentAdd(paths: ChangedPath[], p: string): ChangedPath | undefined {
  return paths
    .filter((c) => (c.action === "A" || c.action === "R") && isUnder(p, c.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

/** A revision that set properties on the file or a parent folder may have been a merge (svn:mergeinfo). */
export function mayBeMerge(item: LogItem, p: string): boolean {
  return item.paths.some((c) => c.propMods === true && (c.path === p || isUnder(p, c.path)));
}

const strip = (p: string) => p.replace(/^\/+/, "");

/**
 * Where a repository path shows up on disk, for diff tab paths. The working copy
 * root is checked out from some repository folder (e.g. "trunk/scripts/debug"),
 * found by taking the local file's path under the root off its repository path.
 * Paths inside that folder map into the working copy; others (a branch, or a
 * path outside the checkout) are shown as the repository path ("/branches/x/a.txt").
 */
export function svnDisplayPath(root: string, localFile: string, reposPath: string, sidePath: string): string {
  const rel = path.relative(root, localFile).split(path.sep).join("/");
  const file = strip(reposPath);
  const side = strip(sidePath);
  let base: string | undefined;
  if (rel === "") base = file; // the history of the working copy's root folder
  else if (file === rel) base = "";
  else if (file.endsWith("/" + rel)) base = file.slice(0, -rel.length - 1);
  if (base === undefined) return "/" + side;
  if (base === "") return path.join(root, side);
  if (side.startsWith(base + "/")) return path.join(root, side.slice(base.length + 1));
  return "/" + side;
}

/**
 * Whether the copy of `from` to `to` in `item` is how a merge brought a file in: a
 * parent folder of `to` had its properties changed (svn:mergeinfo, the merge target)
 * and `from` lies outside that folder (the merge source). svn merge records a file
 * the branch added as a copy from the branch at the revision that added it, with any
 * later branch edits merged on top (`svn merge -c4`, then `-c6`: "A /trunk/new.txt
 * (from /branches/b/new.txt:4)"), so a diff against the copy source would show only
 * those edits.
 */
function mergedIn(item: LogItem, to: string, from: string): boolean {
  return item.paths.some(
    (d) => d.propMods === true && d.path !== "/" && isUnder(to, d.path) && from !== d.path && !isUnder(from, d.path)
  );
}

/**
 * How a revision changed a file's properties (see PropChange). svn's flags compare
 * with the node's predecessor (a copy: its source), which is the diff's left side;
 * a new file (`status` A) has no left side, so its whole text shows as changed.
 */
function propChange(c: ChangedPath | undefined, status: string): PropChange | undefined {
  if (c?.propMods !== true) return undefined;
  return c.textMods === false && status !== "A" && status !== "D" ? "only" : "also";
}

/** Folders whose properties a revision changed (svn:mergeinfo, svn:ignore, …), repository-relative and sorted. */
export function propDirs(item: LogItem): string[] {
  return item.paths
    .filter((c) => c.kind === "dir" && c.propMods === true && c.action !== "D")
    .map((c) => strip(c.path))
    .sort((a, b) => a.localeCompare(b));
}

/** At most this many of a revision's changed files are kept per row (a big merge or import lists thousands). */
export const MAX_FILES = 100;

/**
 * The files a revision changed (folders left out), sorted by path, and how many
 * there are. A copy whose source the same revision deleted is a move: listed once,
 * as R, without the deletion. Beyond `max`, only the first files are kept, and
 * `keep` (the history's own file, a repository path) always is.
 */
export function changedFiles(item: LogItem, keep?: string, max = Infinity, folder = false): { files: ChangedFile[]; total: number } {
  const deleted = new Set(item.paths.filter((d) => d.action === "D").map((d) => d.path));
  const moved = new Set(item.paths.filter((c) => c.copyFromPath && deleted.has(c.copyFromPath)).map((c) => c.copyFromPath!));
  const adds = item.paths.filter((c) => c.action === "A" || c.action === "R");
  const files: ChangedFile[] = [];
  for (const c of item.paths) {
    if (c.kind === "dir") continue;
    if (c.action === "D" && moved.has(c.path)) continue;
    const copied = (c.action === "A" || c.action === "R") && c.copyFromPath && c.copyFromRev !== undefined;
    if (copied && !moved.has(c.copyFromPath!) && mergedIn(item, c.path, c.copyFromPath!)) {
      // Brought in by a merge: what changed on the target is a new file (or, replacing
      // one, a new text of it), not the difference from the branch's copy (see mergedIn).
      // svn's flags compare with the branch's copy, not the target's old file: "also", never "only".
      const props = propChange(c, "A");
      files.push({
        path: strip(c.path),
        status: c.action === "R" ? "M" : "A",
        fromRev: String(item.rev - 1),
        ...(props ? { props } : {}),
      });
      continue;
    }
    if (copied) {
      const status = moved.has(c.copyFromPath!) ? "R" : "C";
      const props = propChange(c, status);
      files.push({
        path: strip(c.path),
        status,
        oldPath: strip(c.copyFromPath!),
        fromRev: String(c.copyFromRev),
        ...(props ? { props } : {}),
      });
      continue;
    }
    // Edited where a parent folder was copied to in this revision: diff against the
    // copy source, and call it moved/copied like toCommit() does.
    const parent = c.action === "M" ? parentAdd(adds, c.path) : undefined;
    if (
      parent?.copyFromPath &&
      parent.copyFromRev !== undefined &&
      !moved.has(parent.copyFromPath) &&
      mergedIn(item, parent.path, parent.copyFromPath)
    ) {
      // In a folder a merge brought in: new on the target, like a merged file above.
      const props = propChange(c, "A");
      files.push({ path: strip(c.path), status: "A", fromRev: String(item.rev - 1), ...(props ? { props } : {}) });
    } else if (parent?.copyFromPath && parent.copyFromRev !== undefined) {
      const status = moved.has(parent.copyFromPath) ? "R" : "C";
      const props = propChange(c, status);
      files.push({
        path: strip(c.path),
        status,
        oldPath: strip(parent.copyFromPath + c.path.slice(parent.path.length)),
        fromRev: String(parent.copyFromRev),
        ...(props ? { props } : {}),
      });
    } else {
      // "R" in svn's log is "replaced": without history that's a new file.
      const status = c.action === "M" ? "M" : c.action === "D" ? "D" : "A";
      const props = propChange(c, status);
      files.push({ path: strip(c.path), status, fromRev: String(item.rev - 1), ...(props ? { props } : {}) });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const total = files.length;
  if (total <= max) return { files, total };
  const own = keep === undefined ? undefined : strip(keep);
  if (folder && own !== undefined) {
    // A folder's history: the files under the folder are kept first, then others up to `max`.
    const under = (f: ChangedFile) => own === "" || f.path.startsWith(own + "/");
    const inside = files.filter(under);
    const kept = [...inside.slice(0, max), ...files.filter((f) => !under(f)).slice(0, Math.max(0, max - inside.length))];
    return { files: kept.sort((a, b) => a.path.localeCompare(b.path)), total };
  }
  const kept = files.slice(0, max);
  const mine = files.find((f) => f.path === own);
  if (mine && !kept.includes(mine)) {
    kept[kept.length - 1] = mine; // still sorted: it comes after every other kept file
  }
  return { files: kept, total };
}

/** Revisions that didn't change the file's text (properties, a move): no need to GET them in a line search. */
const sameText = new WeakSet<Commit>();

/** `folder`: `p` is a folder (a folder's history), whose own files are kept when a big revision is trimmed. */
export function toCommit(item: LogItem, p: string, folder = false): { commit: Commit; before?: At } {
  const loc = locate(item, p);
  const added = (loc.action === "A" || loc.action === "R") && !loc.src;
  const before: At | undefined = loc.src ?? (added ? undefined : { path: p, rev: item.rev - 1 });
  const message = (item.message ?? "").replace(/\r\n?/g, "\n");
  const nl = message.indexOf("\n");
  let status: string;
  if (loc.action === "D") status = "D";
  else if (added) status = "A";
  else if (loc.src && loc.src.path !== p) status = loc.renamed ? "R" : "C";
  else status = "M";
  const { files, total } = changedFiles(item, p, MAX_FILES, folder);
  const props = folder ? undefined : propChange(item.paths.find((c) => c.path === p), status);
  const dirs = propDirs(item);
  const commit: Commit = {
    rev: String(item.rev),
    shortRev: `r${item.rev}`,
    parents: before && before.rev > 0 ? [String(before.rev)] : [],
    author: item.author ?? "(no author)",
    email: "",
    date: item.date ?? new Date(0),
    subject: (nl < 0 ? message : message.slice(0, nl)).trim() || "(no message)",
    body: nl < 0 ? "" : message.slice(nl + 1).trim(),
    refs: [],
    isMerge: item.hasChildren || mayBeMerge(item, p),
    isPullMerge: false,
    path: strip(p),
    oldPath: before && before.rev > 0 ? strip(before.path) : undefined,
    status,
    ...(props ? { props } : {}),
    ...(dirs.length ? { propDirs: dirs } : {}),
    files,
    ...(total > files.length ? { filesTotal: total } : {}),
  };
  if (item.paths.find((c) => c.path === p)?.textMods === false) sameText.add(commit);
  return { commit, before: before && before.rev > 0 ? before : undefined };
}

/** What an SVN history shows besides one file's full log. */
export interface SvnQuery {
  /** A folder's history (also a working copy's: its root folder): rows list every file they changed. */
  folder?: boolean;
  /** History opened from a changed file at a fixed revision, independent of the current working copy. */
  historical?: boolean;
  /** Metadata is matched page by page; line and text searches also compare file contents. */
  filters?: Filters;
}

/** Revisions per log request when searching by author, message or date. */
const SCAN_PAGE = 100;
/** How many revisions one search step (until "Search further") may look at: author, message or date… */
export const SCAN_CAP = 1000;
/** …and lines or text, where each revision costs a text (a delta, or a GET on servers without file-revs). A line search ends by itself once it has traced the lines to the revision that added them; this only bounds a step. */
export const LINES_CAP = 1000;
/** Revisions a line or text search looks at per step (the view shows progress in between). */
const LINES_STEP = 5;

/** Paging state: the next log page, or a line or text search in progress (kept in the source, by id). */
interface SvnNext {
  at?: At;
  walk?: number;
}

/** As the walk moves back, carry the previous revision's text (lines) or only its match count (text). */
type Walk = {
  queue: Commit[];
  at?: At;
  /** The texts of the queue's revisions and their predecessors, from one file-revs-report per log page. */
  texts?: PageTexts;
} & ({ kind: "lines"; range: LineSpan; text?: string } | { kind: "text"; needle: string; count?: number | null });

/**
 * Whether a revision is older than the date filter's first day. svn revision dates rise
 * with the revision number, so once a search reaches one, nothing older can match.
 */
function beforeDates(c: Commit, f: Filters): boolean {
  const from = f.dates?.from ? dateBounds(f.dates).from : undefined;
  return from !== undefined && c.date.getTime() / 1000 < from;
}

/** Like git log -S: non-overlapping, case-sensitive literal matches. Binary content has no count. */
function occurrences(text: string | undefined, needle: string): number | null {
  if (text === undefined) return null;
  let count = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) count++;
  return count;
}

/**
 * A log page's texts, from a newest-first file-revs-report: the newest as a delta
 * against empty, each older one as a delta against the one before it. They cover
 * every revision from the oldest delivered up to `high`: the file's text at r is
 * that of the newest delivered revision at or before r.
 *
 * Memory: only the current text is held, plus the deltas not applied yet. The walk
 * only goes back in time, so the texts are rebuilt as it asks, and each delta is
 * dropped once applied. Asking for a newer text than the last one asked misses
 * (the caller GETs it): that happens when a saved walk state is served again.
 */
export class PageTexts {
  private i = -1;
  private cur = Buffer.alloc(0);
  /** A delta failed to apply: the cursor can't be trusted, so every later call misses. */
  private broken = false;

  /** `revs`: newest first, strictly (anything else is a protocol error: lookups rely on it). */
  constructor(
    private readonly revs: FileRev[],
    readonly high: number
  ) {
    if (revs.some((r, k) => k > 0 && r.rev >= revs[k - 1].rev)) {
      throw new DavError("The server's file-revs-report isn't in newest-first order", "protocol");
    }
  }

  /**
   * The file's text at `rev` (at `path` then; undefined: binary), or undefined when the page
   * can't say (fetch it). Throws when a delta can't be applied; the instance then only misses
   * (walk states share it, so a state saved earlier must not get a half-advanced cursor).
   */
  textAt(rev: number, path: string): { text: string | undefined } | undefined {
    if (this.broken || rev > this.high) return undefined;
    // The newest delivered revision at or before `rev`; one the walk has already passed can't be rebuilt.
    const j = this.revs.findIndex((r) => r.rev <= rev);
    if (j < 0 || j < this.i) return undefined;
    // The same line of history as the log follows; a different path means it isn't (fetch to be sure).
    if (strip(this.revs[j].path) !== strip(path)) return undefined;
    while (this.i < j) {
      const r = this.revs[this.i + 1];
      try {
        if (r.delta) this.cur = applySvndiff(this.cur, r.delta);
      } catch (e) {
        this.broken = true;
        throw e;
      }
      this.i++;
      r.delta = undefined;
    }
    return { text: decodeText(this.cur) };
  }
}

/** Per client: repository roots whose server failed a file-revs-report; content searches there GET each revision instead. */
const noFileRevs = new WeakMap<DavClient, Set<string>>();
const failedRoots = (client: DavClient) => {
  let set = noFileRevs.get(client);
  if (!set) noFileRevs.set(client, (set = new Set()));
  return set;
};

/**
 * The file's path in a merged revision. The merged revisions are on the merge
 * source (a branch), so the file has another path there: prefer a changed file
 * with the same name and the longest common path suffix, then a folder copy
 * that contains the file (branch creation).
 */
export function pathInMerged(item: LogItem, target: string): string | undefined {
  const segs = target.split("/");
  const suffix = (p: string) => {
    const s = p.split("/");
    let n = 0;
    while (n < s.length && n < segs.length && s[s.length - 1 - n] === segs[segs.length - 1 - n]) n++;
    return n;
  };
  const files = item.paths
    .filter((c) => c.kind !== "dir" && path.posix.basename(c.path) === path.posix.basename(target))
    .sort((a, b) => suffix(b.path) - suffix(a.path));
  if (files[0]) return files[0].path;
  for (const c of item.paths) {
    if (c.copyFromPath && isUnder(target, c.copyFromPath)) return c.path + target.slice(c.copyFromPath.length);
  }
  return undefined;
}

export class SvnSource implements HistorySource {
  readonly vcs = "svn";
  /** Merged revisions per merge row, fetched once (log -g of one revision). */
  private readonly merged = new Map<string, Promise<{ items: LogItem[]; path: string }>>();

  constructor(
    private readonly client: DavClient,
    readonly info: RepoInfo,
    /** Working-copy root (for stitch: URIs). */
    readonly root: string,
    /** Repository path of the file at `peg`, without a leading slash. */
    readonly reposPath: string,
    readonly peg: number,
    /**
     * Minimum time between server fetches of this file's history (ms). Within it,
     * top() returns the last result (or failure) again; Refresh makes a new source.
     */
    private readonly minIntervalMs: () => number = () => 0,
    readonly query: SvnQuery = {}
  ) {}

  /** Line and text searches in progress, by the id in SvnNext.walk. */
  private readonly walks = new Map<number, Walk>();
  private walkIds = 0;

  get scoped(): boolean {
    return !!this.query.folder;
  }

  private get filters(): Filters {
    return this.query.filters ?? {};
  }

  get searchCap(): number | undefined {
    const f = this.filters;
    if (f.lines) return LINES_CAP;
    if (f.revision) return undefined;
    return f.text ? LINES_CAP : f.author || f.message || f.dates ? SCAN_CAP : undefined;
  }

  /** The last top(): when, for which limit, and its result or failure. */
  private last?: { at: number; limit: number; page?: TopPage; error?: unknown };
  /** When needsReload() last asked the server. */
  private checkedAt = 0;

  get key(): string {
    const f = this.filters;
    const filtered = hasFilters(f)
      ? `:${JSON.stringify([f.lines?.range, f.author?.text, f.author?.exact, f.message, f.revision, f.dates, f.text])}`
      : "";
    return `svn:${this.peg}:${this.query.historical ? "historical:" : ""}${this.query.folder ? "dir:" : ""}${this.reposPath}${filtered}`;
  }

  private async page(at: At, limit: number, signal?: AbortSignal, end = 0): Promise<SourcePage> {
    const items = await this.client.log(this.info, at.path, at.rev, { start: at.rev, end, limit }, signal);
    const commits: Commit[] = [];
    let cur: string | undefined = at.path;
    let next: At | undefined;
    for (const item of items) {
      if (cur === undefined) break;
      const { commit, before } = toCommit(item, cur, this.query.folder);
      commits.push(commit);
      next = before;
      cur = before?.path;
    }
    return { commits, next: items.length >= limit && next ? next : undefined };
  }

  /** Youngest revision seen on the server by the last top(). */
  private youngestSeen?: number;

  /**
   * Revisions after BASE that changed the file, newest first: the server's history
   * of the same path, from its youngest revision down to BASE + 1.
   */
  private async incoming(limit: number, signal?: AbortSignal): Promise<Incoming | undefined> {
    // Right after the OPTIONS that opened the repository (or a reload check), its answer is current enough.
    const youngest = await this.client.youngest(this.info, signal, RECENT_YOUNGEST_MS);
    this.youngestSeen = youngest;
    if (youngest <= this.peg) return undefined;
    const what = this.query.folder ? "folder" : "file";
    const base = {
      label: `your working copy: r${this.peg}`,
      tooltip:
        `Your working copy has this ${what} at r${this.peg} (BASE). The revisions above are on the server but not in your working copy yet; svn update brings them in.` +
        (this.query.folder
          ? ` r${this.peg} is the folder's own revision: a working copy can be mixed-revision, so files in it may be at other revisions.`
          : ""),
      rowTooltip: "On the server, not in your working copy yet.",
    };
    try {
      const f = this.filters;
      if (f.revision) {
        const n = Number(f.revision);
        const found = n > this.peg && n <= youngest ? await this.findRevision({ path: "/" + this.reposPath, rev: youngest }, n, signal) : [];
        return { ...base, commits: found, truncated: false };
      }
      const page = await this.page({ path: "/" + this.reposPath, rev: youngest }, limit, signal, this.peg + 1);
      const commits = hasFilters(f) ? page.commits.filter((c) => matchesFilters(c, f)) : page.commits;
      return { ...base, commits, truncated: page.next !== undefined };
    } catch (e) {
      if (e instanceof DavError && e.kind === "notFound") {
        const name = path.posix.basename(this.reposPath);
        const note = `${name} isn't at this path in r${youngest} (moved or deleted on the server)`;
        return { ...base, commits: [], truncated: false, note, description: note, tooltip: note };
      }
      throw e;
    }
  }

  /**
   * BASE ↔ HEAD: every file the revisions after BASE changed (under the folder, or
   * the file itself, followed through renames), from r{peg} to the youngest revision.
   * One log request, listing at most COMPARE_REVS revisions.
   */
  async compareIncoming(signal?: AbortSignal): Promise<IncomingCompare | undefined> {
    if (this.query.historical) return undefined;
    const youngest = await this.client.youngest(this.info, signal, RECENT_YOUNGEST_MS);
    const names = { baseName: `r${this.peg}`, tipName: `r${youngest}` };
    if (youngest <= this.peg) return { ...names, changes: [] };
    const at = "/" + this.reposPath;
    // A file: the history is of its path at the youngest revision, which is its path at BASE too (or the log fails).
    const limit = this.query.folder ? COMPARE_REVS : 1;
    let items: LogItem[];
    try {
      items = await this.client.log(this.info, at, youngest, { start: youngest, end: this.peg + 1, limit }, signal);
    } catch (e) {
      if (e instanceof DavError && e.kind === "notFound") {
        throw new Error(`${path.posix.basename(this.reposPath)} isn't at this path in r${youngest} (moved or deleted on the server).`);
      }
      throw e;
    }
    const base = String(this.peg);
    const tip = String(youngest);
    if (!this.query.folder) {
      const p = strip(this.reposPath);
      return { ...names, changes: items.length ? [{ left: { kind: "rev", rev: base, path: p }, right: { kind: "rev", rev: tip, path: p } }] : [] };
    }
    const dir = strip(this.reposPath);
    const inside = (p: string) => dir === "" || p === dir || p.startsWith(dir + "/");
    const perRev = items.map((item) => changedFiles(item).files.filter((f) => inside(f.path) || (f.oldPath !== undefined && inside(f.oldPath))));
    const changes = combineChanges(perRev.reverse(), base, tip).filter((c) => inside(c.left.path) || inside(c.right.path));
    const partial = items.length >= COMPARE_REVS ? `Only the newest ${COMPARE_REVS} revisions were looked at for changed files.` : undefined;
    return { ...names, changes, ...(partial ? { partial } : {}) };
  }

  /** Whether the server got new revisions since the history was loaded (cheap: one OPTIONS). */
  async serverMoved(signal?: AbortSignal): Promise<boolean> {
    if (this.youngestSeen === undefined) return false;
    return (await this.client.youngest(this.info, signal)) !== this.youngestSeen;
  }

  async top(limit: number, signal?: AbortSignal): Promise<TopPage> {
    const last = this.last;
    if (last && last.limit === limit && Date.now() - last.at < this.minIntervalMs()) {
      if (last.error !== undefined) throw last.error;
      return last.page!;
    }
    try {
      const start: At = { path: "/" + this.reposPath, rev: this.peg };
      const f = this.filters;
      const [page, incoming] = await Promise.all([
        f.lines || f.text
          ? this.startWalk(start, signal)
          : f.revision
            ? this.findRevision(start, Number(f.revision), signal).then((commits) => ({ commits }))
            : this.step({ at: start }, limit, signal),
        // Content searches walk back from BASE. A fixed historical path has no local BASE.
        this.query.historical || f.lines || f.text ? undefined : this.incoming(limit, signal),
      ]);
      const result: TopPage = { ...page, level: undefined, incoming };
      this.last = { at: Date.now(), limit, page: result };
      return result;
    } catch (e) {
      // A cancelled load (the user moved on) isn't a result; anything else is remembered, so
      // switching back to this file doesn't hit a failing server again right away.
      if (!(e instanceof DavError && e.kind === "cancelled")) this.last = { at: Date.now(), limit, error: e };
      throw e;
    }
  }

  /**
   * Whether the history should be reloaded because the server has new revisions.
   * Asks the server (one OPTIONS) at most once per interval, counting the last fetch.
   */
  async needsReload(signal?: AbortSignal): Promise<boolean> {
    if (this.youngestSeen === undefined) return false;
    if (Date.now() - Math.max(this.last?.at ?? 0, this.checkedAt) < this.minIntervalMs()) return false;
    this.checkedAt = Date.now();
    const moved = await this.serverMoved(signal).catch(() => false);
    if (moved) this.last = undefined;
    return moved;
  }

  more(next: Next, limit: number, signal?: AbortSignal): Promise<SourcePage> {
    return this.step(next as SvnNext, limit, signal);
  }

  /** The next page: plain, or the next stretch of a metadata or content search. */
  private async step(next: SvnNext, limit: number, signal?: AbortSignal): Promise<SourcePage> {
    if (next.walk !== undefined) return this.walkStep(next.walk, signal);
    const at = next.at!;
    const f = this.filters;
    if (!hasFilters(f)) {
      const page = await this.page(at, limit, signal);
      return { commits: page.commits, next: page.next && { at: page.next } };
    }
    const page = await this.page(at, SCAN_PAGE, signal);
    const last = page.commits[page.commits.length - 1];
    return {
      commits: page.commits.filter((c) => matchesFilters(c, f)),
      // Past the date range's first day: the end row, not "Search further back…".
      next: page.next && !(last && beforeDates(last, f)) ? { at: page.next } : undefined,
      searched: { scanned: page.commits.length, through: last ? `r${last.rev}` : `r${at.rev}` },
    };
  }

  /**
   * Ask for the oldest change since n on this path, stopping at a copy. If the
   * change is later than n, only a copy (including a rename) can lead further back.
   * This takes one log entry per path, even for a folder with a long history.
   */
  private async findRevision(at: At, n: number, signal?: AbortSignal): Promise<Commit[]> {
    if (!(n > 0) || n > at.rev) return [];
    try {
      let cur = at;
      while (cur.rev >= n) {
        const opts = { start: n, end: cur.rev, limit: 1, stopOnCopy: true };
        const [item] = await this.client.log(this.info, cur.path, cur.rev, opts, signal);
        if (!item) return [];
        if (item.rev === n) {
          const { commit } = toCommit(item, cur.path, this.query.folder);
          return matchesFilters(commit, this.filters) ? [commit] : [];
        }
        const { src } = locate(item, cur.path);
        if (!src || src.rev >= cur.rev) return [];
        cur = src;
      }
      return [];
    } catch (e) {
      // Not there at that revision (added later): not in this history.
      if (e instanceof DavError && e.kind === "notFound") return [];
      throw e;
    }
  }

  /** Lines must be traced from BASE. A literal at one specific revision only needs that revision and its parent. */
  private async startWalk(at: At, signal?: AbortSignal): Promise<SourcePage> {
    const { lines, text, revision } = this.filters;
    if (text) {
      const start = revision ? { queue: await this.findRevision(at, Number(revision), signal) } : { queue: [], at };
      return this.walkStep(this.saveWalk({ kind: "text", needle: text, ...start }), signal);
    }
    if (!lines?.range) return { commits: [] };
    return this.walkStep(this.saveWalk({ kind: "lines", queue: [], at, range: lines.range }), signal);
  }

  /** Compare each revision with its predecessor, newest first, using one file-revs-report per log page if available. */
  private async walkStep(id: number, signal?: AbortSignal): Promise<SourcePage> {
    const saved = this.walks.get(id);
    if (!saved) throw new Error("This search is no longer available; Refresh starts it again.");
    // A copy: the saved state stays valid for a page that is served again (the remembered top()).
    const w: Walk = { ...saved, queue: [...saved.queue] };
    const kept: Commit[] = [];
    // All metadata filters apply on top of the line search.
    const keep = (c: Commit) => {
      if (matchesFilters(c, this.filters)) kept.push(c);
    };
    let scanned = 0;
    let through = "";
    let done = false;
    const text = async (rev: string, p: string) => {
      let known: { text: string | undefined } | undefined;
      try {
        known = w.texts?.textAt(Number(rev), p);
      } catch (e) {
        // A delta Stitch can't apply: this page and later searches here GET instead.
        this.fileRevsFailed(e);
        w.texts = undefined;
      }
      if (known) return known.text;
      return decodeText(await this.client.get(this.info, Number(rev), p, {}, signal));
    };
    while (scanned < LINES_STEP) {
      if (w.queue.length === 0) {
        if (!w.at) {
          done = true;
          break;
        }
        const page = await this.page(w.at, 50, signal);
        w.queue = page.commits;
        w.at = page.next as At | undefined;
        // For literal text we can skip whole pages when no revisions match the metadata.
        w.texts = w.kind === "text" && !w.queue.some((c) => matchesFilters(c, this.filters)) ? undefined : await this.pageTexts(w.queue, signal);
        if (w.queue.length === 0) {
          done = true;
          break;
        }
      }
      const c = w.queue.shift()!;
      if (this.filters.revision && Number(c.rev) < Number(this.filters.revision)) {
        done = true; // past the one revision asked for
        break;
      }
      if (beforeDates(c, this.filters)) {
        done = true; // older than the date range
        break;
      }
      scanned++;
      through = `r${c.rev}`;
      const before = c.parents[0];
      if (w.kind === "text") {
        if (sameText.has(c)) continue; // count stays the same
        if (!matchesFilters(c, this.filters)) {
          w.count = undefined; // skipped a potential edit; can't reuse its count
          continue;
        }
        const current = w.count === undefined ? occurrences(await text(c.rev, c.path), w.needle) : w.count;
        const older = before && c.oldPath !== undefined ? occurrences(await text(before, c.oldPath), w.needle) : 0;
        if (current !== null && older !== null && current !== older) kept.push(c);
        w.count = older;
        continue;
      }
      w.text ??= await text(c.rev, c.path);
      if (w.text === undefined) {
        done = true; // binary: lines mean nothing
        break;
      }
      if (!before || c.oldPath === undefined || c.status === "D") {
        keep(c); // added here: every line of the range comes from this revision
        done = true;
        break;
      }
      const older = sameText.has(c) ? w.text : await text(before, c.oldPath);
      if (older === undefined) {
        keep(c); // was binary before
        done = true;
        break;
      }
      const m = mapRange(w.text, older, w.range);
      if (m.changed) keep(c);
      w.text = older;
      if (!m.range) {
        done = true;
        break;
      }
      w.range = m.range;
    }
    return { commits: kept, next: done ? undefined : { walk: this.saveWalk(w) }, searched: { scanned, through } };
  }

  /**
   * The texts a log page's content search needs, in one newest-first file-revs-report:
   * from the newest revision down to the oldest one's predecessor. Undefined when the
   * server can't send it newest first, or failed before (then each revision is a GET).
   */
  private async pageTexts(queue: Commit[], signal?: AbortSignal): Promise<PageTexts | undefined> {
    const newest = queue[0];
    const oldest = queue[queue.length - 1];
    if (!newest || !this.info.reverseFileRevs || failedRoots(this.client).has(this.info.rootUrl)) return undefined;
    const high = Number(newest.rev);
    const low = Number(oldest.parents[0] ?? oldest.rev);
    try {
      return new PageTexts(await this.client.fileRevs(this.info, newest.path, high, low, signal), high);
    } catch (e) {
      if (e instanceof DavError && e.kind === "cancelled") throw e;
      this.fileRevsFailed(e);
      return undefined;
    }
  }

  /**
   * After a failed file-revs-report: this client doesn't ask this repository again, and
   * its content searches GET each revision. A dropped connection only costs that page its
   * report. A timeout counts as a failure: the report is bigger than a GET and would
   * time out again on every page, each time after the full wait.
   */
  private fileRevsFailed(e: unknown): void {
    const transient = e instanceof DavError && e.kind === "unreachable";
    if (!transient) failedRoots(this.client).add(this.info.rootUrl);
    log.warn(`file-revs-report failed (${(e as Error).message}); ${transient ? "this page fetches" : `content searches on ${this.info.rootUrl} fetch`} each revision instead`);
  }

  private saveWalk(w: Walk): number {
    const id = ++this.walkIds;
    this.walks.set(id, w);
    // Each state holds a revision's text; only recent ones can still be asked for, and the
    // one the remembered first page continues with (top() may serve that page again).
    const pinned = (this.last?.page?.next as SvnNext | undefined)?.walk;
    for (const old of [...this.walks.keys()]) {
      if (this.walks.size <= 16) break;
      if (old !== pinned) this.walks.delete(old);
    }
    return id;
  }

  /** Merged revisions of a row: fetched for top-level rows, already known for nested ones. */
  private children(merge: Commit, signal?: AbortSignal): Promise<{ items: LogItem[]; path: string }> {
    const key = `${merge.rev}:${merge.path}`;
    let p = this.merged.get(key);
    if (!p) {
      const p2 = "/" + merge.path;
      p = this.client
        .log(this.info, p2, Number(merge.rev), { start: Number(merge.rev), end: Number(merge.rev), limit: 1, includeMerged: true }, signal)
        .then((items) => ({ items: items[0]?.children ?? [], path: p2 }));
      p.catch(() => this.merged.delete(key));
      this.merged.set(key, p);
    }
    return p;
  }

  async count(merge: Commit, _level?: Level, signal?: AbortSignal): Promise<number> {
    return (await this.children(merge, signal)).items.length;
  }

  async expand(merge: Commit, _level?: Level, _limit?: number, signal?: AbortSignal): Promise<SourcePage & { level: Level }> {
    const { items, path: target } = await this.children(merge, signal);
    const commits = items.map((item) => {
      const p = pathInMerged(item, target) ?? target;
      const { commit } = toCommit(item, p, this.query.folder);
      commit.isMerge = item.hasChildren; // the server says which merged revisions were merges themselves
      if (item.subtractive) commit.body = `(reverse merge)${commit.body ? "\n\n" + commit.body : ""}`;
      // Nested merges: their merged revisions came in the same response.
      if (item.hasChildren) {
        this.merged.set(`${commit.rev}:${commit.path}`, Promise.resolve({ items: item.children, path: p }));
      }
      return commit;
    });
    return { commits, level: undefined };
  }

  /** Bytes of the file at a revision. */
  get(rev: string, p: string, keywords = false): Promise<Buffer> {
    return this.client.get(this.info, Number(rev), p, { keywords });
  }

  /** The file's properties at a revision. */
  props(rev: string, p: string): Promise<Props> {
    return this.client.props(this.info, Number(rev), p);
  }
}
