// Git history for one file, shown as a trunk with expandable merges.
//
// Every level of the tree is a first-parent walk:
//   - top level:   git log --first-parent --follow <ref> -- <path>
//   - merge M:     git log --first-parent --follow M^2 ^M^1 [^outer…] -- <pathAtM>
// With --first-parent, git compares a merge only with its first parent, so a
// level lists exactly the commits and merges that changed the file on that
// line. A merge's children are what it brought in, excluding anything already
// reachable from the line it was merged into (and from every enclosing line).
import { promises as fs } from "fs";
import * as path from "path";
import { ChangedFile, Commit } from "../backend";
import { dateBounds, DateRange, matchesFilters } from "../history/scope";
import { git, GitError, GitOptions } from "./exec";
import { LOG_FORMAT, parseLog, toCommits } from "./parse";

/**
 * What a history lists. Without filters, every level is a first-parent walk (the
 * trunk view). With filters it is a flat list of every matching commit,
 * branch commits included (`isFlat`). With a revision it is that one commit,
 * if it's in the walk and passes the other filters.
 */
export interface LogQuery {
  /** "file": one file, following renames; "dir": a folder; "all": the whole repository. */
  kind: "file" | "dir" | "all";
  /** A case-insensitive substring of "Name <email>"; "<email>" matches one address exactly. */
  author?: string;
  /** A case-insensitive substring of the message. */
  message?: string;
  /** Local calendar days, inclusive, applied to the author date shown in the view. */
  dates?: DateRange;
  /** File only. A change in the number of occurrences of this case-sensitive literal. */
  text?: string;
  /** Commits that changed these lines (1-based, as numbered at the starting commit): `-L`, file only. */
  lines?: { start: number; end: number };
  /** One commit: a hash or its start, lowercase hex only (parseRevision in history/scope.ts). */
  revision?: string;
}

export const isFlat = (q: LogQuery | undefined): boolean => !!q && !!(q.author || q.message || q.lines || q.revision || q.dates || q.text);

export interface PageRequest {
  /** Revision to start from (a ref name or hash). */
  from: string;
  /** Path of the file (or folder) at `from`, relative to the repo root; "" for the whole repository. */
  path: string;
  limit: number;
  /** Default: one file's trunk history. */
  query?: LogQuery;
  /** Flat lists: how many commits earlier pages consumed. */
  skip?: number;
}

/** The limiting options for a query (author and message as fixed strings, any case). */
function filterArgs(q: LogQuery): string[] {
  const args: string[] = [];
  if (q.author || q.message) args.push("--fixed-strings", "--regexp-ignore-case");
  if (q.author) args.push(`--author=${q.author}`);
  if (q.message) args.push(`--grep=${q.message}`);
  return args;
}

/** The pathspec after "--" (none for the whole repository, or with -L, which takes its own path). */
function pathArgs(q: LogQuery, p: string): string[] {
  return q.kind === "all" || q.lines ? [] : [p];
}

export interface Page {
  commits: Commit[];
  /** Where the next page starts, or undefined if this was the last page. */
  next?: PageRequest;
}

export class GitRepo {
  private constructor(
    readonly root: string,
    private readonly opts: () => GitOptions
  ) {}

  /** Opens the repository containing `dir`. Rejects with GitError if there is none. */
  static async open(dir: string, opts: () => GitOptions): Promise<{ repo: GitRepo; prefix: string }> {
    const out = (await git(opts(), dir, ["rev-parse", "--show-toplevel", "--show-prefix"]))
      .toString("utf8")
      .split("\n");
    return { repo: new GitRepo(out[0], opts), prefix: out[1] ?? "" };
  }

  /** Repo-relative path of a file, given the prefix of its directory (from `open`). */
  static relPath(prefix: string, basename: string): string {
    return prefix + basename;
  }

  private run(args: string[], signal?: AbortSignal): Promise<Buffer> {
    return git(this.opts(), this.root, args, signal);
  }

