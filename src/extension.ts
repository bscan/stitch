import * as path from "path";
import * as vscode from "vscode";
import { ChangedFile, Commit, fileDiff, previousDiff, Side } from "./backend";
import { Loader, RevisionFileSystem, SCHEME, sideUri } from "./content";
import { GitError, gitFetch, GitOptions } from "./git/exec";
import { fetchBlockedReason, readMounts } from "./git/fetchPolicy";
import { GitRepo, LogQuery } from "./git/gitBackend";
import { describeError, isCancelled } from "./errors";
import { CommitNode, Held, HistoryView, Node, scopedFiles, scopedPropDirs, Target } from "./history/historyView";
import { fetchNote, staleFetchMs } from "./history/format";
import { changedFileSpec, HistoryNavigation, Location, newerSvnPath } from "./history/navigation";
import { decodeText, formatCommitDiff, formatDiff, mapRange, SideText, textLines } from "./history/patch";
import {
  dateRangeText,
  endText,
  Filters,
  filterSummary,
  parseDateRange,
  parseRevision,
  revisionText,
  folderScope,
  FollowMode,
  hasFilters,
  HistorySpec,
  normalSpec,
  relPath as scopePath,
  releasedBy,
  samePath,
  sameSpec,
  Scope,
  scopeContains,
  scopeName,
  scopesFor,
  specKey,
  withRevision,
} from "./history/scope";
import { EmptySource, GitSource } from "./history/source";
import { SvnQuickDiff } from "./quickDiff";
import { childRepositories, findRepositories } from "./repos";
import { LineChange, revertHunk } from "./revertHunk";
import { log, setLogSink } from "./log";
import { Marker, Resolver } from "./resolver";
import { DavClient, RepoInfo } from "./svn/dav";
import { SvnError, SvnRepo } from "./svn/svnBackend";
import { SvnNode } from "./svn/types";
import { closeWcDb } from "./svn/wcdb";
import { SvnSource, svnDisplayPath } from "./svn/svnHistory";
import { mapRepoUrl } from "./svn/urlMap";
import { Props, renderProps } from "./svn/props";

const config = () => vscode.workspace.getConfiguration("stitch");
const timeoutMs = () => config().get<number>("timeoutMs") ?? 15000;
/** Minimum time between automatic server queries for one file (and retries after a failure). */
const svnIntervalMs = () => Math.max(0, config().get<number>("svn.refreshInterval") ?? 60) * 1000;

/** Appended to a file's path for its property diff tab ("a.txt (properties)"). */
const PROPS_SUFFIX = " (properties)";

function gitOptions(): GitOptions {
  return { gitPath: config().get<string>("git.path") || "git", timeoutMs: timeoutMs() };
}

