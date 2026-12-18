import * as assert from "assert";
import * as path from "path";
import { Commit } from "../src/backend";
import { changedFileSpec, HistoryNavigation, newerSvnPath } from "../src/history/navigation";
import { HistorySpec, normalSpec } from "../src/history/scope";

const root = path.resolve("repo");
const file = normalSpec(path.join(root, "a.txt"), "git", root, "file");
const folder = normalSpec(file.scope.path, "git", root, "workingCopy");

describe("history navigation", function () {
  it("restores filters, scope, selected branch and the line change action in both directions", function () {
    const nav = new HistoryNavigation<string>();
    const a = { spec: file, ref: "HEAD" };
    const b = { spec: file, ref: "origin/main" };
    const c = { spec: { ...file, filters: { lines: { editor: { start: 2, end: 2 }, uncommitted: true } } }, uncommitted: "open diff", ref: b.ref };
    const d = { spec: { ...folder, filters: { dates: { from: "2025-01-01" } } }, ref: b.ref };
    assert.strictEqual(nav.move("back", a), undefined);
    nav.visit(a, b);
    nav.visit(b, c);
    nav.visit(c, d);
    assert.strictEqual(nav.move("back", d), c);
    assert.strictEqual(nav.move("back", c), b);
    assert.strictEqual(nav.move("back", b), a);
    assert.ok(!nav.canBack && nav.canForward);
    assert.strictEqual(nav.move("forward", a), b);
    assert.strictEqual(nav.move("forward", b), c);
    assert.strictEqual(nav.move("forward", c), d);
    assert.ok(nav.canBack && !nav.canForward);
  });

  it("ignores duplicate destinations and drops forward entries on a new search", function () {
    const nav = new HistoryNavigation();
    const a = { spec: file };
    const b = { spec: { ...file, filters: { text: "old()" } } };
    nav.visit(a, b);
    assert.strictEqual(nav.move("back", b), a);
    nav.visit(a, { spec: { ...file } });
    assert.ok(!nav.canBack && nav.canForward);
    nav.visit(a, { spec: folder });
    assert.ok(nav.canBack && !nav.canForward);
    assert.strictEqual(nav.move("forward", a), undefined);
  });

  it("skips a view that failed to load, going back and forward past it", function () {
    const nav = new HistoryNavigation();
    const a = { spec: file };
    const b = { spec: folder };
    const failed = {}; // what the extension passes for a view showing an error
    nav.visit(a, { spec: { ...file, filters: { message: "x" } } }); // this load then fails
    assert.strictEqual(nav.move("back", failed), a);
    assert.ok(!nav.canForward, "the failed view isn't a Forward step");
    nav.visit(a, { spec: { ...file, filters: { message: "y" } } }); // fails too
    nav.visit(failed, b);
    assert.strictEqual(nav.move("back", b), a, "Back from the next view skips the failed one");
    assert.strictEqual(nav.move("forward", a), b);
  });

  it("keeps only the last 50 views", function () {
    const nav = new HistoryNavigation();
    const entry = (i: number) => ({ spec: { ...file, filters: { message: String(i) } } });
    for (let i = 0; i < 55; i++) nav.visit(entry(i), entry(i + 1));
    for (let i = 55; i > 5; i--) assert.deepStrictEqual(nav.move("back", entry(i)), entry(i - 1));
    assert.ok(!nav.canBack);
  });
});

describe("changed-file history", function () {
  const commit = { rev: "a".repeat(40), parents: ["b".repeat(40)] } as Commit;
  it("opens ordinary unfiltered history for a current file, including moves within an SVN checkout", function () {
    const change = { path: "a.txt", status: "M" };
    assert.deepStrictEqual(changedFileSpec(folder.scope, commit, change, undefined, change), file);
    const moves = [
      { rev: "12", files: [{ oldPath: "trunk/b", path: "trunk/c", status: "R" }] },
      { rev: "9", files: [{ oldPath: "trunk/a", path: "trunk/b", status: "R" }] },
    ] as Commit[];
    assert.strictEqual(newerSvnPath("trunk/a", "8", moves), "trunk/c");
    const svn = changedFileSpec({ ...folder.scope, vcs: "svn" }, commit, change, "https://example.com/svn", { path: "c" });
    assert.deepStrictEqual(svn, normalSpec(path.join(root, "c"), "svn", root, "file"));
  });

  it("falls back to the selected revision when the current path is unknown", function () {
    const history = changedFileSpec(folder.scope, commit, { path: "new/name", status: "R100", oldPath: "old/name" })!;
    assert.strictEqual(history.scope.kind, "file");
    assert.strictEqual(history.scope.path, path.join(root, "new/name"));
    assert.strictEqual(history.at?.path, "new/name");
    assert.strictEqual(history.at?.rev, commit.rev);
    assert.deepStrictEqual(history.filters, {});
  });

  it("uses the last existing side for deletions, including SVN paths outside the checkout", function () {
    const deleted = { path: "gone/a.txt", status: "D" };
    const git = changedFileSpec(file.scope, commit, deleted)!;
    assert.strictEqual(git.at?.rev, commit.parents[0]);
    const remote = "https://example.com/svn";
    const svn = changedFileSpec({ ...folder.scope, vcs: "svn" }, { ...commit, rev: "32" }, { ...deleted, fromRev: "31" }, remote)!;
    assert.deepStrictEqual(svn.at, { path: deleted.path, rev: "31", remote });
    const nav = new HistoryNavigation();
    const withDates: HistorySpec = { ...svn, filters: { dates: { to: "2025-06-01" } } };
    nav.visit({ spec: svn }, { spec: withDates });
    assert.deepStrictEqual(nav.move("back", { spec: withDates })?.spec, svn);
    assert.deepStrictEqual(nav.move("forward", { spec: svn })?.spec, withDates);
  });
});