  /**
   * One page starting at `req.from`, excluding commits reachable from `exclude`: a
   * first-parent walk, or with filters a flat list (see LogQuery).
   */
  async page(req: PageRequest, exclude: string[] = [], signal?: AbortSignal): Promise<Page> {
    const q = req.query ?? { kind: "file" };
    if (q.text && (q.kind !== "file" || q.lines)) throw new Error("Text search requires a single file without a line filter.");
    if (q.revision) return { commits: await this.revisionCommit(req, q, q.revision, exclude, signal) };
    if (q.dates && q.kind !== "file") return this.datedPage(req, q, q.dates, exclude, signal);
    if (q.text || q.dates) return this.fileSearch(req, q, exclude, signal);
    const flat = isFlat(q);
    const args = ["log"];
    if (!flat) args.push("--first-parent");
    // -L follows renames by itself (and can't be combined with --follow or a pathspec).
    if (q.kind === "file" && !q.lines) args.push("--follow");
    args.push(...filterArgs(q));
    if (q.lines) args.push(`-L${q.lines.start},${q.lines.end}:${req.path}`);
    // A folder's or repository's changed files are listed when a commit is expanded (changedFiles).
    if (q.kind === "file") args.push("--name-status");
    args.push("-z", `--format=${LOG_FORMAT}`, `-n${req.limit}`);
    if (req.skip) args.push(`--skip=${req.skip}`);
    args.push(req.from, ...exclude.map((e) => `^${e}`), "--", ...pathArgs(q, req.path));
    const commits = toCommits(parseLog(await this.run(args, signal)), req.path);
    const last = commits[commits.length - 1];
    let next: PageRequest | undefined;
    if (commits.length === req.limit) {
      if (flat) {
        // Another branch's commits can follow the last row, so continue the same walk.
        next = { ...req, skip: (req.skip ?? 0) + req.limit };
      } else if (last.parents.length > 0 && (q.kind !== "file" || last.oldPath !== undefined)) {
        // From the last row's first parent, with the file's path there (renames).
        next = { from: last.parents[0], path: q.kind === "file" ? last.oldPath! : req.path, limit: req.limit, query: req.query };
      }
    }
    return { commits, next };
  }

  /**
   * --skip counts commits before -S checks the diff. Ask for the prefix of matching
   * rows instead, including one extra to decide whether to offer Load more. Applying
   * --regexp-ignore-case for author/message would also make -S case-insensitive,
   * and --grep can hide renames from --follow. Check metadata after the walk.
   */
  private async fileSearch(req: PageRequest, q: LogQuery, exclude: string[], signal?: AbortSignal): Promise<Page> {
    const args = ["log", "--name-status", "-z", `--format=${LOG_FORMAT}`];
    if (q.lines) args.push(`-L${q.lines.start},${q.lines.end}:${req.path}`);
    else args.push("--follow");
    if (q.text) args.push(`-S${q.text}`);
    const refs = [req.from, ...exclude.map((e) => `^${e}`), "--", ...pathArgs(q, req.path)];
    const skip = req.skip ?? 0;
    const author = q.author?.toLowerCase();
    const filters = { message: q.message, dates: q.dates };
    let count = skip + req.limit + 1;
    for (;;) {
      const raw = parseLog(await this.run([...args, `-n${count}`, ...refs], signal));
      const rows = toCommits(raw, req.path);
      const commits: Commit[] = [];
      for (let i = skip; i < rows.length; i++) {
        const c = rows[i];
        if (author && !`${c.author} <${c.email}>`.toLowerCase().includes(author)) continue;
        if (!matchesFilters(c, filters)) continue;
        if (commits.length === req.limit) return { commits, next: { ...req, skip: i } };
        commits.push(c);
      }
      if (raw.length < count) return { commits };
      count = Math.max(256, count * 2);
    }
  }