export function activate(context: vscode.ExtensionContext): void {
  // Output panel → "Stitch": every git command and SVN request, with timings and failures.
  const output = vscode.window.createOutputChannel("Stitch", { log: true });
  context.subscriptions.push(output);
  setLogSink((level, message) => output[level](message));
  log.info(`Stitch ${context.extension.packageJSON.version} activated`);

  const resolver = new Resolver();

  // ---- git -----------------------------------------------------------------
  // `rev-parse --show-toplevel --show-prefix` run in a file's own folder gives
  // both the repo root and the file's path prefix, so results are cached per
  // folder. Repo objects are shared per root (the content provider looks them up by root).
  const openByDir = new Map<string, Promise<{ repo: GitRepo; prefix: string }>>();
  const reposByRoot = new Map<string, GitRepo>();
  const refByRoot = new Map<string, string>();
  /**
   * Git history sources per file and starting ref, kept across file switches: switching
   * back reuses the loaded history while the ref and its upstream haven't moved
   * (GitSource.top() checks that with rev-parse), instead of running git log again.
   */
  const gitSources = new Map<string, GitSource>();
  const gitSource = (spec: HistorySpec, repo: GitRepo, relPath: string, ref: string, query: LogQuery) => {
    const key = `${specKey(spec)}|${repo.root}|${relPath}|${ref}`;
    let src = gitSources.get(key);
    if (src && src.repo !== repo) src = undefined; // the repository was opened again
    if (src) gitSources.delete(key); // re-inserted below: most recently used last
    src ??= new GitSource(repo, relPath, ref, query);
    gitSources.set(key, src);
    if (gitSources.size > 30) gitSources.delete(gitSources.keys().next().value as string);
    return src;
  };

  const openRepo = async (dir: string) => {
    let p = openByDir.get(dir);
    if (!p) {
      p = GitRepo.open(dir, gitOptions).then(({ repo, prefix }) => {
        const shared = reposByRoot.get(repo.root) ?? repo;
        reposByRoot.set(repo.root, shared);
        return { repo: shared, prefix };
      });
      p.catch(() => openByDir.delete(dir));
      openByDir.set(dir, p);
    }
    return p;
  };
  const repoForRoot = async (root: string) => reposByRoot.get(root) ?? (await openRepo(root)).repo;

  // ---- svn -----------------------------------------------------------------
  // Working copies, by the folder holding the nearest .svn marker (the WC root
  // for 1.7+; any versioned folder for 1.6). Shared per WC root.
  const svnByDir = new Map<string, Promise<SvnRepo>>();
  const svnByRoot = new Map<string, SvnRepo>();
  const svnRepo = (dir: string) => {
    let p = svnByDir.get(dir);
    if (!p) {
      p = SvnRepo.open(dir, timeoutMs).then((repo) => {
        const shared = svnByRoot.get(repo.root) ?? repo;
        svnByRoot.set(repo.root, shared);
        return shared;
      });
      p.catch(() => svnByDir.delete(dir));
      svnByDir.set(dir, p);
    }
    return p;
  };
  let dav = new DavClient(timeoutMs, svnIntervalMs);
  /**
   * History sources per file, kept across file switches: switching back reuses the
   * loaded history (and its merge checks) instead of asking the server again.
   */
  const svnSources = new Map<string, SvnSource>();
  const svnSource = (spec: HistorySpec, info: RepoInfo, root: string, reposPath: string, peg: number) => {
    const key = `${specKey(spec)}|${info.rootUrl}|${reposPath}|${peg}`;
    let src = svnSources.get(key);
    if (src) svnSources.delete(key); // re-inserted below: most recently used last
    src ??= new SvnSource(dav, info, root, reposPath, peg, svnIntervalMs, {
      folder: spec.scope.kind !== "file",
      historical: !!spec.at,
      filters: spec.filters,
    });
    svnSources.set(key, src);
    if (svnSources.size > 30) svnSources.delete(svnSources.keys().next().value as string);
    return src;
  };
  /** The SVN file the editor shows, if any (for Open Changes and the modified flag). */
  let svnCurrent: { file: vscode.Uri; repo: SvnRepo } | undefined;

  /** Per repo root: why the Fetch button isn't offered there (a network path), or undefined. */
  const fetchBlockedByRoot = new Map<string, Promise<string | undefined>>();
  const fetchBlocked = (repo: GitRepo) => {
    let p = fetchBlockedByRoot.get(repo.root);
    if (!p) {
      p = (async () => {
        const [gitDir, mounts] = await Promise.all([repo.commonDir().catch(() => repo.root), readMounts()]);
        return fetchBlockedReason([repo.root, gitDir], {
          excludePaths: config().get<string[]>("git.fetchExcludePaths") ?? [],
          localDrives: config().get<string[]>("git.fetchLocalDrives") ?? [],
          platform: process.platform,
          mounts,
        });
      })();
      fetchBlockedByRoot.set(repo.root, p);
    }
    return p;
  };
  /** Whether the current file's history view shows the Fetch button. */
  const setCanFetch = (on: boolean) => void vscode.commands.executeCommand("setContext", "stitch.canFetch", on);
  const updateCanFetch = async (t: Target) => {
    const ok = !t.spec?.at && t.source instanceof GitSource && vscode.workspace.isTrusted && !(await fetchBlocked(t.source.repo));
    if (history.current === t) setCanFetch(ok);
  };
  let fetching = false;

  /**
   * "· fetched 3 d ago" / "· never fetched" in the view title when the branch has an
   * upstream on a remote and the last fetch (by anything: autofetch, a pull, a terminal,
   * the Fetch button) isn't recent. Shown on network paths too: it's about how current
   * the incoming commits are, not about the button.
   */
  const updateFetchNote = async (t: Target) => {
    if (t.spec?.at || !(t.source instanceof GitSource)) return;
    const src = t.source;
    let note: string | undefined;
    try {
      if (await src.repo.upstreamRemote(src.ref)) {
        const git = vscode.workspace.getConfiguration("git", vscode.Uri.file(src.repo.root));
        note = fetchNote(await src.repo.lastFetch(), staleFetchMs(git.get("autofetch"), git.get("autofetchPeriod")));
      }
    } catch {
      note = undefined;
    }
    history.setNote(t, note);
  };

  const clearRepos = () => {
    fetchBlockedByRoot.clear();
    openByDir.clear();
    reposByRoot.clear();
    svnByDir.clear();
    svnByRoot.clear();
    svnSources.clear();
    gitSources.clear();
    // The current view may keep its source (history.reload()): make it query again too.
    if (history.current?.source instanceof GitSource) history.current.source.invalidate();
    dav = new DavClient(timeoutMs, svnIntervalMs);
  };

  const history = new HistoryView(() => config().get<number>("logLimit") ?? 40);

  const load: Loader = async ({ vcs, root, side, remote, keywords, props }) => {
    if (vcs === "svn" && props) {
      // A property diff's side: the file's properties as text (none for a missing file).
      if (side.kind === "base") throw new Error("BASE properties aren't served");
      let list: Props = new Map();
      if (side.kind === "rev") {
        if (!remote) throw new Error("bad svn side");
        list = await dav.props(await dav.options(remote), Number(side.rev), side.path);
      }
      return new TextEncoder().encode(renderProps(list));
    }
    if (vcs === "svn") {
      if (side.kind === "base") {
        const repo = await svnRepo(root);
        const node = await repo.wc.node(side.path);
        if (!node) throw new Error(`${side.path} is not versioned`);
        // The gutter reads BASE silently, so a damaged .svn would just mean "no markers".
        // Say why in the history view instead (no popup: this runs whenever a file opens).
        const file = vscode.Uri.file(path.join(repo.root, side.path));
        try {
          const data = await repo.original(node);
          history.setWarning(file, undefined);
          return data;
        } catch (e) {
          if (e instanceof SvnError && e.kind === "damaged") history.setWarning(file, describeError(e));
          throw e;
        }
      }
      if (side.kind !== "rev" || !remote) throw new Error("bad svn side");
      return dav.get(await dav.options(remote), Number(side.rev), side.path, { keywords });
    }
    if (side.kind !== "rev") throw new Error("git has no BASE side");
    return (await repoForRoot(root)).show(side.rev, side.path);
  };
  const fsProvider = new RevisionFileSystem(load);

  /** The BASE URI of an SVN file, if `root` is its working copy and svn tracks it. */
  const svnBaseUri = async (file: vscode.Uri, root?: string) => {
    if (file.scheme !== "file") return undefined;
    const marker = await resolver.forFile(file.fsPath);
    if (marker?.kind !== "svn") return undefined;
    const repo = await svnRepo(marker.dir);
    if (root !== undefined && repo.root !== root) return undefined; // nested working copy
    const node = await repo.node(file.fsPath);
    if (!node) return undefined;
    return { repo, node, uri: sideUri("svn", repo.root, { kind: "base", path: repo.relPath(file.fsPath) }) };
  };
  const quickDiff = new SvnQuickDiff(async (file, root) => (await svnBaseUri(file, root).catch(() => undefined))?.uri);

  const setSvnModified = (on: boolean) => void vscode.commands.executeCommand("setContext", "stitch.svnModified", on);
  const setKind = (kind: string | undefined) => {
    void vscode.commands.executeCommand("setContext", "stitch.kind", kind);
    if (kind !== "git") setCanFetch(false);
  };

  const updateSvnModified = async () => {
    const cur = svnCurrent;
    if (!cur) return setSvnModified(false);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === cur.file.toString());
    let modified = doc?.isDirty ?? false;
    if (!modified) {
      try {
        const node = await cur.repo.node(cur.file.fsPath);
        modified = node !== undefined && (await cur.repo.isModified(cur.file.fsPath, node));
      } catch {
        modified = false;
      }
    }
    if (svnCurrent === cur) setSvnModified(modified);
  };

  /** After an svn update/commit/revert elsewhere: re-read BASE for gutters and open diffs. Returns whether anything changed. */
  const checkSvnMetadata = async () => {
    let any = false;
    for (const repo of svnByRoot.values()) {
      if (await repo.changed().catch(() => false)) {
        fsProvider.baseChanged(repo.root);
        any = true;
      }
    }
    return any;
  };

  /** checkSvnMetadata, then follows the current SVN file again if BASE moved (its history starts at BASE). */
  const recheckSvn = () =>
    checkSvnMetadata().then((changed) => {
      void updateSvnModified();
      if (changed && (svnCurrent || held?.scope.vcs === "svn")) followLast();
    });
  /**
   * svn 1.6 rewrites a folder's entries only after it installed all of that folder's
   * changed files (about 1 s for 2000 files locally, longer on a share), so a check
   * right at the reload can be too early. One more check after the reloads stop catches
   * most of those; the next focus or file switch catches the rest.
   */
  let recheckTimer: NodeJS.Timeout | undefined;
  const recheckSvnSoon = () => {
    clearTimeout(recheckTimer);
    recheckTimer = setTimeout(() => void recheckSvn(), 2000);
  };

  // ---- what the view shows ---------------------------------------------------
  // Following (held === undefined): the editor's file, or its working copy with
  // stitch.history.follow = "workingCopy". Held: any other scope, or filters; it
  // ignores editor switches until Clear, except that a line filter ends when the
  // editor switches to another file. Held state isn't kept across a reload.
  let held: HistorySpec | undefined;
  /** Held with a line filter: what the "Uncommitted changes" row opens. */
  let heldUncommitted: vscode.Command | undefined;
  const followMode = (): FollowMode => (config().get<string>("history.follow") === "workingCopy" ? "workingCopy" : "file");

  const setHeld = (spec: HistorySpec | undefined, uncommitted?: vscode.Command) => {
    held = spec;
    heldUncommitted = spec?.filters.lines ? uncommitted : undefined;
    void vscode.commands.executeCommand("setContext", "stitch.held", spec !== undefined);
    void vscode.commands.executeCommand("setContext", "stitch.historical", !!spec?.at);
    void vscode.commands.executeCommand("setContext", "stitch.filtered", spec !== undefined && hasFilters(spec.filters));
  };

  /** The working-copy root a marker belongs to (svn ≤ 1.6 has a marker in every folder). */
  const rootOf = async (m: Marker): Promise<string> =>
    m.kind === "git" ? (await openRepo(m.dir)).repo.root : (await svnRepo(m.dir)).root;

  /** The normal view for a file: its own history, or its working copy's. Undefined outside version control. */
  const normalFor = async (file: vscode.Uri): Promise<HistorySpec | undefined> => {
    const marker = await resolver.forFile(file.fsPath);
    if (!marker) return undefined;
    return normalSpec(file.fsPath, marker.kind, await rootOf(marker), followMode());
  };

  /** The words in the view title: the file, folder or working copy, "Filtered · " first while filters are on. */
  const describe = (spec: HistorySpec, ref = "HEAD") => {
    const start = spec.at ? revisionText(spec.at.rev, spec.scope.vcs) : ref;
    const name = scopeName(spec.scope) + (start === "HEAD" ? "" : ` @ ${start}`);
    return hasFilters(spec.filters) ? `Filtered · ${name}` : name;
  };

  /** Rows above and below a held view's history. */
  const heldRows = (spec: HistorySpec): Held | undefined => {
    if (!held || !sameSpec(held, spec)) return undefined;
    const f = spec.filters;
    if (hasFilters(f)) {
      return {
        filters: filterSummary(f, spec.scope.vcs),
        endText: endText(f, spec.scope.vcs),
        oneRevision: !!f.revision,
        uncommitted: f.lines?.uncommitted ? heldUncommitted : undefined,
      };
    }
    const s = spec.scope;
    if (spec.at) return { scopeLabel: `${spec.at.path} @ ${revisionText(spec.at.rev, s.vcs)}`, scopeIcon: "history" };
    const word = s.kind === "workingCopy" ? "Working copy" : s.kind === "folder" ? "Folder" : "File";
    return { scopeLabel: `${word}: ${scopeName(s)}`, scopeIcon: s.kind === "workingCopy" ? "repo" : s.kind === "folder" ? "folder" : "file" };
  };

  /** git log options for a spec ("Only this author" passes git the "<email>"). */
  const gitQuery = (spec: HistorySpec): LogQuery => ({
    kind: spec.scope.kind === "file" ? "file" : spec.scope.kind === "folder" ? "dir" : "all",
    ...(spec.filters.author ? { author: spec.filters.author.text } : {}),
    ...(spec.filters.message ? { message: spec.filters.message } : {}),
    ...(spec.filters.text ? { text: spec.filters.text } : {}),
    ...(spec.filters.dates ? { dates: spec.filters.dates } : {}),
    ...(spec.filters.revision ? { revision: spec.filters.revision } : {}),
    ...(spec.filters.lines?.range ? { lines: spec.filters.lines.range } : {}),
  });

  /** A line filter whose lines are all uncommitted has no history to ask for. */
  const nothingCommitted = (spec: HistorySpec) => spec.filters.lines !== undefined && spec.filters.lines.range === undefined;

  const showGit = async (spec: HistorySpec, stale: () => boolean) => {
    const s = spec.scope;
    // The chosen branch may contain directories absent from the checkout.
    const { repo, prefix } = await openRepo(s.kind === "file" ? s.root : s.path);
    if (stale()) return;
    const relPath = spec.at?.path ??
      (s.kind === "file" ? scopePath(s) : s.kind === "workingCopy" ? "" : prefix.replace(/\/+$/, ""));
    const ref = spec.at?.rev ?? refByRoot.get(repo.root) ?? "HEAD";
    const cur = history.current;
    if (cur && sameSpec(cur.spec, spec) && cur.source instanceof GitSource && cur.source.ref === ref && !nothingCommitted(spec)) return;
    const file = vscode.Uri.file(s.path);
    const source = nothingCommitted(spec)
      ? new EmptySource("git", repo.root, `git:empty:${specKey(spec)}`)
      : gitSource(spec, repo, relPath, ref, gitQuery(spec));
    const target: Target = { file, source, description: describe(spec, ref), held: heldRows(spec), spec };
    history.setTarget(target);
    void updateCanFetch(target);
    void updateFetchNote(target);
  };

  /** `file`: the editor's file, when this follows it (its own messages then name it). */
  const showSvn = async (spec: HistorySpec, stale: () => boolean) => {
    const s = spec.scope;
    const where = vscode.Uri.file(s.path);
    if (spec.at) {
      // No working-copy lookup: this path can be on another branch or deleted since.
      if (!spec.at.remote) throw new Error("Missing SVN repository URL.");
      const info = await dav.options(spec.at.remote);
      if (stale()) return;
      const source = svnSource(spec, info, s.root, spec.at.path, Number(spec.at.rev));
      history.setTarget({ file: where, source, description: describe(spec), held: heldRows(spec), spec });
      return;
    }
    const what = s.kind === "file" ? "file" : "folder";
    let repo: SvnRepo;
    let node;
    try {
      const marker = await resolver.forDir(s.kind === "file" ? path.dirname(s.path) : s.path);
      if (!marker || marker.kind !== "svn") throw new Error(`${s.path} isn't in an SVN working copy.`);
      repo = await svnRepo(marker.dir);
      node = s.kind === "file" ? await repo.node(s.path) : await repo.dirNode(s.path);
    } catch (e) {
      if (!stale()) history.showMessage(describeError(e), where);
      return;
    }
    if (stale()) return;
    if (!node) {
      history.showMessage(`svn doesn't track this ${what} (unversioned or ignored).`, where);
      return;
    }
    if (node.schedule === "added") {
      history.showMessage(`This ${what} is scheduled for addition, so it has no history yet.`, where);
      return;
    }
    if (!node.reposRoot || node.reposPath === undefined || node.revision === undefined) {
      history.showMessage(`svn's metadata for this ${what} has no repository URL or revision; the working copy may be damaged (svn cleanup can help).`, where);
      return;
    }
    // History starts at the BASE revision, like `svn log` on a working-copy path.
    const cur = history.current;
    if (
      cur &&
      sameSpec(cur.spec, spec) &&
      cur.source instanceof SvnSource &&
      cur.source.peg === node.revision &&
      cur.source.reposPath === node.reposPath
    ) {
      return;
    }
    const mapping = mapRepoUrl(node.reposRoot, config().get<Record<string, string>>("svn.urlMap"));
    if (mapping.kind === "http" && mapping.mapped) log.info(`${node.reposRoot} mapped to ${mapping.url} (stitch.svn.urlMap)`);
    if (mapping.kind === "needsMapping") {
      log.info(`${node.reposRoot}: no stitch.svn.urlMap entry, so no history`);
      history.showAction(
        `Add a URL mapping for ${mapping.url} to see history (click to open settings)`,
        { command: "workbench.action.openSettings", title: "Open Settings", arguments: ["stitch.svn.urlMap"] },
        where
      );
      return;
    }
    if (mapping.kind === "unsupported") {
      history.showMessage(mapping.reason, where);
      return;
    }
    history.showMessage("Contacting the SVN server…", where);
    try {
      const info = await dav.options(mapping.url);
      if (stale()) return; // the user moved on meanwhile
      if (node.uuid && info.uuid !== node.uuid) {
        log.warn(`${mapping.url} has repository UUID ${info.uuid}; the working copy at ${repo.root} has ${node.uuid}`);
        history.showMessage(
          mapping.mapped
            ? `The URL mapping for ${node.reposRoot} points at a different repository (${mapping.url} has UUID ${info.uuid}, the working copy has ${node.uuid}).`
            : `${mapping.url} is a different repository than this working copy's (UUID ${info.uuid}, expected ${node.uuid}).`,
          where
        );
        return;
      }
      const source = nothingCommitted(spec)
        ? new EmptySource("svn", repo.root, `svn:empty:${specKey(spec)}`)
        : svnSource(spec, info, repo.root, node.reposPath, node.revision);
      history.setTarget({ file: where, source, description: describe(spec), held: heldRows(spec), spec });
    } catch (e) {
      if (!stale()) history.showMessage(describeError(e), where);
    }
  };

  /** Points the view at a spec (the caller has set `held`). */
  const show = async (spec: HistorySpec, stale: () => boolean) => {
    setKind(spec.scope.vcs);
    try {
      await (spec.scope.vcs === "git" ? showGit(spec, stale) : showSvn(spec, stale));
    } catch (e) {
      if (!stale()) history.showMessage(describeError(e), vscode.Uri.file(spec.scope.path));
    }
    updateOutside();
  };

  /** Counts `follow` calls: a slow lookup for a file the user already left must not overwrite the newer one's state. */
  let followSeq = 0;
  /**
   * Counts what points the view somewhere (following, or a held spec): only the latest
   * may set it. Separate from followSeq, so switching files while a held view loads
   * (which doesn't change the view) doesn't cancel that load.
   */
  let viewSeq = 0;
  const nextViewStale = () => {
    const seq = ++viewSeq;
    return () => seq !== viewSeq;
  };
  /** The file the last `follow` was for: what Refresh and settings changes reload, whatever editor has focus then. */
  let lastFollowed: vscode.Uri | undefined;

  /** Held: offers "Show history of <file> instead" while the editor's file is outside what the view shows. */
  const updateOutside = () => {
    const file = lastFollowed;
    history.setOutside(held && file && (held.at || !scopeContains(held.scope, file.fsPath)) ? file : undefined);
  };

  /**
   * The editor switched to `file`. Open Changes and the modified flag always follow
   * it; the history view only while it isn't held.
   */
  /**
   * Shows the editor's file. `record` (a switch of editors): the view it replaces becomes a
   * Back step. Reloads, Clear and Back/Forward themselves don't record.
   */
  const follow = async (file: vscode.Uri, record = false) => {
    if (file.scheme !== "file") return;
    const seq = ++followSeq;
    const editorStale = () => seq !== followSeq;
    let stale = editorStale;
    lastFollowed = file;
    const marker = await resolver.forFile(file.fsPath);
    if (stale()) return;
    // The editor menu names the VCS ("Stitch: Show SVN History"); "none" hides the entry.
    void vscode.commands.executeCommand("setContext", "stitch.editorKind", marker?.kind ?? "none");
    let svnLookup: { repo?: SvnRepo; node?: SvnNode; error?: unknown } = {};
    if (marker?.kind === "svn") {
      try {
        const repo = await svnRepo(marker.dir);
        quickDiff.ensure(repo.root);
        svnLookup = { repo, node: await repo.node(file.fsPath) };
      } catch (e) {
        svnLookup = { error: e };
      }
      if (stale()) return;
    }
    svnCurrent = svnLookup.repo && svnLookup.node ? { file, repo: svnLookup.repo } : undefined;
    if (svnCurrent) void updateSvnModified();
    else setSvnModified(false);

    // Before a line filter is released below: Back returns to it.
    const from = currentLocation();
    const step = (spec?: HistorySpec) => {
      if (!record || stale()) return;
      navigation.visit(from, location(spec));
      updateNavigation();
    };
    if (held) {
      if (!releasedBy(held, file.fsPath)) {
        updateOutside();
        return;
      }
      // Another file: a line filter ends, like Clear, and the view follows this file.
      setHeld(undefined);
      history.setOutside(undefined);
    }
    // From here on this sets the view: a held spec chosen meanwhile wins.
    const viewStale = nextViewStale();
    stale = () => editorStale() || viewStale();
    if (!marker) {
      setKind(undefined);
      step();
      history.showMessage("This file isn't under version control.", file);
      return;
    }
    setKind(marker.kind);
    try {
      if (marker.kind === "svn") {
        if (svnLookup.error !== undefined) throw svnLookup.error;
        const repo = svnLookup.repo!;
        if (followMode() === "file" && !svnLookup.node) {
          step();
          history.showMessage("svn doesn't track this file (unversioned or ignored).", file);
          return;
        }
        const spec = normalSpec(file.fsPath, "svn", repo.root, followMode());
        step(spec);
        await show(spec, stale);
        return;
      }
      const { repo } = await openRepo(path.dirname(file.fsPath));
      if (stale()) return;
      const spec = normalSpec(file.fsPath, "git", repo.root, followMode());
      step(spec);
      await show(spec, stale);
    } catch (e) {
      if (stale()) return;
      step();
      history.showMessage(describeError(e), file);
    }
  };

  const navigation = new HistoryNavigation<vscode.Command>();
  const updateNavigation = () => {
    void vscode.commands.executeCommand("setContext", "stitch.canBack", navigation.canBack);
    void vscode.commands.executeCommand("setContext", "stitch.canForward", navigation.canForward);
  };
  const location = (spec?: HistorySpec, uncommitted?: vscode.Command): Location<vscode.Command> => ({
    spec,
    uncommitted,
    ref: spec?.scope.vcs === "git" && !spec.at ? refByRoot.get(spec.scope.root) ?? "HEAD" : undefined,
  });
  /**
   * What the view shows now, as a place to come back to. A view that didn't load (an error
   * or other message instead of history, or still loading) isn't one: Back and Forward skip it.
   */
  const currentLocation = () => {
    const t = history.current;
    const loaded = t?.spec && !history.failed && (!held || sameSpec(t.spec, held));
    return location(loaded ? t.spec : undefined, loaded ? heldUncommitted : undefined);
  };

  /** A plain history of the editor's own file is never held. Clear resumes following it. */
  const apply = async (spec: HistorySpec | undefined, uncommitted?: vscode.Command, record = true) => {
    const stale = nextViewStale();
    const file = lastFollowed ?? activeFile();
    const normal = file && !spec?.at && !hasFilters(spec?.filters ?? {}) ? await normalFor(file).catch(() => undefined) : undefined;
    if (stale()) return;
    if (record) {
      navigation.visit(currentLocation(), location(spec ?? normal, uncommitted));
      updateNavigation();
    }
    if (!spec || (normal && sameSpec(spec, normal))) {
      setHeld(undefined);
      history.setOutside(undefined);
      if (file) {
        history.showMessage("Loading…", file);
        await follow(file);
      } else {
        history.showMessage("Open a file to see its history.");
      }
      return;
    }
    setHeld(spec, uncommitted);
    void vscode.commands.executeCommand("stitch.history.focus");
    history.showMessage("Loading…", vscode.Uri.file(spec.scope.path));
    await show(spec, stale);
  };

  const navigate = async (direction: "back" | "forward") => {
    const next = navigation.move(direction, currentLocation());
    if (!next) return;
    updateNavigation();
    if (next.spec && next.ref) refByRoot.set(next.spec.scope.root, next.ref);
    await apply(next.spec, next.uncommitted, false);
  };

  const activeFile = () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri?.scheme === "file" ? uri : undefined;
  };

  const followActive = (record = false) => {
    const file = activeFile();
    // Keep the current history while a diff, output panel or similar has focus.
    if (file) void follow(file, record);
  };

  /**
   * Shows again what the view should show: the held spec, or the last followed file.
   * Not the active editor: after a click on a history row that's a stitch: diff, and
   * in the Settings UI there's none at all.
   */
  const followLast = () => {
    if (held) void apply(held, heldUncommitted, false);
    else if (lastFollowed) void follow(lastFollowed);
    else followActive();
  };

  /** After the caches were dropped: looks the file (or the held view) up again from scratch. */
  const reloadFollowed = () => {
    if (held) {
      history.showMessage("Reloading…", vscode.Uri.file(held.scope.path));
      void apply(held, heldUncommitted, false);
      return;
    }
    if (!lastFollowed) return followActive(); // nothing shown yet: keep the view's current text
    history.showMessage("Reloading…", lastFollowed);
    void follow(lastFollowed);
  };

  /** svn: reloads the history if the server has new revisions. Asks at most once per file per interval. */
  const refreshIfServerMoved = async () => {
    const t = history.current;
    if (!t || !(t.source instanceof SvnSource)) return;
    if ((await t.source.needsReload()) && history.current === t) history.reload();
  };

  /**
   * git: reloads the history only if the starting ref or its upstream moved (a commit,
   * pull, checkout, or a fetch by VS Code's Git extension or a terminal).
   */
  const refreshIfMoved = async () => {
    const t = history.current;
    if (!t || t.spec?.at || !(t.source instanceof GitSource)) return;
    void updateFetchNote(t); // time passes, and something else may have fetched
    if ((await t.source.moved().catch(() => false)) && history.current === t) history.reload();
  };

  const commitArg = (node: Node | undefined): CommitNode | undefined => (node?.type === "commit" ? node : undefined);

  /**
   * stitch: URI for a side of the current history. SVN keywords are expanded only
   * when comparing with (or standing in for) the working file; between revisions
   * they'd mark every $Rev$ line as changed.
   */
  const uriFor = (t: Target, side: Side, keywords = false, props = false) =>
    t.source instanceof SvnSource
      ? sideUri(
          "svn",
          t.source.root,
          side,
          { remote: t.source.info.rootUrl, keywords, props },
          // "a.ts (properties)": its own tab, and no language mode taken from the file's extension.
          svnDisplayPath(t.source.root, t.file.fsPath, t.source.reposPath, side.path) + (props ? PROPS_SUFFIX : "")
        )
      : sideUri("git", t.source.root, side);

  /** A diff of a file's properties (svn) between two sides of a commit. */
  const diffProps = async (t: Target, c: Commit, left: Side, right: Side) => {
    const leftName = left.kind === "rev" ? `r${left.rev}` : "(none)";
    const rightName = right.kind === "rev" ? c.shortRev : "(deleted)";
    await vscode.commands.executeCommand(
      "vscode.diff",
      uriFor(t, left, false, true),
      uriFor(t, right, false, true),
      `${path.posix.basename(right.path)} properties (${leftName} ↔ ${rightName})`,
      { preview: true }
    );
  };

  const revName = (t: Target, rev: string) => (t.source.vcs === "svn" ? `r${rev}` : rev.slice(0, 7));

  // ---- scope and filters: Show History, the filter menu, Clear ---------------

  /** The workspace's repositories, scanned when first needed (never at startup); Refresh and folder changes scan again. */
  let workspaceRepos: Promise<{ vcs: Marker["kind"]; root: string }[]> | undefined;
  /** Opens each marker's repository and drops duplicates (svn ≤ 1.6 has a marker in every folder). */
  const reposOf = async (markers: Marker[]) => {
    const roots = await Promise.all(markers.map((m) => rootOf(m).catch(() => m.dir)));
    const seen = new Set<string>();
    const out: { vcs: Marker["kind"]; root: string }[] = [];
    markers.forEach((m, i) => {
      if (seen.has(roots[i])) return;
      seen.add(roots[i]);
      out.push({ vcs: m.kind, root: roots[i] });
    });
    return out;
  };
  const scanWorkspace = () => {
    workspaceRepos ??= (async () => {
      const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
      const start = Date.now();
      const repos = await reposOf(await findRepositories(folders, resolver));
      log.info(`found ${repos.length} repositories in ${folders.length} workspace folders in ${Date.now() - start} ms`);
      return repos;
    })();
    return workspaceRepos;
  };

  const wcScope = (vcs: Marker["kind"], root: string): Scope => ({ kind: "workingCopy", vcs, root, path: root });

  /**
   * A line filter from an editor selection: the lines mapped onto the committed
   * file (SVN BASE, or the git starting ref), and whether any of them are uncommitted.
   */
  const lineFilter = async (
    doc: vscode.TextDocument,
    sel: vscode.Selection,
    scope: Scope
  ): Promise<{ lines: NonNullable<Filters["lines"]>; uncommitted?: vscode.Command } | string> => {
    // A selection that ends at the start of a line doesn't include that line.
    const last = sel.end.character === 0 && sel.end.line > sel.start.line ? sel.end.line - 1 : sel.end.line;
    // The empty "line" after a final line break (Ctrl+End, a click below the text) is the last line.
    const lineCount = textLines(doc.getText()).length;
    if (lineCount === 0) return "This file is empty.";
    const editor = { start: Math.min(sel.start.line + 1, lineCount), end: Math.min(last + 1, lineCount) };
    const file = doc.uri;
    const name = path.basename(file.fsPath);
    let committed: Uint8Array;
    let left: vscode.Uri;
    let leftName: string;
    if (scope.vcs === "svn") {
      const base = await svnBaseUri(file);
      if (!base) return "svn doesn't track this file.";
      if (base.node.schedule === "added") return "This file is scheduled for addition, so it has no history yet.";
      left = base.uri;
      leftName = `BASE r${base.node.revision}`;
      committed = await vscode.workspace.fs.readFile(left);
    } else {
      const { repo, prefix } = await openRepo(path.dirname(file.fsPath));
      const ref = refByRoot.get(repo.root) ?? "HEAD";
      const rel = GitRepo.relPath(prefix, name);
      const hash = await repo.resolve(ref);
      left = sideUri("git", repo.root, { kind: "rev", rev: hash, path: rel });
      leftName = ref;
      try {
        committed = await repo.show(hash, rel);
      } catch {
        return `${name} isn't committed at ${ref} yet, so it has no history.`;
      }
    }
    const text = decodeText(committed);
    if (text === undefined) return "This file is binary, so it has no lines to follow.";
    const m = mapRange(doc.getText(), text, editor);
    return {
      lines: { range: m.range, editor, uncommitted: m.changed },
      uncommitted: m.changed ? { command: "vscode.diff", title: "Open Changes", arguments: [left, file, `${name} (${leftName} ↔ Working)`] } : undefined,
    };
  };

  /** Show History on a folder: its history, or for a folder holding repositories, one of theirs. */
  const showFolder = async (dir: vscode.Uri) => {
    const marker = await resolver.forDir(dir.fsPath);
    if (marker) {
      await apply({ scope: folderScope(marker.kind, await rootOf(marker), dir.fsPath), filters: {} });
      return;
    }
    const repos = await reposOf(await childRepositories(dir.fsPath));
    if (repos.length === 0) {
      void vscode.window.showInformationMessage(`${path.basename(dir.fsPath)} isn't in a git or SVN repository and has none in it.`);
      return;
    }
    let pick = repos[0];
    if (repos.length > 1) {
      const chosen = await vscode.window.showQuickPick(
        repos.map((r) => ({ label: `$(repo) ${path.basename(r.root)}`, description: r.vcs, detail: r.root, repo: r })),
        { title: `Repositories in ${path.basename(dir.fsPath)}`, placeHolder: "Show the history of…" }
      );
      if (!chosen) return;
      pick = chosen.repo;
    }
    await apply({ scope: wcScope(pick.vcs, pick.root), filters: {} });
  };

  type MenuItem = vscode.QuickPickItem & { run?: () => unknown; scope?: Scope };

  /**
   * The filter menu with no file to start from (no editor, or one outside version control):
   * the workspace folders under git or SVN, then the other working copies found in the workspace.
   */
  const rootMenu = async () => {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file");
    const roots: Scope[] = [];
    for (const f of folders) {
      const marker = await resolver.forDir(f.uri.fsPath).catch(() => undefined);
      if (marker) roots.push(folderScope(marker.kind, await rootOf(marker).catch(() => marker.dir), f.uri.fsPath));
    }
    const item = (s: Scope, detail?: string): MenuItem => ({
      label: `$(${s.kind === "workingCopy" ? "repo" : "folder"}) ${path.basename(s.path) || s.path}`,
      description: detail ?? `${s.vcs} · ${s.path}`,
      scope: s,
      run: () => apply({ scope: s, filters: {} }),
    });
    const sep = (label: string): MenuItem => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const head: MenuItem[] = roots.length ? [sep("Workspace folders"), ...roots.map((s) => item(s))] : [];

    const qp = vscode.window.createQuickPick<MenuItem>();
    qp.title = "Stitch History: scope";
    qp.placeholder = "Show the history of…";
    qp.matchOnDescription = true;
    qp.items = head;
    qp.busy = true;
    let done = false;
    void scanWorkspace()
      .then((repos) => {
        if (done) return;
        const others = repos.filter((r) => !roots.some((s) => s.kind === "workingCopy" && samePath(s.root, r.root)));
        qp.items = [...head, ...(others.length ? [sep("Working copies in the workspace"), ...others.map((r) => item(wcScope(r.vcs, r.root)))] : [])];
        if (qp.items.length === 0) {
          done = true;
          qp.hide();
          void vscode.window.showInformationMessage("There's no git or SVN working copy in this workspace.");
        }
      })
      .catch((e) => log.warn(`scanning the workspace for repositories: ${describeError(e)}`))
      .finally(() => {
        if (!done) qp.busy = false;
      });
    qp.onDidAccept(() => {
      const picked = qp.activeItems[0];
      if (!picked?.run) return;
      done = true;
      qp.hide();
      void picked.run();
    });
    qp.onDidHide(() => {
      done = true;
      qp.dispose();
    });
    qp.show();
  };

  /** The filter menu: Clear, the scopes around the editor's file, other working copies and filters. */
  const filterMenu = async () => {
    const cur = history.current?.spec ?? held ?? (lastFollowed ? await normalFor(lastFollowed).catch(() => undefined) : undefined);
    if (!cur) {
      await rootMenu();
      return;
    }
    const filters = cur.filters;
    // Scopes around the editor's file; the view's own scope is added if it isn't one of them.
    const anchor = lastFollowed ? await normalFor(lastFollowed).catch(() => undefined) : undefined;
    const scopes = anchor ? scopesFor(lastFollowed!.fsPath, anchor.scope.vcs, anchor.scope.root) : [];
    const key = (s: Scope) => `${s.kind}|${s.vcs}|${s.root}|${s.path}`;
    if (!scopes.some((s) => key(s) === key(cur.scope))) scopes.unshift(cur.scope);
    const curIndex = scopes.findIndex((s) => key(s) === key(cur.scope));

    /** Author, message and dates stay. Content searches apply only to the same file. */
    // "Only This Author" matches exactly what that VCS records (git: the email; svn: the name),
    // so in a working copy of the other kind it becomes a match on the name.
    const authorFor = (scope: Scope): Filters["author"] =>
      filters.author?.exact && scope.vcs !== cur.scope.vcs
        ? { text: filters.author.label ?? filters.author.text, label: filters.author.label }
        : filters.author;
    const keep = (scope: Scope): Filters => ({
      ...(filters.author ? { author: authorFor(scope) } : {}),
      ...(filters.message ? { message: filters.message } : {}),
      ...(filters.dates ? { dates: filters.dates } : {}),
      // A revision filter always covers the whole working copy, so a narrower scope drops it.
      ...(filters.revision && scope.kind === "workingCopy" && scope.vcs === cur.scope.vcs && samePath(scope.root, cur.scope.root)
        ? { revision: filters.revision }
        : {}),
      ...(filters.lines && scope.kind === "file" && scope.path === cur.scope.path ? { lines: filters.lines } : {}),
      ...(filters.text && key(scope) === key(cur.scope) ? { text: filters.text } : {}),
    });
    const icons = { file: "file", folder: "folder", workingCopy: "repo" } as const;
    const scopeItem = (s: Scope, i: number): MenuItem => ({
      label: `$(${i === curIndex ? "check" : icons[s.kind]}) ${s.kind === "workingCopy" ? `Working copy (${scopeName(s)})` : scopeName(s)}`,
      description: s.kind === "file" ? "file" : s.kind === "folder" ? "folder" : s.vcs,
      scope: s,
      run: () => apply({ scope: s, filters: keep(s), at: i === curIndex ? cur.at : undefined }, heldUncommitted),
    });
    const sep = (label: string): MenuItem => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const input = async (title: string, value: string | undefined, prompt: string, validateInput?: (v: string) => string | undefined) =>
      vscode.window.showInputBox({ title, value, prompt, placeHolder: "Empty removes this filter", validateInput });
    const svn = cur.scope.vcs === "svn";
    const head: MenuItem[] = [];
    if (held) head.push({ label: "$(clear-all) Clear filters", description: "follow the editor again", run: () => apply(undefined) });
    head.push(sep("Scope"), ...scopes.map(scopeItem));
    const tail: MenuItem[] = [
      sep("Filter"),
      {
        label: "$(person) Author…",
        description: filters.author ? (filters.author.label ?? filters.author.text) : undefined,
        run: async () => {
          const text = await input("Filter by author", filters.author?.label ?? filters.author?.text, "Part of the author's name (or, on git, email). Any case.");
          if (text === undefined) return;
          const { author: _drop, ...rest } = filters;
          void apply({ ...cur, filters: text.trim() ? { ...rest, author: { text: text.trim() } } : rest }, heldUncommitted);
        },
      },
      {
        label: "$(comment) Message…",
        description: filters.message,
        run: async () => {
          const text = await input("Filter by message", filters.message, "Part of the commit message. Any case.");
          if (text === undefined) return;
          const { message: _drop, ...rest } = filters;
          void apply({ ...cur, filters: text.trim() ? { ...rest, message: text.trim() } : rest }, heldUncommitted);
        },
      },
      {
        label: "$(calendar) Date range…",
        description: filters.dates && dateRangeText(filters.dates),
        run: async () => {
          const value = await input(
            "Filter by date",
            filters.dates && dateRangeText(filters.dates),
            "YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD. Both days included, local time. Either end can be blank.",
            (v) => !v.trim() || parseDateRange(v) ? undefined : "Enter a valid day or range, earliest day first. Example: 2026-01-01..2026-03-31"
          );
          if (value === undefined) return;
          const dates = parseDateRange(value);
          if (value.trim() && !dates) return;
          void apply({ ...cur, filters: { ...filters, dates } }, heldUncommitted);
        },
      },
      {
        label: svn ? "$(git-commit) Revision…" : "$(git-commit) Commit…",
        description: filters.revision ? revisionText(filters.revision, cur.scope.vcs) : undefined,
        run: async () => {
          const text = await input(
            svn ? "Filter by revision" : "Filter by commit",
            filters.revision && (svn ? `r${filters.revision}` : filters.revision),
            svn
              ? "A revision number, like 1234 or r1234. Searches the whole working copy."
              : "A commit hash, or its first 4 or more digits. Searches the whole repository.",
            (v) =>
              !v.trim() || parseRevision(v, cur.scope.vcs)
                ? undefined
                : svn
                  ? "A revision number, like 1234 or r1234"
                  : "A commit hash: 4 to 40 hex digits"
          );
          if (text === undefined) return;
          const revision = parseRevision(text, cur.scope.vcs);
          if (text.trim() && !revision) return;
          // Widens to the whole working copy (see withRevision).
          void apply(withRevision(cur, revision), heldUncommitted);
        },
      },
    ];
    if (cur.scope.kind === "file") {
      tail.push({
        label: "$(search) Text added or removed…",
        description: filters.text ?? (filters.lines ? "Replaces the line filter" : undefined),
        run: async () => {
          const text = await input(
            "Filter by text added or removed",
            filters.text,
            "Find changes in the number of occurrences anywhere in this file. Case and spaces matter.",
            (v) => /[\r\n\0]/.test(v) ? "Enter a single line of text." : undefined
          );
          if (text === undefined || (!text && !filters.text)) return;
          const { lines: _lines, text: _text, ...rest } = filters;
          void apply({ ...cur, filters: text ? { ...rest, text } : rest });
        },
      });
    }

    const qp = vscode.window.createQuickPick<MenuItem>();
    qp.title = "Stitch History: scope and filters";
    qp.placeholder = "Pick what the history shows";
    qp.matchOnDescription = true;
    qp.items = [...head, ...tail];
    // Enter widens one step: the next scope after the current one is preselected.
    const wider = qp.items.find((i) => i.scope && key(i.scope) === key(scopes[Math.min(curIndex + 1, scopes.length - 1)]));
    if (wider) qp.activeItems = [wider];
    qp.busy = true;
    let done = false;
    // Other working copies are added when the scan is done, so a slow drive doesn't hold up the menu.
    void scanWorkspace()
      .then((repos) => {
        if (done) return;
        const skip = new Set([anchor?.scope.root, cur.scope.root, ...scopes.map((s) => s.root)]);
        const others = repos.filter((r) => !skip.has(r.root));
        if (others.length) {
          const active = qp.activeItems;
          qp.items = [
            ...head,
            sep("Other working copies"),
            ...others.map(
              (r): MenuItem => ({
                label: `$(repo) ${path.basename(r.root)}`,
                description: `${r.vcs} · ${r.root}`,
                scope: wcScope(r.vcs, r.root),
                // Author, message and dates stay across working copies.
                run: () => apply({ scope: wcScope(r.vcs, r.root), filters: keep(wcScope(r.vcs, r.root)) }),
              })
            ),
            ...tail,
          ];
          qp.activeItems = active.filter((a) => qp.items.includes(a));
        }
      })
      .catch((e) => log.warn(`scanning the workspace for repositories: ${describeError(e)}`))
      .finally(() => {
        if (!done) qp.busy = false;
      });
    qp.onDidAccept(() => {
      const item = qp.activeItems[0];
      done = true;
      qp.hide();
      void item?.run?.();
    });
    qp.onDidHide(() => {
      done = true;
      qp.dispose();
    });
    qp.show();
  };

  /** A commit's files as one multi-diff editor: the files under the view's folder, or (`all`) the whole commit. */
  /** Why a commit has no files to show: none (in this folder), and which folders' properties changed instead. */
  const noFilesMessage = (t: Target, c: Commit, scoped: boolean) => {
    const dirs = scoped ? scopedPropDirs(c) : c.propDirs ?? [];
    const where = scoped ? " in this folder" : "";
    if (dirs.length === 0) return `${revName(t, c.rev)} changed no files${where}.`;
    const names = dirs.map((d) => (d === "" ? "/" : d)).join(", ");
    return (
      `${revName(t, c.rev)} changed no files${where}, only the properties of ${dirs.length === 1 ? "the folder" : "the folders"} ${names}` +
      " (svn:mergeinfo, svn:ignore, …). Stitch can only show the properties of files, not of folders."
    );
  };

  const openCommit = async (c: Commit, all = false) => {
    const t = history.current;
    if (!t) return;
    if (!c.files && t.source.files) {
      try {
        await t.source.files([c]);
      } catch (e) {
        void vscode.window.showWarningMessage(describeError(e));
        return;
      }
    }
    const scoped = !all && !!t.source.scoped;
    const files: ChangedFile[] = scoped ? scopedFiles(c).inside : c.files ?? [];
    if (files.length === 0) {
      void vscode.window.showInformationMessage(noFilesMessage(t, c, scoped));
      return;
    }
    // Each file's text diff, and (svn) its property diff when the commit changed its
    // properties; only that one when its text stayed the same.
    const resources = files.flatMap((f) => {
      const { left, right } = fileDiff(c, f);
      const label = (right.kind === "rev" ? uriFor(t, right) : uriFor(t, left)).with({ scheme: "file", query: "" });
      const entries: vscode.Uri[][] = [];
      if (f.props !== "only") entries.push([label, uriFor(t, left), uriFor(t, right)]);
      if (f.props) entries.push([label.with({ path: label.path + PROPS_SUFFIX }), uriFor(t, left, false, true), uriFor(t, right, false, true)]);
      return entries;
    });
    const more = c.filesTotal && all ? ` (first ${files.length} of ${c.filesTotal} files)` : "";
    await vscode.commands.executeCommand("vscode.changes", `${c.shortRev}: ${c.subject}${more}`, resources);
  };

  /** The working-copy separator: everything incoming in one diff (one file) or one multi-diff editor (a folder or working copy). */
  const compareIncoming = async () => {
    const t = history.current;
    if (!t?.source.compareIncoming) return;
    let cmp;
    try {
      cmp = await vscode.window.withProgress(
        { location: { viewId: "stitch.history" }, title: "Finding incoming changes…" },
        () => t.source.compareIncoming!()
      );
    } catch (e) {
      if (!isCancelled(e)) void vscode.window.showWarningMessage(describeError(e));
      return;
    }
    if (history.current !== t) return;
    const what = t.source.scoped ? "this folder" : path.basename(t.file.fsPath);
    if (!cmp) {
      void vscode.window.showInformationMessage(`There is no upstream to compare ${what} with.`);
      return;
    }
    const range = `${cmp.baseName} ↔ ${cmp.tipName}`;
    if (cmp.changes.length === 0) {
      void vscode.window.showInformationMessage(`No incoming changes to ${what} (${range}).`);
      return;
    }
    if (cmp.partial) void vscode.window.showWarningMessage(cmp.partial);
    if (!t.source.scoped && cmp.changes.length === 1) {
      const { left, right } = cmp.changes[0];
      await vscode.commands.executeCommand(
        "vscode.diff",
        uriFor(t, left),
        uriFor(t, right),
        `${path.posix.basename(right.path)} (incoming: ${range})`,
        { preview: true }
      );
      return;
    }
    const resources = cmp.changes.map(({ left, right }) => {
      const label = right.kind === "rev" ? uriFor(t, right) : uriFor(t, left);
      return [label.with({ scheme: "file", query: "" }), uriFor(t, left), uriFor(t, right)];
    });
    await vscode.commands.executeCommand("vscode.changes", `Incoming changes (${range})`, resources);
  };

  /** Copy Diff on a folder or repository history's commit: the whole commit, every file it changed. */
  const copyCommitDiff = async (t: Target, c: Commit, read: (side: Side, props?: boolean) => Promise<SideText>) => {
    try {
      const text = await vscode.window.withProgress(
        { location: { viewId: "stitch.history" }, title: "Copying diff…" },
        async () => {
          if (!c.files && t.source.files) await t.source.files([c]);
          const files = [...(c.files ?? [])].sort((a, b) => a.path.localeCompare(b.path));
          // A few files at a time: each is two reads, over HTTP for svn.
          const out: { left: SideText; right: SideText }[] = new Array(files.length);
          let next = 0;
          const worker = async () => {
            while (next < files.length) {
              const i = next++;
              const { left, right } = fileDiff(c, files[i]);
              const props = !!files[i].props;
              const [l, r] = await Promise.all([read(left, props), read(right, props)]);
              out[i] = { left: l, right: r };
            }
          };
          await Promise.all(Array.from({ length: Math.min(6, files.length) }, worker));
          const omitted = Math.max(0, (c.filesTotal ?? files.length) - files.length);
          const folderProps = c.propDirs;
          return { text: formatCommitDiff({ vcs: t.source.vcs, commit: c, files: out, omitted, folderProps }), count: files.length };
        }
      );
      if (text.count === 0) {
        void vscode.window.showInformationMessage(noFilesMessage(t, c, false));
        return;
      }
      await vscode.env.clipboard.writeText(text.text);
      vscode.window.setStatusBarMessage(
        `Stitch: copied the diff of ${revName(t, c.rev)} (${text.count} file${text.count === 1 ? "" : "s"})`,
        4000
      );
    } catch (e) {
      void vscode.window.showWarningMessage(`Couldn't copy the diff: ${describeError(e)}`);
    }
  };

  /**
   * Show History. `fromEditor` (editor menu, palette): the history of the selected lines, or with
   * nothing selected, of the cursor's line (a right-click puts the cursor on the clicked line).
   * Explorer: a file's or folder's history (or for a folder holding repositories, one of theirs).
   */
  const showHistory = async (arg?: unknown, fromEditor = false) => {
    const editor = vscode.window.activeTextEditor;
    const uri = arg instanceof vscode.Uri ? arg : editor?.document.uri;
    if (!uri || uri.scheme !== "file") {
      void vscode.window.showInformationMessage("Stitch shows history for files on disk.");
      return;
    }
    void vscode.commands.executeCommand("stitch.history.focus");
    try {
      if (((await vscode.workspace.fs.stat(uri)).type & vscode.FileType.Directory) !== 0) {
        await showFolder(uri);
        return;
      }
      const marker = await resolver.forFile(uri.fsPath);
      if (!marker) {
        void vscode.window.showInformationMessage(`${path.basename(uri.fsPath)} isn't under version control.`);
        return;
      }
      const scope: Scope = { kind: "file", vcs: marker.kind, root: await rootOf(marker), path: uri.fsPath };
      // From the editor: the selection's lines, or the cursor's line (an empty selection).
      const sel = fromEditor && editor && editor.document.uri.toString() === uri.toString() ? editor.selection : undefined;
      if (!sel) {
        await apply({ scope, filters: {} });
        return;
      }
      const lf = await lineFilter(editor!.document, sel, scope);
      if (typeof lf === "string") {
        void vscode.window.showInformationMessage(lf);
        return;
      }
      await apply({ scope, filters: { lines: lf.lines } }, lf.uncommitted);
    } catch (e) {
      void vscode.window.showWarningMessage(describeError(e));
    }
  };

  const historyCommands = (): vscode.Disposable[] => [
    vscode.workspace.onDidChangeWorkspaceFolders(() => (workspaceRepos = undefined)),

    // Editor: the file's history, or with a selection, the history of those lines.
    // Explorer: a file's or folder's history (or for a folder holding repositories, one of theirs).
    // The Explorer passes the clicked item and the list of selected ones; the editor menu and the palette don't.
    vscode.commands.registerCommand("stitch.showHistory", (arg?: unknown, selected?: unknown) => showHistory(arg, !Array.isArray(selected))),
    // The same, under a title that names the editor file's VCS (the editor menu shows one of the three).
    vscode.commands.registerCommand("stitch.showGitHistory", (arg?: unknown) => showHistory(arg, true)),
    vscode.commands.registerCommand("stitch.showSvnHistory", (arg?: unknown) => showHistory(arg, true)),


    vscode.commands.registerCommand("stitch.back", () => navigate("back")),
    vscode.commands.registerCommand("stitch.forward", () => navigate("forward")),
    vscode.commands.registerCommand("stitch.showFileHistory", async (node?: Node) => {
      const t = history.current;
      if (node?.type !== "file" || !t?.spec) return;
      const { source, spec: { scope } } = t;
      const { commit, file } = node;
      const remote = source instanceof SvnSource ? source.info.rootUrl : undefined;
      let current: { path: string; rev?: string } | undefined;
      try {
        if (file.status !== "D" && source instanceof GitSource) {
          current = await source.repo.currentFile(refByRoot.get(scope.root) ?? "HEAD", file.path);
        } else if (file.status !== "D" && source instanceof SvnSource) {
          const repo = await svnRepo(scope.root);
          const base = (await repo.dirNode(scope.root))?.reposPath;
          // The checkout might start at trunk/ or a subfolder of it.
          const prefix = base ? base + "/" : "";
          const moved = newerSvnPath(file.path, commit.rev, history.loadedCommits);
          for (const p of new Set([moved, file.path])) {
            if (base === undefined || !p.startsWith(prefix)) continue;
            const rel = p.slice(prefix.length);
            if (rel.split(/[\\/]/).includes("..")) continue;
            const local = await repo.wc.node(rel);
            if (local?.reposPath === p && local.revision !== undefined && local.schedule !== "added") {
              current = { path: rel };
              break;
            }
          }
        }
      } catch (e) {
        log.warn(`Resolving current path for ${file.path}: ${describeError(e)}`);
      }
      const spec = changedFileSpec(scope, commit, file, remote, current);
      if (spec && history.current === t) await apply(spec);
    }),
    vscode.commands.registerCommand("stitch.filter", filterMenu),
    vscode.commands.registerCommand("stitch.filterActive", filterMenu),
    vscode.commands.registerCommand("stitch.clear", () => apply(undefined)),

    // A commit row's author, across the working copy (message and dates stay).
    vscode.commands.registerCommand("stitch.onlyAuthor", (node?: Node) => {
      const n = commitArg(node);
      const spec = history.current?.spec;
      if (!n || !spec) return;
      const c = n.commit;
      // git matches "Name <email>": the bracketed email picks out one person exactly.
      const author = spec.scope.vcs === "git" && c.email ? { text: `<${c.email}>`, exact: true, label: c.author } : { text: c.author, exact: true };
      const filters: Filters = { author, message: spec.filters.message, dates: spec.filters.dates };
      void apply({ scope: wcScope(spec.scope.vcs, spec.scope.root), filters });
    }),

    vscode.commands.registerCommand("stitch.openCommit", (c?: Commit, all?: boolean) => {
      if (c && typeof c === "object" && "rev" in c) void openCommit(c, all === true);
    }),

    vscode.commands.registerCommand("stitch.compareIncoming", () => compareIncoming()),

    vscode.commands.registerCommand("stitch.searchFurther", (node: Node) => {
      if (node?.type === "more") void history.loadMore(node);
    }),
  ];

  context.subscriptions.push(
    history,
    quickDiff,
    { dispose: () => clearTimeout(recheckTimer) },
    vscode.workspace.registerFileSystemProvider(SCHEME, fsProvider, { isReadonly: true, isCaseSensitive: true }),

    vscode.window.onDidChangeActiveTextEditor(() => {
      followActive(true); // another file's history is a Back step
      // `svn update` in the integrated terminal leaves the window focused: check BASE on file switches too.
      if (svnByRoot.size) void checkSvnMetadata();
      // Autofetch can move origin/… while the window stays focused: re-check on file switches too.
      void refreshIfMoved();
    }),
    vscode.window.onDidChangeWindowState((s) => {
      if (!s.focused) return;
      // The view shows an error or a message (server was unreachable, git timed out, …): try again.
      if (!history.current) followLast();
      void refreshIfMoved();
      void refreshIfServerMoved();
      void recheckSvn(); // an update may have moved BASE
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (svnCurrent && doc.uri.toString() === svnCurrent.file.toString()) void updateSvnModified();
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      const doc = e.document;
      // A clean file whose text changed was reloaded from disk (or undone back to clean).
      // After `svn update` that's the first sign BASE moved, while the gutter still compares
      // the new text with the old BASE: check now rather than at the next focus or file switch.
      if (!doc.isDirty && e.contentChanges.length && doc.uri.scheme === "file" && svnByRoot.size) {
        void recheckSvn();
        recheckSvnSoon();
        return;
      }
      // Becoming dirty shows Open Changes at once; becoming clean (undo) needs a disk check.
      if (svnCurrent && doc.uri.toString() === svnCurrent.file.toString()) {
        if (doc.isDirty) setSvnModified(true);
        else void updateSvnModified();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("git.autofetch") || e.affectsConfiguration("git.autofetchPeriod")) {
        if (history.current) void updateFetchNote(history.current);
      }
      if (!e.affectsConfiguration("stitch")) return;
      clearRepos();
      // A message may be what the setting fixes (git.path, svn.urlMap): look the file up again.
      // A held view is looked up again too (with another follow setting, it may be the normal view now).
      if (svnCurrent || !history.current || held || e.affectsConfiguration("stitch.history.follow")) reloadFollowed();
      else history.reload();
    }),

    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      if (history.current) void updateCanFetch(history.current);
    }),

    // The one command that writes: `git fetch <upstream remote>` (see gitFetch in src/git/exec.ts).
    vscode.commands.registerCommand("stitch.fetch", async () => {
      const t = history.current;
      if (!t || t.spec?.at || !(t.source instanceof GitSource) || fetching) return;
      const src = t.source;
      if (!vscode.workspace.isTrusted) {
        void vscode.window.showInformationMessage("Stitch fetches only in a trusted workspace.");
        return;
      }
      const why = await fetchBlocked(src.repo);
      if (why) {
        void vscode.window.showInformationMessage(`Stitch doesn't fetch here: ${why}.`);
        return;
      }
      const remote = await src.repo.upstreamRemote(src.ref).catch(() => undefined);
      if (!remote) {
        const branch = await src.repo.branchName(src.ref).catch(() => src.ref);
        void vscode.window.showInformationMessage(
          branch === "HEAD"
            ? "Nothing to fetch: HEAD is detached, so it has no upstream branch."
            : `Nothing to fetch: ${branch} has no upstream branch on a remote.`
        );
        return;
      }
      fetching = true;
      try {
        const before = await src.repo.upstream(src.ref).catch(() => undefined);
        await vscode.window.withProgress(
          { location: { viewId: "stitch.history" }, title: `Fetching ${remote}…` },
          () => gitFetch(gitOptions(), src.repo.root, remote)
        );
        const after = await src.repo.upstream(src.ref).catch(() => undefined);
        vscode.window.setStatusBarMessage(
          after && after.hash !== before?.hash ? `Stitch: fetched ${remote}, ${after.name} moved` : `Stitch: fetched ${remote}, ${after?.name ?? "upstream"} unchanged`,
          5000
        );
        if (history.current === t) {
          // Reload, from git, even if nothing moved: the separator's "fetched …" time changed.
          src.invalidate();
          history.reload();
          void updateFetchNote(t);
        }
      } catch (e) {
        const msg =
          e instanceof GitError && e.kind === "auth"
            ? `Couldn't fetch ${remote}: it needs credentials, and Stitch can't ask for them. Fetch once from a terminal or set up a credential helper or ssh key.`
            : `Couldn't fetch ${remote}: ${describeError(e)}`;
        const choice = await vscode.window.showErrorMessage(msg, "Show Log");
        if (choice) output.show(true);
      } finally {
        fetching = false;
      }
    }),

    vscode.commands.registerCommand("stitch.refresh", () => {
      resolver.clear();
      for (const root of svnByRoot.keys()) fsProvider.baseChanged(root);
      const wasSvn = svnCurrent !== undefined || history.current?.source.vcs === "svn";
      clearRepos();
      workspaceRepos = undefined; // the filter menu scans for repositories again
      const t = history.current;
      if (t && !wasSvn && t.source instanceof GitSource) {
        history.reload(); // clearRepos() made its source forget what it had loaded
        void updateFetchNote(t);
      } else {
        reloadFollowed();
      }
    }),

    vscode.commands.registerCommand("stitch.openChanges", async (uri?: vscode.Uri) => {
      const file = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
      if (!file) return;
      let base;
      try {
        base = await svnBaseUri(file);
      } catch (e) {
        void vscode.window.showWarningMessage(describeError(e));
        return;
      }
      if (!base) {
        void vscode.window.showInformationMessage("svn doesn't track this file.");
        return;
      }
      const name = path.basename(file.fsPath);
      const left = base.node.schedule === "added" ? "(added)" : `BASE r${base.node.revision}`;
      await vscode.commands.executeCommand("vscode.diff", base.uri, file, `${name} (${left} ↔ Working)`);
    }),

    // The quick diff peek's "Revert Change" button (scm/change/title). VS Code passes the
    // editor's URI, every hunk in it, and the index of the one shown. This only edits the
    // editor buffer: nothing is saved, so the file on disk changes only if the user saves,
    // and Undo puts the hunk back.
    vscode.commands.registerCommand("stitch.revertChange", async (uri?: vscode.Uri, changes?: LineChange[], index?: number) => {
      if (!(uri instanceof vscode.Uri) || !Array.isArray(changes) || typeof index !== "number") return;
      const change = changes[index];
      if (!change) return;
      const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
      if (!editor) return;
      let base;
      try {
        base = await svnBaseUri(uri);
      } catch (e) {
        void vscode.window.showWarningMessage(describeError(e));
        return;
      }
      if (!base) return;
      const doc = editor.document;
      const original = await vscode.workspace.openTextDocument(base.uri);
      const r = revertHunk(original.getText(), doc.getText(), change);
      const edit = new vscode.WorkspaceEdit();
      edit.replace(doc.uri, new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end)), r.text);
      await vscode.workspace.applyEdit(edit);
    }),

    vscode.commands.registerCommand("stitch.loadMore", (node: Node) => {
      if (node?.type === "more") void history.loadMore(node);
    }),

    vscode.commands.registerCommand("stitch.diffWithPrevious", async (node?: Node) => {
      const n = commitArg(node);
      const t = history.current;
      if (!n || !t) return;
      const c = n.commit;
      const { left, right } = previousDiff(c);
      // Only the properties changed: the texts would be the same, so show what did change.
      if (c.props === "only") return diffProps(t, c, left, right);
      const leftName = left.kind === "rev" ? (t.source.vcs === "svn" ? `r${left.rev}` : `${c.shortRev}^`) : "(none)";
      const rightName = right.kind === "rev" ? c.shortRev : "(deleted)";
      await vscode.commands.executeCommand(
        "vscode.diff",
        uriFor(t, left),
        uriFor(t, right),
        `${path.posix.basename(c.path)} (${leftName} ↔ ${rightName})`,
        { preview: true }
      );
    }),

    vscode.commands.registerCommand("stitch.diffFile", async (node?: Node) => {
      const t = history.current;
      if (node?.type !== "file" || !t) return;
      const { commit: c, file: f } = node;
      const { left, right } = fileDiff(c, f);
      if (f.props === "only") return diffProps(t, c, left, right);
      const leftName = left.kind === "rev" ? (t.source.vcs === "svn" ? `r${left.rev}` : `${c.shortRev}^`) : "(none)";
      const rightName = right.kind === "rev" ? c.shortRev : "(deleted)";
      await vscode.commands.executeCommand(
        "vscode.diff",
        uriFor(t, left),
        uriFor(t, right),
        `${path.posix.basename(f.path)} (${leftName} ↔ ${rightName})`,
        { preview: true }
      );
    }),

    vscode.commands.registerCommand("stitch.diffProperties", async (node?: Node) => {
      const t = history.current;
      if (!t || (node?.type !== "commit" && node?.type !== "file")) return;
      const { left, right } = node.type === "file" ? fileDiff(node.commit, node.file) : previousDiff(node.commit);
      await diffProps(t, node.commit, left, right);
    }),

    vscode.commands.registerCommand("stitch.diffWithWorking", async (node?: Node) => {
      const n = commitArg(node);
      const t = history.current;
      if (!n || !t || t.spec?.at) return;
      const c = n.commit;
      const side: Side = c.status?.startsWith("D") ? { kind: "empty", path: c.path } : { kind: "rev", rev: c.rev, path: c.path };
      await vscode.commands.executeCommand(
        "vscode.diff",
        uriFor(t, side, true),
        t.file,
        `${path.basename(t.file.fsPath)} (${revName(t, c.rev)} ↔ working file)`,
        { preview: true }
      );
    }),

    vscode.commands.registerCommand("stitch.openRevision", async (node?: Node) => {
      const n = commitArg(node);
      const t = history.current;
      if (!n || !t) return;
      const c = n.commit;
      // For a commit that deleted the file, open the version just before the deletion.
      const side: Side =
        c.status?.startsWith("D") && c.parents[0] && c.oldPath
          ? { kind: "rev", rev: c.parents[0], path: c.oldPath }
          : { kind: "rev", rev: c.rev, path: c.path };
      await vscode.commands.executeCommand("vscode.open", uriFor(t, side, true), { preview: true });
    }),

    // Same action, two labels: "Copy Revision Number" for SVN, "Copy Commit Hash" for git.
    ...["stitch.copyRevision", "stitch.copyCommitHash"].map((id) =>
      vscode.commands.registerCommand(id, async (node?: Node) => {
        const n = commitArg(node);
        if (n) await vscode.env.clipboard.writeText(n.commit.rev);
      }),
    ),

    // Message, author, date and a unified diff: of this one file (not the commit's other files),
    // or on a folder or repository history's commit row, of every file the commit changed.
    vscode.commands.registerCommand("stitch.copyDiff", async (node?: Node) => {
      const t = history.current;
      if (!t || (node?.type !== "commit" && node?.type !== "file")) return;
      const c = node.commit;
      // Through the stitch: file system, so content already shown in a diff comes from its cache.
      // svn properties, when the commit changed them, for the "Property changes on:" section.
      const read = async (side: Side, props = false): Promise<SideText> => {
        const text = side.kind === "empty" ? "" : decodeText(await vscode.workspace.fs.readFile(uriFor(t, side)));
        if (!props || !(t.source instanceof SvnSource)) return { side, text };
        return { side, text, props: side.kind === "rev" ? await t.source.props(side.rev, side.path) : new Map() };
      };
      if (node.type === "commit" && t.source.scoped) {
        await copyCommitDiff(t, c, read);
        return;
      }
      const { left, right } = node.type === "file" ? fileDiff(c, node.file) : previousDiff(c);
      const props = !!(node.type === "file" ? node.file.props : c.props);
      try {
        const text = await vscode.window.withProgress(
          { location: { viewId: "stitch.history" }, title: "Copying diff…" },
          async () => {
            const [l, r] = await Promise.all([read(left, props), read(right, props)]);
            return formatDiff({ vcs: t.source.vcs, commit: c, left: l, right: r });
          }
        );
        await vscode.env.clipboard.writeText(text);
        vscode.window.setStatusBarMessage(`Stitch: copied the diff of ${path.posix.basename(right.path)} at ${revName(t, c.rev)}`, 4000);
      } catch (e) {
        void vscode.window.showWarningMessage(`Couldn't copy the diff: ${describeError(e)}`);
      }
    }),

    vscode.commands.registerCommand("stitch.pickRef", async () => {
      const t = history.current;
      if (!t || t.spec?.at || !(t.source instanceof GitSource)) return;
      const src = t.source;
      let refs;
      try {
        refs = await src.repo.refs();
      } catch (e) {
        void vscode.window.showWarningMessage(describeError(e));
        return;
      }
      const current = refByRoot.get(src.repo.root) ?? "HEAD";
      const item = (label: string, description?: string): vscode.QuickPickItem => ({
        label,
        description: label === current ? "current" : description,
      });
      const sep = (label: string): vscode.QuickPickItem => ({ label, kind: vscode.QuickPickItemKind.Separator });
      const picked = await vscode.window.showQuickPick(
        [
          item("HEAD", "checked-out branch"),
          sep("Branches"),
          ...refs.branches.map((b) => item(b)),
          sep("Remote branches"),
          ...refs.remotes.map((b) => item(b)),
          sep("Tags"),
          ...refs.tags.map((b) => item(b)),
        ],
        { title: "Show history starting from…", placeHolder: "The trunk is the first-parent line of this ref" }
      );
      if (!picked || history.current !== t || picked.label === current) return;
      navigation.visit(currentLocation(), { ...currentLocation(), ref: picked.label });
      updateNavigation();
      refByRoot.set(src.repo.root, picked.label);
      if (t.spec) void show(t.spec, nextViewStale());
    }),

    ...historyCommands()
  );

  followActive();
}

export function deactivate(): Promise<void> {
  return closeWcDb(); // the wc.db reader thread
}
