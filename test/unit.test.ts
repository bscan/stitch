import * as assert from "assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { Commit, fileDiff, previousDiff } from "../src/backend";
import { decodeText, formatCommitDiff, formatDiff, propsSection, propText, unifiedHunks } from "../src/history/patch";
import { applyPropChanges, Props, renderProps } from "../src/svn/props";
import { buildArgv } from "../src/git/exec";
import { parseLog, toCommits } from "../src/git/parse";
import { fetchNote, relativeTime, shortRefs, staleFetchMs } from "../src/history/format";
import { fetchBlockedReason, FetchPolicy, mountFor } from "../src/git/fetchPolicy";
import { Resolver } from "../src/resolver";
import { changedFiles, locate, MAX_FILES, svnDisplayPath, toCommit } from "../src/svn/svnHistory";
import { LogItem } from "../src/svn/dav";
import { lineSegments, revertHunk } from "../src/revertHunk";
import { searchGoesOn, SEARCH_TIME_MS } from "../src/history/source";
import * as zlib from "zlib";
import { parseFileRevs, textsOf } from "../src/svn/dav";
import { applySvndiff, MAX_TEXT, SvndiffError } from "../src/svn/svndiff";
import { PageTexts } from "../src/svn/svnHistory";

const rec = (fields: string[], changes: string[]) => "\x1e" + fields.join("\0") + "\0\0\n" + changes.join("\0") + "\0";

describe("parseLog / toCommits", function () {
  it("parses headers, multi-line bodies, renames and merges without changes", function () {
    const out =
      rec(["h3", "p1 p2", "Ann", "ann@x", "1700000200", "HEAD -> main, tag: v2", "Merge stuff", "line a\nline b\n"], []) +
      rec(["h2", "h1", "Bob", "bob@x", "1700000100", "", "Rename", ""], ["R092", "old/a.txt", "new/a.txt"]) +
      rec(["h1", "", "Cy", "cy@x", "1700000000", "", "Add", ""], ["A", "old/a.txt"]);
    const raws = parseLog(out);
    assert.strictEqual(raws.length, 3);
    assert.deepStrictEqual(raws[0].parents, ["p1", "p2"]);
    assert.deepStrictEqual(raws[0].refs, ["HEAD -> main", "tag: v2"]);
    assert.strictEqual(raws[0].body, "line a\nline b");
    assert.deepStrictEqual(raws[1].changes, [{ status: "R092", oldPath: "old/a.txt", path: "new/a.txt" }]);

    const cs = toCommits(raws, "new/a.txt");
    assert.strictEqual(cs[0].isMerge, true);
    assert.strictEqual(cs[0].path, "new/a.txt"); // merge without name-status keeps the tracked path
    assert.strictEqual(cs[0].oldPath, "new/a.txt");
    assert.strictEqual(cs[1].oldPath, "old/a.txt");
    assert.strictEqual(cs[2].path, "old/a.txt");
    assert.strictEqual(cs[2].oldPath, undefined);
    assert.strictEqual(previousDiff(cs[2]).left.kind, "empty");
    assert.strictEqual(cs[2].date.getTime(), 1700000000 * 1000);
  });

  it("detects pull merges by subject", function () {
    const mk = (subject: string) =>
      toCommits(parseLog(rec(["h", "a b", "x", "x@x", "0", "", subject, ""], [])), "f")[0].isPullMerge;
    assert.strictEqual(mk("Merge branch 'main' of https://host/repo"), true);
    assert.strictEqual(mk("Merge remote-tracking branch 'origin/main'"), true);
    assert.strictEqual(mk("Merge branch 'feature'"), false);
    assert.strictEqual(mk("Merge pull request #42 from x/y"), false);
  });

  it("a deletion has an empty right side", function () {
    const cs = toCommits(parseLog(rec(["h2", "h1", "x", "x@x", "0", "", "rm", ""], ["D", "a.txt"])), "a.txt");
    const { left, right } = previousDiff(cs[0]);
    assert.strictEqual(left.kind, "rev");
    assert.strictEqual(right.kind, "empty");
  });
});

describe("buildArgv", function () {
  it("puts safety config before the subcommand and safety flags before --", function () {
    const argv = buildArgv(["log", "-n5", "--", "a.txt"]);
    const sub = argv.indexOf("log");
    assert.ok(argv.slice(0, sub).includes("core.fsmonitor=false"));
    assert.ok(argv.slice(0, sub).includes("log.showSignature=false"));
    assert.deepStrictEqual(argv.slice(sub), ["log", "--no-textconv", "--no-ext-diff", "-n5", "--", "a.txt"]);
    assert.ok(!buildArgv(["rev-list", "--count", "HEAD"]).includes("--no-textconv"));
  });
});