  /**
   * Git's --since and --until test committer dates, which may differ from the
   * displayed author dates after a rebase. For folders and repositories scan
   * just author timestamps and hashes, fetching full messages only for this page.
   */
  private async datedPage(req: PageRequest, q: LogQuery, dates: DateRange, exclude: string[], signal?: AbortSignal): Promise<Page> {
    const { from, to } = dateBounds(dates);
    const args = ["log", "--format=%at %H", ...filterArgs(q)];
    const refs = [req.from, ...exclude.map((e) => `^${e}`), "--", ...pathArgs(q, req.path)];
    const hashes: string[] = [];
    let skip = req.skip ?? 0;
    let next: PageRequest | undefined;
    for (let batch = 4096; ; batch = Math.min(batch * 2, 65536)) {
      const out = await this.run([...args, `--skip=${skip}`, `-n${batch}`, ...refs], signal);
      const rows = out.toString("utf8").trim().split("\n");
      for (const row of rows) {
        const [time, hash] = row.split(" ");
        if (hash && (from === undefined || Number(time) >= from) && (to === undefined || Number(time) <= to)) {
          if (hashes.length === req.limit) {
            next = { ...req, skip };
            break;
          }
          hashes.push(hash);
        }
        skip++;
      }
      if (next || rows.length < batch) break;
    }
    if (hashes.length === 0) return { commits: [] };
    const out = await this.run(["log", "--no-walk=unsorted", "-z", `--format=${LOG_FORMAT}`, ...hashes, "--"], signal);
    return { commits: toCommits(parseLog(out), req.path), next };
  }

  /**
   * The revision filter: the commit `rev` names, if the walk from `req.from` (less
   * `exclude`) has it and it passes the other filters. The walk goes from `req.from`
   * down to the commit's parents only, so --follow and -L see the renames and line
   * moves after it (the path or lines at `req.from` may differ from those at the commit).
   */
  private async revisionCommit(req: PageRequest, q: LogQuery, rev: string, exclude: string[], signal?: AbortSignal): Promise<Commit[]> {
    // Hex only (an argument can't start with "-"); unknown or ambiguous: nothing to show.
    if (!/^[0-9a-f]{4,40}$/.test(rev)) return [];
    // Test the author and message on the requested commit alone. Applying --grep
    // to the walk can hide a later rename that --follow needs to see.
    const lookup = ["log", "--no-walk", "--format=%H %P", ...filterArgs(q), `${rev}^{commit}`, "--"];
    const result = await this.run(lookup, signal).catch((e) => {
      if (e instanceof GitError && e.kind === "failed" && /bad revision|unknown revision/.test(e.stderr)) return undefined;
      throw e;
    });
    if (!result) return [];
    const [hash, ...parents] = result.toString("utf8").trim().split(" ");
    if (!hash) return [];
    // Only enable merge diffs when looking for a merge. Otherwise a rename
    // at a merge can switch --follow away from the path on the merged branch.
    const mergeOptions: string[] = [];
    if (parents.length > 1 && !q.lines) {
      if (q.kind === "file") mergeOptions.push("--diff-merges=first-parent");
      if (q.kind === "dir") mergeOptions.push("--show-pulls");
    }
    const args: string[] = [];
    if (q.kind === "file" && !q.lines) args.push("--follow");
    if (q.text) args.push(`-S${q.text}`);
    if (q.lines) args.push(`-L${q.lines.start},${q.lines.end}:${req.path}`);
    if (q.kind === "file") args.push("--name-status");
    args.push("-z", `--format=${LOG_FORMAT}`, req.from, `^${hash}^@`, ...exclude.map((e) => `^${e}`), "--", ...pathArgs(q, req.path));
    const out = await this.run(["log", ...mergeOptions, ...args], signal).catch((e) => {
      // Older Git can still find merges on the trunk.
      if (!(e instanceof GitError) || !/unrecognized argument: --(diff-merges|show-pulls)/.test(e.stderr)) throw e;
      return this.run(["log", "--first-parent", ...args], signal);
    });
    return toCommits(parseLog(out), req.path).filter((c) => c.rev === hash && matchesFilters(c, { dates: q.dates }));
  }

  /**
   * How many commits a flat query lists, and how many the same walk without its
   * filters would: for "112 of 120 hidden". Only for folders and the whole repository,
   * where rev-list walks exactly what git log does (it can't follow a file's renames).
   */
  async filterCounts(from: string, path: string, q: LogQuery, signal?: AbortSignal): Promise<{ shown: number; total: number }> {
    const count = async (filters: string[]) =>
      Number((await this.run(["rev-list", "--count", ...filters, from, "--", ...pathArgs(q, path)], signal)).toString("utf8").trim()) || 0;
    const [shown, total] = await Promise.all([count(filterArgs(q)), count([])]);
    return { shown, total };
  }