describe("Resolver", function () {
  let root: string;
  before(function () {
    root = mkdtempSync(path.join(tmpdir(), "stitch-resolve-"));
    // root/.svn                      svn working copy
    // root/sub/gitrepo/.git          git repo nested in svn
    // root/sub/gitrepo/wt/.git       worktree-style .git *file*
    // root/.git                      empty shell (no HEAD), e.g. left by a sandbox: ignored
    // root/sub/shell/.git            empty shell with stray subfolders: ignored
    // root/sub/notgit/.git           file that isn't "gitdir:": ignored
    mkdirSync(path.join(root, ".svn"));
    mkdirSync(path.join(root, ".git", "info"), { recursive: true });
    writeFileSync(path.join(root, ".git", "info", ".claude-sandbox-noreplace"), "");
    mkdirSync(path.join(root, "sub", "shell", ".git", "branches"), { recursive: true });
    mkdirSync(path.join(root, "sub", "notgit"), { recursive: true });
    writeFileSync(path.join(root, "sub", "notgit", ".git"), "");
    mkdirSync(path.join(root, "sub", "gitrepo", ".git"), { recursive: true });
    writeFileSync(path.join(root, "sub", "gitrepo", ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(path.join(root, "sub", "gitrepo", "wt"), { recursive: true });
    writeFileSync(path.join(root, "sub", "gitrepo", "wt", ".git"), "gitdir: ../.git/worktrees/wt\n");
  });
  after(function () {
    rmSync(root, { recursive: true, force: true });
  });

  it("picks the nearest marker", async function () {
    const r = new Resolver();
    assert.deepStrictEqual(await r.forFile(path.join(root, "a.txt")), { kind: "svn", dir: root });
    assert.deepStrictEqual(await r.forFile(path.join(root, "sub", "b.txt")), { kind: "svn", dir: root });
    assert.deepStrictEqual(await r.forFile(path.join(root, "sub", "gitrepo", "c.txt")), {
      kind: "git",
      dir: path.join(root, "sub", "gitrepo"),
    });
    assert.deepStrictEqual(await r.forFile(path.join(root, "sub", "gitrepo", "wt", "d.txt")), {
      kind: "git",
      dir: path.join(root, "sub", "gitrepo", "wt"),
    });
  });

  it("ignores .git shells that aren't real repos", async function () {
    const r = new Resolver();
    assert.deepStrictEqual(await r.forFile(path.join(root, "e.txt")), { kind: "svn", dir: root });
    assert.deepStrictEqual(await r.forFile(path.join(root, "sub", "shell", "f.txt")), { kind: "svn", dir: root });
    assert.deepStrictEqual(await r.forFile(path.join(root, "sub", "notgit", "g.txt")), { kind: "svn", dir: root });
  });
});

describe("svn changed files", function () {
  const item = (paths: LogItem["paths"]): LogItem => ({ rev: 7, paths, hasChildren: false, subtractive: false, children: [] });

  it("lists a move once, as R, and leaves folders out", function () {
    const { files, total } = changedFiles(
      item([
        { action: "A", path: "/trunk/b.txt", kind: "file", copyFromPath: "/trunk/a.txt", copyFromRev: 6 },
        { action: "D", path: "/trunk/a.txt", kind: "file" },
        { action: "A", path: "/trunk/c.txt", kind: "file", copyFromPath: "/trunk/x.txt", copyFromRev: 6 },
        { action: "M", path: "/trunk", kind: "dir", propMods: true },
      ])
    );
    assert.strictEqual(total, 2);
    assert.deepStrictEqual(files, [
      { path: "trunk/b.txt", status: "R", oldPath: "trunk/a.txt", fromRev: "6" },
      { path: "trunk/c.txt", status: "C", oldPath: "trunk/x.txt", fromRev: "6" },
    ]);
  });

  it("lists files a merge brought in as added (or modified), not as copies of the branch", function () {
    // What svn 1.14 commits for `svn merge -c4 ^/branches/b; svn merge -c6 ^/branches/b`, where r4
    // added new.txt on the branch and r6 edited it: a copy from r4, with r6's edit on top.
    const { files } = changedFiles(
      item([
        { action: "M", path: "/trunk", kind: "dir", propMods: true },
        { action: "A", path: "/trunk/new.txt", kind: "file", copyFromPath: "/branches/b/new.txt", copyFromRev: 4 },
        { action: "R", path: "/trunk/old.txt", kind: "file", copyFromPath: "/branches/b/old.txt", copyFromRev: 5 },
        { action: "A", path: "/trunk/dir", kind: "dir", copyFromPath: "/branches/b/dir", copyFromRev: 4 },
        { action: "M", path: "/trunk/dir/x.txt", kind: "file" },
        // A move inside the target stays a move.
        { action: "A", path: "/trunk/moved.txt", kind: "file", copyFromPath: "/trunk/gone.txt", copyFromRev: 6 },
        { action: "D", path: "/trunk/gone.txt", kind: "file" },
      ])
    );
    assert.deepStrictEqual(files, [
      { path: "trunk/dir/x.txt", status: "A", fromRev: "6" },
      { path: "trunk/moved.txt", status: "R", oldPath: "trunk/gone.txt", fromRev: "6" },
      { path: "trunk/new.txt", status: "A", fromRev: "6" },
      { path: "trunk/old.txt", status: "M", fromRev: "6" },
    ]);
    const c = toCommit(item([
      { action: "M", path: "/trunk", kind: "dir", propMods: true },
      { action: "A", path: "/trunk/new.txt", kind: "file", copyFromPath: "/branches/b/new.txt", copyFromRev: 4 },
    ]), "/trunk").commit;
    assert.deepStrictEqual(fileDiff(c, c.files![0]).left, { kind: "empty", path: "trunk/new.txt" });
    // Without a property change (no merge), a copy from a branch is still a copy.
    const plain = changedFiles(item([{ action: "A", path: "/trunk/new.txt", kind: "file", copyFromPath: "/branches/b/new.txt", copyFromRev: 4 }]));
    assert.strictEqual(plain.files[0].status, "C");
  });

  it(`keeps at most ${MAX_FILES} files per revision, always including the history's own file`, function () {
    const paths = Array.from({ length: 5000 }, (_, i) => ({ action: "M" as const, path: `/trunk/f${String(i).padStart(5, "0")}.txt`, kind: "file" }));
    const big = item(paths);
    const own = "/trunk/f04321.txt";
    const { commit } = toCommit(big, own);
    assert.strictEqual(commit.files!.length, MAX_FILES);
    assert.strictEqual(commit.filesTotal, 5000);
    assert.ok(commit.files!.some((f) => f.path === "trunk/f04321.txt"));
    assert.strictEqual(commit.files![0].path, "trunk/f00000.txt");
    // Small revisions are untouched.
    const small = toCommit(item(paths.slice(0, 3)), "/trunk/f00001.txt").commit;
    assert.strictEqual(small.files!.length, 3);
    assert.strictEqual(small.filesTotal, undefined);
  });

  it("in a folder's history, keeps the folder's files first when a revision is trimmed", function () {
    const others = Array.from({ length: 150 }, (_, i) => ({ action: "M" as const, path: `/trunk/a/f${String(i).padStart(3, "0")}.txt`, kind: "file" }));
    const mine = [
      { action: "M" as const, path: "/trunk/src/history/x.ts", kind: "file" },
      { action: "A" as const, path: "/trunk/src/history/y.ts", kind: "file" },
    ];
    const { commit } = toCommit(item([...others, ...mine]), "/trunk/src/history", true);
    assert.strictEqual(commit.files!.length, MAX_FILES);
    assert.strictEqual(commit.filesTotal, 152);
    const inside = commit.files!.filter((f) => f.path.startsWith("trunk/src/history/"));
    assert.deepStrictEqual(inside.map((f) => f.path), ["trunk/src/history/x.ts", "trunk/src/history/y.ts"]);
    // Still sorted by path, the others filling up to the limit.
    assert.deepStrictEqual(commit.files!.map((f) => f.path), [...commit.files!.map((f) => f.path)].sort((a, b) => a.localeCompare(b)));
    // A file's history is unchanged: the first files by path, plus its own.
    assert.ok(!toCommit(item([...others, ...mine]), "/trunk/src/history/x.ts").commit.files!.some((f) => f.path.endsWith("y.ts")));
  });
});

describe("svn path tracking through folder copies", function () {
  const item = (paths: LogItem["paths"]): LogItem => ({ rev: 6, paths, hasChildren: false, subtractive: false, children: [] });
  const file = "/trunk/newdir/file.c";

  it("a file edited in the revision that moved its folder came from the old folder", function () {
    const it6 = item([
      { action: "D", path: "/trunk/dir", kind: "dir" },
      { action: "A", path: "/trunk/newdir", kind: "dir", copyFromPath: "/trunk/dir", copyFromRev: 5 },
      { action: "M", path: file, kind: "file", textMods: true },
    ]);
    assert.deepStrictEqual(locate(it6, file), { action: "M", src: { path: "/trunk/dir/file.c", rev: 5 }, renamed: true });
    const { commit, before } = toCommit(it6, file);
    assert.deepStrictEqual(before, { path: "/trunk/dir/file.c", rev: 5 });
    assert.strictEqual(commit.status, "R");
    assert.strictEqual(commit.oldPath, "trunk/dir/file.c");
    assert.deepStrictEqual(commit.parents, ["5"]);
    assert.deepStrictEqual(commit.files, [{ path: "trunk/newdir/file.c", status: "R", oldPath: "trunk/dir/file.c", fromRev: "5" }]);
  });

  it("a file edited in the revision that created a branch came from the branch source", function () {
    const it6 = item([
      { action: "A", path: "/branches/x", kind: "dir", copyFromPath: "/trunk", copyFromRev: 5 },
      { action: "M", path: "/branches/x/file.c", kind: "file", textMods: true },
    ]);
    const { commit, before } = toCommit(it6, "/branches/x/file.c");
    assert.deepStrictEqual(before, { path: "/trunk/file.c", rev: 5 });
    assert.strictEqual(commit.status, "C");
    assert.strictEqual(commit.oldPath, "trunk/file.c");
    assert.deepStrictEqual(commit.files, [{ path: "branches/x/file.c", status: "C", oldPath: "trunk/file.c", fromRev: "5" }]);
  });

  it("keeps new files, unlisted copied files and plain edits as they were", function () {
    const copy = { action: "A" as const, path: "/branches/x", kind: "dir", copyFromPath: "/trunk", copyFromRev: 5 };
    // A new file (no copyfrom) under a copied folder has no history.
    const added = toCommit(item([copy, { action: "A", path: "/branches/x/new.c", kind: "file" }]), "/branches/x/new.c");
    assert.strictEqual(added.commit.status, "A");
    assert.strictEqual(added.before, undefined);
    assert.deepStrictEqual(added.commit.files, [{ path: "branches/x/new.c", status: "A", fromRev: "5" }]);
    // Deleted from the new branch: still a deletion.
    assert.deepStrictEqual(locate(item([copy, { action: "D", path: "/branches/x/old.c", kind: "file" }]), "/branches/x/old.c"), {
      action: "D",
      renamed: false,
    });
    // Not listed itself: came along with the folder.
    const along = toCommit(item([copy]), "/branches/x/file.c");
    assert.strictEqual(along.commit.status, "C");
    assert.deepStrictEqual(along.before, { path: "/trunk/file.c", rev: 5 });
    // A plain edit with no copied parent.
    const plain = item([
      { action: "A", path: "/branches/y", kind: "dir", copyFromPath: "/trunk", copyFromRev: 5 },
      { action: "M", path: "/trunk/file.c", kind: "file", textMods: true },
    ]);
    const edit = toCommit(plain, "/trunk/file.c");
    assert.strictEqual(edit.commit.status, "M");
    assert.deepStrictEqual(edit.before, { path: "/trunk/file.c", rev: 5 });
    assert.deepStrictEqual(edit.commit.files, [{ path: "trunk/file.c", status: "M", fromRev: "5" }]);
  });
});

describe("svnDisplayPath", function () {
  // Working copy at /wc, checked out from ^/trunk/scripts/debug.
  const root = path.join(path.sep, "wc");
  const file = path.join(root, "sub", "job.pl");
  const reposPath = "trunk/scripts/debug/sub/job.pl";
  it("maps paths inside the checkout into the working copy", function () {
    assert.strictEqual(svnDisplayPath(root, file, reposPath, reposPath), file);
    assert.strictEqual(svnDisplayPath(root, file, reposPath, "/trunk/scripts/debug/old.pl"), path.join(root, "old.pl"));
  });
  it("shows other paths as repository paths", function () {
    assert.strictEqual(svnDisplayPath(root, file, reposPath, "branches/x/scripts/debug/sub/job.pl"), "/branches/x/scripts/debug/sub/job.pl");
    assert.strictEqual(svnDisplayPath(root, file, reposPath, "trunk/scripts/debugger/a.pl"), "/trunk/scripts/debugger/a.pl");
  });
  it("works when the checkout is the repository root", function () {
    assert.strictEqual(svnDisplayPath(root, file, "sub/job.pl", "other/a.pl"), path.join(root, "other", "a.pl"));
  });
});

describe("fetch policy", function () {
  const linux: FetchPolicy = {
    excludePaths: ["/drives/", "/mnt/", "/smb"],
    localDrives: ["C:", "D:"],
    platform: "linux",
    mounts: [
      "/dev/nvme0n1p3 / btrfs rw 0 0",
      "//nas/share /srv/share cifs rw 0 0",
      "nas:/export /home/me/nfs\\040dir nfs4 rw 0 0",
      "/dev/sdb1 /srv/share/local ext4 rw 0 0",
    ].join("\n"),
  };
  const win: FetchPolicy = { ...linux, platform: "win32", mounts: undefined };
  const ok = (p: string, pol: FetchPolicy) => assert.strictEqual(fetchBlockedReason([p], pol), undefined, p);
  const no = (p: string, pol: FetchPolicy) => assert.ok(fetchBlockedReason([p], pol), p);

  it("Linux: excluded prefixes match whole segments", function () {
    no("/drives/h/repo", linux);
    no("/mnt/x", linux);
    no("/smb", linux);
    no("/smb/x/repo", linux);
    ok("/smbx/repo", linux);
    ok("/home/me/repo", linux);
  });

  it("Linux: network mounts from /proc/mounts, innermost mount wins", function () {
    no("/srv/share/repo", linux);
    no("/home/me/nfs dir/repo", linux);
    ok("/srv/share/local/repo", linux);
    ok("/home/me/nfsdir", linux);
    assert.deepStrictEqual(mountFor("/srv/share/local/r", linux.mounts!), { point: "/srv/share/local", type: "ext4" });
  });

  it("Windows: UNC paths and non-local drives", function () {
    ok("C:\\src\\repo", win);
    ok("d:\\repo", win);
    no("E:\\repo", win);
    no("\\\\server\\share\\repo", win);
    no("//server/share/repo", win);
    ok("E:\\repo", { ...win, localDrives: ["c", "E:\\"] });
    no("C:\\mnt\\repo", { ...win, excludePaths: ["c:/mnt"] });
  });

  it("checks every folder given (a worktree's .git can live elsewhere)", function () {
    assert.ok(fetchBlockedReason(["/home/me/wt", "/drives/h/repo/.git"], linux));
  });
});

describe("fetch note", function () {
  const now = new Date("2024-06-01T12:00:00Z");
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);
  it("is hidden while fetches are recent, shown once they're stale or missing", function () {
    const hour = staleFetchMs(false, 180);
    assert.strictEqual(fetchNote(ago(5), hour, now), undefined);
    assert.strictEqual(fetchNote(ago(59), hour, now), undefined);
    assert.strictEqual(fetchNote(ago(3 * 24 * 60), hour, now), "fetched 3 d ago");
    assert.strictEqual(fetchNote(undefined, hour, now), "never fetched");
  });
  it("waits for two autofetch periods when autofetch is on with a long period", function () {
    assert.strictEqual(staleFetchMs(true, 180), 60 * 60_000); // default 3 min period: the hour wins
    assert.strictEqual(staleFetchMs("all", 3600), 2 * 60 * 60_000);
    assert.strictEqual(staleFetchMs(false, 3600), 60 * 60_000); // period ignored when autofetch is off
    assert.strictEqual(staleFetchMs(true, undefined), 60 * 60_000);
    assert.strictEqual(fetchNote(ago(90), staleFetchMs(true, 3600), now), undefined);
  });
});

describe("format", function () {
  it("relative times and refs", function () {
    const now = new Date("2024-06-01T00:00:00Z");
    assert.strictEqual(relativeTime(new Date("2024-06-01T00:00:00Z"), now), "just now");
    assert.strictEqual(relativeTime(new Date("2024-05-31T23:55:00Z"), now), "5 min ago");
    assert.strictEqual(relativeTime(new Date("2024-05-29T00:00:00Z"), now), "3 d ago");
    assert.strictEqual(relativeTime(new Date("2022-05-01T00:00:00Z"), now), "2 y ago");
    assert.deepStrictEqual(shortRefs(["HEAD -> main", "origin/main", "tag: v1"]), ["main", "origin/main", "tag: v1"]);
  });
});

import { authorColor, authorInitial, avatarDataUri, avatarSvg, PALETTE } from "../src/history/avatar";

describe("author bubbles", function () {
  it("uses the first letter or digit, upper-cased", function () {
    assert.strictEqual(authorInitial("alice"), "A");
    assert.strictEqual(authorInitial("Bob Smith"), "B");
    assert.strictEqual(authorInitial("  (jörg)"), "J");
    assert.strictEqual(authorInitial("ölaf"), "Ö");
    assert.strictEqual(authorInitial("7of9"), "7");
    assert.strictEqual(authorInitial("---"), "?");
  });

  it("gives an author the same color every time, ignoring case and spaces", function () {
    assert.strictEqual(authorColor("alice"), authorColor(" Alice "));
    assert.ok(PALETTE.includes(authorColor("bob")));
    const colors = new Set(["alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi"].map(authorColor));
    assert.ok(colors.size >= 5, `expected varied colors, got ${colors.size}`);
  });

  it("produces a valid, escaped SVG data URI", function () {
    assert.match(avatarSvg("<x>"), />X</);
    assert.match(avatarSvg("&"), />\?</);
    assert.match(avatarSvg("(no author)"), />\?</);
    const uri = avatarDataUri("alice");
    assert.ok(uri.startsWith("data:image/svg+xml;base64,"));
    assert.match(Buffer.from(uri.split(",")[1], "base64").toString(), /<circle[^>]*fill="#[0-9a-f]{6}"/);
  });
});

describe("Copy Diff (patch.ts)", function () {
  const commit = (over: Partial<Commit> = {}): Commit => ({
    rev: "abcdef1234567890",
    shortRev: "abcdef1",
    parents: ["1111111aaaa"],
    author: "Ann",
    email: "ann@x",
    date: new Date(Date.UTC(2026, 10, 8, 9, 5, 7)),
    subject: "Fix the thing",
    body: "Longer story.\n\nSecond paragraph.",
    refs: [],
    isMerge: false,
    isPullMerge: false,
    path: "src/a.txt",
    oldPath: "src/a.txt",
    ...over,
  });

  it("produces hunks with context, merging nearby changes", function () {
    const a = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
    const b = a.replace("l2\n", "L2\n").replace("l5\n", "").replace("l18\n", "l18\nnew\n");
    assert.strictEqual(
      unifiedHunks(a, b),
      [
        "@@ -1,8 +1,7 @@",
        " l1",
        "-l2",
        "+L2",
        " l3",
        " l4",
        "-l5",
        " l6",
        " l7",
        " l8",
        "@@ -16,5 +15,6 @@",
        " l16",
        " l17",
        " l18",
        "+new",
        " l19",
        " l20",
        "",
      ].join("\n")
    );
    assert.strictEqual(unifiedHunks(a, a), "");
  });

  it("handles added/deleted files and missing final newlines", function () {
    assert.strictEqual(unifiedHunks("", "x\ny\n"), "@@ -0,0 +1,2 @@\n+x\n+y\n");
    assert.strictEqual(unifiedHunks("x\n", ""), "@@ -1 +0,0 @@\n-x\n");
    assert.strictEqual(
      unifiedHunks("a\nb", "a\nb\n"),
      "@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n"
    );
    assert.strictEqual(unifiedHunks("a\nb", "a\nc"), "@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n");
  });

  it("finds a minimal diff in the middle of a file", function () {
    const a = "a\nb\nc\nd\ne\nf\ng\n";
    const b = "a\nx\nb\nc\ne\nf\ny\ng\n";
    const out = unifiedHunks(a, b, 0);
    assert.strictEqual(out, "@@ -1,0 +2 @@\n+x\n@@ -4 +4,0 @@\n-d\n@@ -6,0 +7 @@\n+y\n");
  });

  it("decodes UTF-8, falls back to Latin-1, and detects binary", function () {
    assert.strictEqual(decodeText(Buffer.from("héllo", "utf8")), "héllo");
    assert.strictEqual(decodeText(Uint8Array.from([0x63, 0x61, 0x66, 0xe9])), "café");
    assert.strictEqual(decodeText(Uint8Array.from([0x50, 0x00, 0x01])), undefined);
  });

  it("formats a git commit with a renamed file", function () {
    const c = commit({ path: "src/b.txt", oldPath: "src/a.txt", status: "R090" });
    const { left, right } = previousDiff(c);
    const out = formatDiff({ vcs: "git", commit: c, left: { side: left, text: "one\n" }, right: { side: right, text: "two\n" }, tzOffset: -60 });
    assert.strictEqual(
      out,
      [
        "commit abcdef1234567890",
        "Author: Ann <ann@x>",
        "Date:   Sun Nov 8 10:05:07 2026 +0100",
        "",
        "    Fix the thing",
        "",
        "    Longer story.",
        "",
        "    Second paragraph.",
        "",
        "diff --git a/src/a.txt b/src/b.txt",
        "rename from src/a.txt",
        "rename to src/b.txt",
        "--- a/src/a.txt",
        "+++ b/src/b.txt",
        "@@ -1 +1 @@",
        "-one",
        "+two",
        "",
      ].join("\n")
    );
  });

  it("formats an svn revision that added the file, and binary files", function () {
    const c = commit({ rev: "42", shortRev: "r42", parents: ["41"], body: "", status: "A", oldPath: undefined, path: "trunk/a.txt" });
    const { left, right } = previousDiff(c);
    const out = formatDiff({ vcs: "svn", commit: c, left: { side: left, text: "" }, right: { side: right, text: "hi\n" }, tzOffset: 300 });
    const rule = "-".repeat(72);
    assert.strictEqual(
      out,
      [
        rule,
        "r42 | Ann | 2026-11-08 04:05:07 -0500 (Sun, 08 Nov 2026) | 1 line",
        "",
        "Fix the thing",
        rule,
        "",
        "Index: trunk/a.txt",
        "=".repeat(67),
        "--- trunk/a.txt\t(nonexistent)",
        "+++ trunk/a.txt\t(revision 42)",
        "@@ -0,0 +1 @@",
        "+hi",
        "",
      ].join("\n")
    );
    const bin = formatDiff({ vcs: "git", commit: commit(), left: { side: left, text: undefined }, right: { side: right, text: "x" } });
    assert.match(bin, /Binary files \/dev\/null and b\/trunk\/a.txt differ\n$/);
  });

  it("keeps SVN moves, copies and empty additions and deletions even when the texts match", function () {
    const c = commit({ rev: "9", parents: ["8"] });
    const files = [
      { path: "moved", oldPath: "original", status: "R" },
      { path: "copy", oldPath: "source", status: "C" },
      { path: "added", status: "A" },
      { path: "deleted", status: "D" },
    ].map((file) => {
      const { left, right } = fileDiff(c, file);
      const text = file.oldPath ? "unchanged\n" : "";
      return { left: { side: left, text }, right: { side: right, text } };
    });
    const diff = formatCommitDiff({ vcs: "svn", commit: c, files });
    assert.match(diff, /--- original\t\(revision 8\)\n\+\+\+ moved\t\(revision 9\)/);
    assert.match(diff, /--- source\t\(revision 8\)\n\+\+\+ copy\t\(revision 9\)/);
    assert.match(diff, /--- added\t\(nonexistent\)\n\+\+\+ added\t\(revision 9\)/);
    assert.match(diff, /--- deleted\t\(revision 8\)\n\+\+\+ deleted\t\(nonexistent\)/);
  });

  it("formats a whole commit: the header once, then each file", function () {
    const c = commit({ rev: "42", shortRev: "r42", parents: ["41"], body: "", path: "trunk" });
    const a = fileDiff(c, { path: "trunk/a.txt", status: "M", fromRev: "41" });
    const b = fileDiff(c, { path: "trunk/b.txt", status: "A" });
    const p = fileDiff(c, { path: "trunk/p.txt", status: "M", fromRev: "41" });
    const rule = "-".repeat(72);
    const svn = formatCommitDiff({
      vcs: "svn",
      commit: c,
      files: [
        { left: { side: a.left, text: "x\n" }, right: { side: a.right, text: "y\n" } },
        { left: { side: b.left, text: "" }, right: { side: b.right, text: "new\n" } },
        { left: { side: p.left, text: "same\n" }, right: { side: p.right, text: "same\n" } }, // properties only: left out
      ],
      omitted: 2,
      tzOffset: 300,
    });
    assert.strictEqual(
      svn,
      [
        rule,
        "r42 | Ann | 2026-11-08 04:05:07 -0500 (Sun, 08 Nov 2026) | 1 line",
        "",
        "Fix the thing",
        rule,
        "",
        "Index: trunk/a.txt",
        "=".repeat(67),
        "--- trunk/a.txt\t(revision 41)",
        "+++ trunk/a.txt\t(revision 42)",
        "@@ -1 +1 @@",
        "-x",
        "+y",
        "Index: trunk/b.txt",
        "=".repeat(67),
        "--- trunk/b.txt\t(nonexistent)",
        "+++ trunk/b.txt\t(revision 42)",
        "@@ -0,0 +1 @@",
        "+new",
        "",
        "(2 more files changed in this commit, not listed by the server)",
        "",
      ].join("\n")
    );
    const git = formatCommitDiff({
      vcs: "git",
      commit: commit(),
      files: [
        { left: { side: a.left, text: "x\n" }, right: { side: a.right, text: "y\n" } },
        { left: { side: b.left, text: "" }, right: { side: b.right, text: "new\n" } },
      ],
    });
    assert.strictEqual(git.match(/^commit /gm)?.length, 1);
    assert.match(git, /\n\ndiff --git a\/trunk\/a.txt b\/trunk\/a.txt\n--- a\/trunk\/a.txt\n\+\+\+ b\/trunk\/a.txt\n@@ -1 \+1 @@\n-x\n\+y\ndiff --git a\/trunk\/b.txt b\/trunk\/b.txt\n--- \/dev\/null\n\+\+\+ b\/trunk\/b.txt\n@@ -0,0 \+1 @@\n\+new\n$/);
  });
});

describe("revertHunk", function () {
  // Apply the revert of hunk `c` to `mod` and check it gives `want`.
  const check = (orig: string, mod: string, c: [number, number, number, number], want: string) => {
    const r = revertHunk(orig, mod, {
      originalStartLineNumber: c[0],
      originalEndLineNumber: c[1],
      modifiedStartLineNumber: c[2],
      modifiedEndLineNumber: c[3],
    });
    assert.strictEqual(mod.slice(0, r.start) + r.text + mod.slice(r.end), want);
  };

  it("splits lines like VS Code", function () {
    assert.deepStrictEqual(lineSegments("a\nb\r\nc"), ["a\n", "b\r\n", "c"]);
    assert.deepStrictEqual(lineSegments("a\n"), ["a\n", ""]);
    assert.deepStrictEqual(lineSegments(""), [""]);
  });

  it("reverts a changed line", function () {
    check("a\nb\nc\n", "a\nX\nY\nc\n", [2, 2, 2, 3], "a\nb\nc\n");
    check("a\nb", "a\nX", [2, 2, 2, 2], "a\nb");
    check("a\r\nb\r\nc\r\n", "a\r\nX\r\nc\r\n", [2, 2, 2, 2], "a\r\nb\r\nc\r\n");
  });

  it("removes added lines", function () {
    check("a\nc\n", "a\nX\nY\nc\n", [1, 0, 2, 3], "a\nc\n");
    check("a\nb\n", "X\na\nb\n", [0, 0, 1, 1], "a\nb\n");
    check("a", "a\nX", [1, 0, 2, 2], "a");
    check("a\nb\n", "a\nb\nX\n", [2, 0, 3, 3], "a\nb\n");
  });

  it("restores deleted lines", function () {
    check("a\nb\nc\n", "a\nc\n", [2, 2, 1, 0], "a\nb\nc\n");
    check("a\nb\n", "b\n", [1, 1, 0, 0], "a\nb\n");
    check("a\nb", "a", [2, 2, 1, 0], "a\nb");
    check("a\nb\nc\n", "a\n", [2, 3, 1, 0], "a\nb\nc\n");
  });

  it("keeps the line break when the original's last line replaces a middle one", function () {
    check("a\nb", "a\nX\nc", [2, 2, 2, 2], "a\nb\nc");
  });

  it("leaves other hunks alone", function () {
    check("a\nb\nc\nd\n", "A\nb\nC\nd\n", [3, 3, 3, 3], "A\nb\nc\nd\n");
  });
});

describe("searchGoesOn", function () {
  const limits = { searchCap: 1000 };
  const at = (scanned: number, found = 0, started = 0) => ({ found, scanned, started });
  it("runs to the cap, matches or not", function () {
    assert.strictEqual(searchGoesOn(at(5, 1), limits, 0), true);
    assert.strictEqual(searchGoesOn(at(220, 3), limits, 0), true); // used to stop here, 20 past a match
    assert.strictEqual(searchGoesOn(at(999), limits, 0), true);
    assert.strictEqual(searchGoesOn(at(1000), limits, 0), false);
  });
  it("stops after SEARCH_TIME_MS", function () {
    assert.strictEqual(searchGoesOn(at(10), limits, SEARCH_TIME_MS - 1), true);
    assert.strictEqual(searchGoesOn(at(10), limits, SEARCH_TIME_MS), false);
  });
});

describe("svndiff", function () {
  /** svndiff integer: 7 bits per byte, most significant first. */
  const int = (n: number): number[] => {
    const out = [n & 0x7f];
    for (n = Math.floor(n / 128); n > 0; n = Math.floor(n / 128)) out.unshift((n & 0x7f) | 0x80);
    return out;
  };
  /** One instruction: op 0 = from source, 1 = from target, 2 = new data. */
  const op = (code: number, len: number, off?: number) => [
    ...(len < 64 ? [(code << 6) | len] : [code << 6, ...int(len)]),
    ...(off === undefined ? [] : int(off)),
  ];
  const window = (sOff: number, sLen: number, tLen: number, ins: number[], data: string, version = 0) => {
    const pack = (b: Buffer) => (version === 0 ? b : Buffer.concat([Buffer.from(int(b.length)), zlib.deflateSync(b)]));
    const i = pack(Buffer.from(ins));
    const d = pack(Buffer.from(data));
    return Buffer.concat([Buffer.from([...int(sOff), ...int(sLen), ...int(tLen), ...int(i.length), ...int(d.length)]), i, d]);
  };
  const delta = (version: number, ...windows: Buffer[]) => Buffer.concat([Buffer.from(`SVN${String.fromCharCode(version)}`, "latin1"), ...windows]);

  it("copies from the source view, the target so far (overlapping) and new data", function () {
    const src = Buffer.from("0123456789");
    // "34" from the source, "ab" new, then 6 bytes from target offset 2 (repeats "ab").
    const d = delta(0, window(3, 4, 10, [...op(0, 2, 0), ...op(2, 2), ...op(1, 6, 2)], "ab"));
    assert.strictEqual(applySvndiff(src, d).toString(), "34abababab");
  });
  it("joins several windows, with long lengths", function () {
    const long = "x".repeat(200);
    const d = delta(0, window(0, 0, 200, op(2, 200), long), window(0, 10, 3, op(0, 3, 7), ""));
    assert.strictEqual(applySvndiff(Buffer.from("0123456789"), d).toString(), long + "789");
  });
  it("reads zlib sections (version 1)", function () {
    const text = "line\n".repeat(100);
    assert.strictEqual(applySvndiff(Buffer.alloc(0), delta(1, window(0, 0, text.length, op(2, text.length), text, 1))).toString(), text);
  });
  it("a header without windows is an empty text (a file emptied); unchanged texts have no delta at all", function () {
    assert.strictEqual(applySvndiff(Buffer.from("was here"), delta(0)).length, 0);
  });
  it("rejects what it can't read", function () {
    assert.throws(() => applySvndiff(Buffer.alloc(0), Buffer.from("XYZ\0")), SvndiffError);
    assert.throws(() => applySvndiff(Buffer.alloc(0), delta(2, window(0, 0, 1, op(2, 1), "a"))), /version 2/);
    assert.throws(() => applySvndiff(Buffer.from("ab"), delta(0, window(0, 5, 1, op(0, 1, 0), ""))), /outside the source/);
    assert.throws(() => applySvndiff(Buffer.alloc(0), delta(0, window(0, 0, 4, op(1, 4, 0), ""))), /unwritten target/);
    assert.throws(() => applySvndiff(Buffer.alloc(0), delta(0, window(0, 0, 5, op(2, 2), "ab"))), /shorter/);
    assert.throws(() => applySvndiff(Buffer.alloc(0), delta(0, window(0, 0, 2, op(2, 2), "ab")).subarray(0, 8)), /truncated/);
    // A window that claims a huge target (a few bytes of instructions can) is refused before allocating it.
    assert.throws(() => applySvndiff(Buffer.alloc(0), delta(0, window(0, 0, MAX_TEXT + 1, [...op(2, 1), ...op(1, MAX_TEXT, 0)], "a"))), /over/);
  });
});

describe("parseFileRevs / PageTexts", function () {
  // Captured from mod_dav_svn 1.14 (the test server): a.txt added in r2, line 2 edited in r3, renamed in r9.
  const lines30 = Array.from({ length: 30 }, (_, i) => `line ${i + 1}\n`).join("");
  const r3 = lines30.replace("line 2\n", "line 2 r3\n");
  const xml =
    '<?xml version="1.0" encoding="utf-8"?>\n<S:file-revs-report xmlns:S="svn:" xmlns:D="DAV:">\n' +
    '<S:file-rev path="/trunk/a.txt" rev="2">\n<S:rev-prop name="svn:author">alice</S:rev-prop>\n' +
    `<S:txdelta>${Buffer.concat([Buffer.from("U1ZOAAAAgWcDgWeAgWc=", "base64"), Buffer.from(lines30)]).toString("base64")}</S:txdelta></S:file-rev>\n` +
    '<S:file-rev path="/trunk/a.txt" rev="3">\n<S:txdelta>U1ZOAACBZ4FqBwMNAIMAgVoNIHIz</S:txdelta></S:file-rev>\n' +
    '<S:file-rev path="/trunk/b.txt" rev="9">\n<S:rev-prop name="svn:log">rename</S:rev-prop>\n</S:file-rev>\n' +
    "</S:file-revs-report>\n";

  it("rebuilds each revision's text from the deltas; no delta means unchanged", function () {
    const revs = parseFileRevs(xml);
    assert.deepStrictEqual(revs.map((r) => [r.rev, r.path, !!r.delta]), [[2, "/trunk/a.txt", true], [3, "/trunk/a.txt", true], [9, "/trunk/b.txt", false]]);
    const texts = textsOf(revs).map(String);
    assert.deepStrictEqual(texts, [lines30, r3, r3]);
    assert.throws(() => parseFileRevs("<S:log-report/>"), /Unexpected/);
  });

  /** A delta that writes `text` whatever the source (valid against any source). */
  const whole = (text: string) => {
    const t = Buffer.from(text);
    const n = (x: number): number[] => (x < 128 ? [x] : [...n(Math.floor(x / 128)).map((b, i, a) => (i === a.length - 1 ? b | 0x80 : b)), x & 0x7f]);
    const ins = [0x80, ...n(t.length)]; // new data, length in the next number
    return Buffer.concat([Buffer.from("SVN\0", "latin1"), Buffer.from([...n(0), ...n(0), ...n(t.length), ...n(ins.length), ...n(t.length)]), Buffer.from(ins), t]);
  };
  // Newest first, as the walk asks for them: r9 (b.txt, r3's text), r3 (no delta: same), r2.
  const newestFirst = () => [
    { rev: 9, path: "/trunk/b.txt", delta: whole(r3) },
    { rev: 3, path: "/trunk/a.txt" },
    { rev: 2, path: "/trunk/a.txt", delta: whole(lines30) },
  ];

  it("gives the text at a revision: the newest delivered at or before it, on the same path, within the page", function () {
    const t = new PageTexts(newestFirst(), 12);
    assert.strictEqual(t.textAt(13, "trunk/b.txt"), undefined, "past the page");
    assert.strictEqual(t.textAt(12, "trunk/b.txt")?.text, r3);
    assert.strictEqual(t.textAt(10, "trunk/a.txt"), undefined, "another path: fetched to be sure");
    assert.strictEqual(t.textAt(8, "/trunk/a.txt")?.text, r3, "r8 is still r3's text");
    assert.strictEqual(t.textAt(2, "trunk/a.txt")?.text, lines30);
    assert.strictEqual(t.textAt(1, "trunk/a.txt"), undefined, "before the oldest delivered revision");
  });

  it("only goes back in time: a newer text after an older one misses (the walk GETs it)", function () {
    const revs = newestFirst();
    const t = new PageTexts(revs, 12);
    assert.strictEqual(t.textAt(2, "trunk/a.txt")?.text, lines30);
    assert.strictEqual(t.textAt(9, "trunk/b.txt"), undefined);
    assert.strictEqual(t.textAt(2, "trunk/a.txt")?.text, lines30, "the current one can be asked again");
    assert.ok(revs.every((r) => r.delta === undefined), "applied deltas are dropped");
  });

  it("after a delta that can't be applied, only misses (walk states share it; a half-advanced cursor would give a wrong text)", function () {
    const t = new PageTexts([
      { rev: 30, path: "/f", delta: whole("r30\n") },
      { rev: 20, path: "/f", delta: Buffer.from("SVN\x07", "latin1") },
      { rev: 10, path: "/f", delta: whole("r10\n") },
    ], 30);
    assert.strictEqual(t.textAt(30, "f")?.text, "r30\n");
    assert.throws(() => t.textAt(20, "f"), /version 7/);
    assert.strictEqual(t.textAt(20, "f"), undefined);
    assert.strictEqual(t.textAt(25, "f"), undefined);
    assert.strictEqual(t.textAt(10, "f"), undefined);
  });

  it("refuses a list that isn't strictly newest first", function () {
    assert.throws(() => new PageTexts([{ rev: 3, path: "/f" }, { rev: 5, path: "/f" }], 5), /newest-first/);
    assert.throws(() => new PageTexts([{ rev: 5, path: "/f" }, { rev: 5, path: "/f" }], 5), /newest-first/);
  });
});

describe("svn properties", function () {
  const p = (o: Record<string, string | Uint8Array>): Props =>
    new Map(Object.entries(o).map(([k, v]) => [k, typeof v === "string" ? Buffer.from(v) : v]));

  it("renders a property list for a diff tab: sorted, multi-line values below their name, odd bytes escaped", function () {
    assert.strictEqual(renderProps(new Map()), "(no properties)\n");
    assert.strictEqual(
      renderProps(p({ "svn:eol-style": "native", list: "a\nb\n", empty: "", bin: Buffer.from([0x78, 0x01, 0xff, 0x79]), ctl: "a\x07b", note: "one\ntwo" })),
      [
        "bin = x\\x01\\xffy",
        "ctl = a\\x07b",
        "empty =",
        "list =",
        "    a",
        "    b",
        "note =",
        "    one",
        "    two",
        "svn:eol-style = native",
        "",
      ].join("\n")
    );
  });

  it("prints property changes like svn diff", function () {
    // svn diff -c 3 on the test server's props repository.
    const left = p({ list: "a\nb\nc\nd\ne\nf\ng\n", "svn:eol-style": "native", same: "x" });
    const right = p({ list: "a\nb\nc\nd changed\ne\nf\ng\n", "svn:eol-style": "LF", "svn:executable": "*", same: "x" });
    assert.strictEqual(
      propsSection("trunk/p.txt", left, right),
      [
        "Property changes on: trunk/p.txt",
        "_".repeat(67),
        "Modified: list",
        "## -1,7 +1,7 ##",
        " a",
        " b",
        " c",
        "-d",
        "+d changed",
        " e",
        " f",
        " g",
        "Modified: svn:eol-style",
        "## -1 +1 ##",
        "-native",
        "\\ No newline at end of property",
        "+LF",
        "\\ No newline at end of property",
        "Added: svn:executable",
        "## -0,0 +1 ##",
        "+*",
        "\\ No newline at end of property",
        "",
      ].join("\n")
    );
    // An empty value has no hunk; a deleted one shows what it was.
    assert.strictEqual(
      propsSection("f", p({ note: "first\nsecond\n" }), p({ empty: "" })),
      ["Property changes on: f", "_".repeat(67), "Added: empty", "Deleted: note", "## -1,2 +0,0 ##", "-first", "-second", ""].join("\n")
    );
    assert.strictEqual(propsSection("f", left, left), "");
    assert.strictEqual(propText(Buffer.from([0x78, 0xff])), "x\xff");
  });

  it("reads property changes from a file-revs-report: set (plain, base64, empty) and removed", function () {
    const xml =
      '<?xml version="1.0" encoding="utf-8"?><S:file-revs-report xmlns:S="svn:" xmlns:D="DAV:">' +
      '<S:file-rev path="/trunk/p.txt" rev="7"><S:rev-prop name="svn:log">x</S:rev-prop>' +
      '<S:set-prop name="list">a\nb\n</S:set-prop><S:set-prop name="bin" encoding="base64">eAH/eQ==\n</S:set-prop>' +
      '<S:set-prop name="empty"></S:set-prop><S:set-prop name="amp">a &amp; b</S:set-prop><S:txdelta>U1ZOAA==</S:txdelta></S:file-rev>' +
      '<S:file-rev path="/trunk/p.txt" rev="8"><S:remove-prop name="list"/></S:file-rev></S:file-revs-report>';
    const [r7, r8] = parseFileRevs(xml);
    assert.deepStrictEqual(r7.props, p({ list: "a\nb\n", bin: Buffer.from([0x78, 0x01, 0xff, 0x79]), empty: "", amp: "a & b" }));
    assert.deepStrictEqual(r8.props, new Map([["list", null]]));
    assert.deepStrictEqual(applyPropChanges(applyPropChanges(new Map(), r7.props!), r8.props!), p({ bin: Buffer.from([0x78, 0x01, 0xff, 0x79]), empty: "", amp: "a & b" }));
  });

  it("marks files whose properties changed: only them, or with the text; and lists folders whose properties changed", function () {
    const item = (rev: number, paths: LogItem["paths"]): LogItem => ({ rev, paths, hasChildren: false, subtractive: false, children: [] });
    // What the props repository's log says (svn 1.14): r3, r4, r8 and r9.
    const r3 = item(3, [{ action: "M", path: "/trunk/p.txt", kind: "file", textMods: false, propMods: true }]);
    const r4 = item(4, [{ action: "M", path: "/trunk/p.txt", kind: "file", textMods: true, propMods: true }]);
    const r8 = item(8, [
      { action: "D", path: "/trunk/p.txt", kind: "file", textMods: false, propMods: false },
      { action: "A", path: "/trunk/r.txt", kind: "file", copyFromPath: "/trunk/p.txt", copyFromRev: 7, textMods: false, propMods: true },
    ]);
    const r9 = item(9, [
      { action: "M", path: "/trunk", kind: "dir", textMods: false, propMods: true },
      { action: "M", path: "/trunk/q.txt", kind: "file", textMods: false, propMods: true },
      { action: "M", path: "/trunk/r.txt", kind: "file", textMods: false, propMods: true },
    ]);
    const added = item(2, [{ action: "A", path: "/trunk/p.txt", kind: "file", textMods: true, propMods: true }]);
    const textOnly = item(5, [{ action: "M", path: "/trunk/p.txt", kind: "file", textMods: true, propMods: false }]);
    assert.strictEqual(toCommit(r3, "/trunk/p.txt").commit.props, "only");
    assert.strictEqual(toCommit(r4, "/trunk/p.txt").commit.props, "also");
    assert.strictEqual(toCommit(textOnly, "/trunk/p.txt").commit.props, undefined);
    // A new file's text shows as added, so its properties come "also".
    assert.strictEqual(toCommit(added, "/trunk/p.txt").commit.props, "also");
    assert.deepStrictEqual(changedFiles(added).files, [{ path: "trunk/p.txt", status: "A", fromRev: "1", props: "also" }]);
    // A rename compares with the copy source, as svn's flags do.
    const moved = toCommit(r8, "/trunk/r.txt").commit;
    assert.strictEqual(moved.props, "only");
    assert.deepStrictEqual(moved.files, [{ path: "trunk/r.txt", status: "R", oldPath: "trunk/p.txt", fromRev: "7", props: "only" }]);
    const both = toCommit(r9, "/trunk/r.txt").commit;
    assert.deepStrictEqual(both.propDirs, ["trunk"]);
    assert.deepStrictEqual(
      both.files!.map((f) => [f.path, f.props]),
      [["trunk/q.txt", "only"], ["trunk/r.txt", "only"]]
    );
    // A folder's history: its own property change is a folder entry, not the row's.
    const folder = toCommit(r9, "/trunk", true).commit;
    assert.strictEqual(folder.props, undefined);
    assert.deepStrictEqual(folder.propDirs, ["trunk"]);
    assert.strictEqual(toCommit(r3, "/trunk/p.txt").commit.propDirs, undefined);
    // A copy from a branch that a merge brought in: never "only" (svn compares with the branch's copy).
    const merged = changedFiles(item(6, [
      { action: "M", path: "/trunk", kind: "dir", propMods: true },
      { action: "A", path: "/trunk/new.txt", kind: "file", copyFromPath: "/branches/b/new.txt", copyFromRev: 4, textMods: false, propMods: true },
    ]));
    assert.deepStrictEqual(merged.files, [{ path: "trunk/new.txt", status: "A", fromRev: "5", props: "also" }]);
  });

  it("Copy Diff keeps a file whose properties changed though its text didn't, and names folders whose properties changed", function () {
    const commit: Commit = {
      rev: "9", shortRev: "r9", parents: ["8"], author: "alice", email: "", date: new Date(Date.UTC(2026, 11, 18)),
      subject: "props", body: "", refs: [], isMerge: false, isPullMerge: false, path: "trunk",
    };
    const side = (rev: string, path: string) => ({ kind: "rev" as const, rev, path });
    const file = (path: string, before: Props | undefined, after: Props | undefined) => ({
      left: { side: side("8", path), text: "same\n", props: before },
      right: { side: side("9", path), text: "same\n", props: after },
    });
    const out = formatCommitDiff({
      vcs: "svn",
      commit,
      files: [file("trunk/q.txt", new Map(), p({ color: "red" })), file("trunk/s.txt", p({ a: "1" }), p({ a: "1" })), file("trunk/t.txt", undefined, undefined)],
      folderProps: ["trunk"],
      tzOffset: 0,
    });
    const body = out.slice(out.indexOf("Index:"));
    assert.strictEqual(
      body,
      [
        "Index: trunk/q.txt",
        "=".repeat(67),
        "--- trunk/q.txt\t(revision 8)",
        "+++ trunk/q.txt\t(revision 9)",
        "",
        "Property changes on: trunk/q.txt",
        "_".repeat(67),
        "Added: color",
        "## -0,0 +1 ##",
        "+red",
        "\\ No newline at end of property",
        "",
        "(Properties of the folder trunk changed too; Stitch can't show folder properties.)",
        "",
      ].join("\n")
    );
  });
});