  /** The exclusions for the children of `merge`, given the exclusions of the level it is on. */
  static childExclude(merge: Commit, exclude: string[]): string[] {
    return [...exclude, merge.parents[0]];
  }

  /** First page of what `merge` brought in. `exclude` is the exclusion list of the level `merge` is on. */
  branchPage(merge: Commit, exclude: string[], limit: number, signal?: AbortSignal, query?: LogQuery): Promise<Page> {
    return this.page(
      { from: merge.parents[1], path: merge.path, limit, query },
      GitRepo.childExclude(merge, exclude),
      signal
    );
  }

  /** Number of first-parent commits on the merged branch that changed the file (or folder). */
  async branchCount(merge: Commit, exclude: string[], signal?: AbortSignal, query?: LogQuery): Promise<number> {
    const out = await this.run(
      [
        "rev-list",
        "--count",
        "--first-parent",
        merge.parents[1],
        ...GitRepo.childExclude(merge, exclude).map((e) => `^${e}`),
        "--",
        ...pathArgs(query ?? { kind: "file" }, merge.path),
      ],
      signal
    );
    return Number(out.toString("utf8").trim()) || 0;
  }

  /**
   * The commits reachable from `from` but not from `exclude` (all parents, not
   * first-parent): with a branch and its upstream, the commits that aren't pushed.
   */
  async notIn(from: string, exclude: string, signal?: AbortSignal): Promise<Set<string>> {
    const out = await this.run(["rev-list", from, `^${exclude}`, "--"], signal);
    return new Set(out.toString("utf8").split("\n").filter(Boolean));
  }

  /**
   * Every file each commit changed, against its first parent (a root commit: all
   * added). One git call for a whole page of commits.
   */
  async changedFiles(revs: string[], signal?: AbortSignal): Promise<Map<string, ChangedFile[]>> {
    const result = new Map<string, ChangedFile[]>();
    if (revs.length === 0) return result;
    const out = await this.run(
      ["log", "--no-walk=unsorted", "-m", "--first-parent", "-M", "--name-status", "-z", `--format=${LOG_FORMAT}`, ...revs, "--"],
      signal
    );
    for (const raw of parseLog(out)) {
      result.set(
        raw.hash,
        raw.changes.map((c) => ({ path: c.path, status: c.status.replace(/\d+$/, ""), ...(c.oldPath ? { oldPath: c.oldPath } : {}) }))
      );
    }
    return result;
  }

  /**
   * The commits on `upstream`'s first-parent line that aren't in `head`, newest first,
   * with the files each changed against its first parent: only under `path` (a file is
   * followed through renames; "" with `kind` "all" is the whole repository).
   */
  async incomingChanges(
    upstream: string,
    head: string,
    path: string,
    kind: LogQuery["kind"],
    signal?: AbortSignal
  ): Promise<{ rev: string; parents: string[]; files: ChangedFile[] }[]> {
    const args = ["log", "--first-parent", "-m", "-M", "--name-status", "-z", `--format=${LOG_FORMAT}`];
    if (kind === "file") args.push("--follow");
    args.push(upstream, `^${head}`, "--", ...pathArgs({ kind }, path));
    return parseLog(await this.run(args, signal)).map((raw) => ({
      rev: raw.hash,
      parents: raw.parents,
      files: raw.changes.map((c) => ({ path: c.path, status: c.status.replace(/\d+$/, ""), ...(c.oldPath ? { oldPath: c.oldPath } : {}) })),
    }));
  }

  /** Follow a former name forward. A path-limited log sees a move as a
   * deletion, so ask for that commit's full rename information only then. */
  async currentFile(ref: string, file: string): Promise<{ path: string; rev?: string } | undefined> {
    const seen = new Set<string>();
    while (!seen.has(file)) {
      seen.add(file);
      const [last] = (await this.page({ from: ref, path: file, limit: 1 })).commits;
      if (!last) return undefined;
      if (last.status !== "D") return { path: file };
      const files = (await this.changedFiles([last.rev])).get(last.rev);
      const moved = files?.find((f) => f.status === "R" && f.oldPath === file);
      if (!moved) return last.parents[0] ? { path: file, rev: last.parents[0] } : undefined;
      file = moved.path;
    }
    return undefined;
  }

  /** File content at a revision (raw bytes, no filters). */
  show(rev: string, path: string, signal?: AbortSignal): Promise<Buffer> {
    return this.run(["show", `${rev}:${path}`], signal);
  }

  /** Resolves a ref to a full hash. */
  async resolve(ref: string, signal?: AbortSignal): Promise<string> {
    return (await this.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], signal))
      .toString("utf8")
      .trim();
  }

  /**
   * The remote-tracking branch `ref` follows (e.g. origin/main) and its hash, or
   * undefined: no upstream, a detached HEAD, a tag or remote ref, or an upstream
   * that was never fetched.
   */
  async upstream(ref: string, signal?: AbortSignal): Promise<{ name: string; hash: string } | undefined> {
    let name: string;
    try {
      name = (await this.run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${ref}@{upstream}`], signal))
        .toString("utf8")
        .trim();
    } catch {
      return undefined;
    }
    if (!name) return undefined;
    const hash = await this.resolve(name, signal).catch(() => "");
    return hash ? { name, hash } : undefined;
  }

  /**
   * The remote `ref`'s upstream lives on ("origin"), for the Fetch button, or
   * undefined: not a local branch (detached HEAD, tag, hash, remote ref), no
   * upstream, or an upstream that is another local branch.
   */
  async upstreamRemote(ref: string, signal?: AbortSignal): Promise<string | undefined> {
    const branch = await this.branchName(ref, signal).catch(() => "");
    if (!branch || branch === "HEAD") return undefined;
    const out = await this.run(["for-each-ref", "--format=%(upstream:remotename)", `refs/heads/${branch}`], signal);
    const remote = out.toString("utf8").trim();
    return remote && remote !== "." ? remote : undefined;
  }

  /** The repository's (common) .git folder, absolute: where a fetch writes. */
  async commonDir(signal?: AbortSignal): Promise<string> {
    const rel = (await this.run(["rev-parse", "--git-common-dir"], signal)).toString("utf8").trim();
    return path.resolve(this.root, rel);
  }

  /** "main" for HEAD on a branch; the ref itself otherwise. */
  async branchName(ref: string, signal?: AbortSignal): Promise<string> {
    if (ref !== "HEAD") return ref;
    return (await this.run(["rev-parse", "--abbrev-ref", "HEAD"], signal)).toString("utf8").trim();
  }

  /** Where FETCH_HEAD is, once found (it doesn't move for a repository). */
  private fetchHead?: Promise<string>;

  /**
   * When the repository was last fetched (FETCH_HEAD's mtime), if ever. Read-only:
   * one stat (plus one rev-parse the first time, to find the file).
   */
  async lastFetch(signal?: AbortSignal): Promise<Date | undefined> {
    try {
      if (!this.fetchHead) {
        // Not tied to `signal`: other callers share it, and it's one quick rev-parse.
        const p = this.run(["rev-parse", "--git-path", "FETCH_HEAD"]).then((out) => path.resolve(this.root, out.toString("utf8").trim()));
        p.catch(() => {
          if (this.fetchHead === p) this.fetchHead = undefined;
        });
        this.fetchHead = p;
      }
      const file = await this.fetchHead;
      if (signal?.aborted) return undefined;
      return (await fs.stat(file)).mtime;
    } catch {
      return undefined;
    }
  }

  /** Local branches, remote-tracking branches and tags, for the starting-branch picker. */
  async refs(signal?: AbortSignal): Promise<{ branches: string[]; remotes: string[]; tags: string[] }> {
    const list = async (flag: string) =>
      (await this.run(["rev-parse", "--symbolic", flag], signal))
        .toString("utf8")
        .split("\n")
        .filter((l) => l && !l.endsWith("/HEAD"));
    const [branches, remotes, tags] = await Promise.all([
      list("--branches"),
      list("--remotes"),
      list("--tags"),
    ]);
    return { branches, remotes, tags };
  }
}
