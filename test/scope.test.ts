// History scope and filters: the pure parts (line mapping, scopes, filter matching,
// finding a workspace's repositories).
import * as assert from "assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import * as path from "path";
import { Commit } from "../src/backend";
import { mapRange, textLines } from "../src/history/patch";
import {
  dateBounds,
  dateRangeText,
  endText,
  filterSummary,
  folderScope,
  hasFilters,
  isInside,
  matchesFilters,
  normalSpec,
  parseDateRange,
  parseRevision,
  releasedBy,
  sameSpec,
  scopeContains,
  scopeName,
  scopesFor,
  withRevision,
} from "../src/history/scope";
import { childRepositories, findRepositories } from "../src/repos";
import { Resolver } from "../src/resolver";

const lines = (n: number, edit: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

describe("mapRange (line ranges through a diff)", function () {
  it("keeps the range when nothing changed", function () {
    assert.deepStrictEqual(mapRange(lines(10), lines(10), { start: 3, end: 5 }), { range: { start: 3, end: 5 }, changed: false });
  });

  it("reports an edit inside the range, and the range is unchanged", function () {
    assert.deepStrictEqual(mapRange(lines(10, { 4: "edited" }), lines(10), { start: 3, end: 5 }), { range: { start: 3, end: 5 }, changed: true });
  });

  it("keeps an edited line in the range wherever it sits, so the range doesn't shrink", function () {
    for (const at of [3, 4, 5]) {
      assert.deepStrictEqual(mapRange(lines(10, { [at]: "edited" }), lines(10), { start: 3, end: 5 }), { range: { start: 3, end: 5 }, changed: true }, `line ${at}`);
    }
    assert.deepStrictEqual(mapRange(lines(10, { 4: "edited" }), lines(10), { start: 4, end: 4 }), { range: { start: 4, end: 4 }, changed: true });
    // Two lines replaced by three: the range covers both old lines.
    const newer = lines(10).replace("line 4\nline 5\n", "x\ny\nz\n");
    assert.deepStrictEqual(mapRange(newer, lines(10), { start: 5, end: 5 }), { range: { start: 4, end: 5 }, changed: true });
  });

  it("ignores edits outside the range and shifts it over lines added or removed above", function () {
    const older = lines(10);
    const newer = "new a\nnew b\n" + older.replace("line 9\n", "line nine\n");
    // Lines 5–7 now are lines 3–5 before.
    assert.deepStrictEqual(mapRange(newer, older, { start: 5, end: 7 }), { range: { start: 3, end: 5 }, changed: false });
    const fewer = older.replace("line 1\n", "");
    assert.deepStrictEqual(mapRange(fewer, older, { start: 2, end: 3 }), { range: { start: 3, end: 4 }, changed: false });
  });

  it("counts lines inserted or removed between range lines, not at its edges", function () {
    const older = lines(10);
    const inserted = older.replace("line 5\n", "line 5\ninserted\n");
    assert.deepStrictEqual(mapRange(inserted, older, { start: 4, end: 7 }), { range: { start: 4, end: 6 }, changed: true });
    assert.deepStrictEqual(mapRange(inserted, older, { start: 7, end: 8 }), { range: { start: 6, end: 7 }, changed: false });
    const removed = older.replace("line 5\n", "");
    // Lines 4–5 now are 4 and 6 before: line 5 was removed from between them.
    assert.deepStrictEqual(mapRange(removed, older, { start: 4, end: 5 }), { range: { start: 4, end: 6 }, changed: true });
    // Removed right above the range: not part of it.
    assert.deepStrictEqual(mapRange(removed, older, { start: 5, end: 6 }), { range: { start: 6, end: 7 }, changed: false });
  });

  it("has no older range when every line of it is new", function () {
    const older = lines(5);
    const newer = older.replace("line 3\n", "line 3\nnew 1\nnew 2\n");
    assert.deepStrictEqual(mapRange(newer, older, { start: 4, end: 5 }), { range: undefined, changed: true });
    assert.deepStrictEqual(mapRange(newer, "", { start: 1, end: 2 }), { range: undefined, changed: true });
  });

  it("ignores line endings and clamps the range to the file", function () {
    assert.deepStrictEqual(mapRange(lines(5).replace(/\n/g, "\r\n"), lines(5), { start: 2, end: 9 }), { range: { start: 2, end: 5 }, changed: false });
    assert.deepStrictEqual(mapRange(lines(3), lines(3), { start: 7, end: 9 }), { changed: false });
    assert.deepStrictEqual(textLines("a\r\nb"), ["a", "b"]);
  });
});

describe("history scopes", function () {
  const root = path.resolve("/wc");
  const file = path.join(root, "src", "history", "view.ts");

  it("lists the file, its folders up to the working copy, then the working copy", function () {
    const scopes = scopesFor(file, "git", root);
    assert.deepStrictEqual(scopes.map((s) => [s.kind, scopeName(s)]), [
      ["file", "view.ts"],
      ["folder", "src/history"],
      ["folder", "src"],
      ["workingCopy", "wc"],
    ]);
    assert.deepStrictEqual(scopesFor(path.join(root, "a.txt"), "svn", root).map((s) => s.kind), ["file", "workingCopy"]);
  });

  it("treats the working copy's root folder as the working-copy scope", function () {
    assert.strictEqual(folderScope("git", root, root).kind, "workingCopy");
    assert.strictEqual(folderScope("git", root, path.join(root, "src")).kind, "folder");
  });

  it("knows which files a scope covers", function () {
    const src = folderScope("git", root, path.join(root, "src"));
    assert.ok(scopeContains(src, file));
    assert.ok(!scopeContains(src, path.join(root, "srcx", "a.ts")));
    assert.ok(!scopeContains(src, path.join(root, "README.md")));
    assert.ok(scopeContains({ kind: "file", vcs: "git", root, path: file }, file));
    assert.ok(!isInside(path.resolve("/other/x"), root));
  });

  it("compares a spec with the normal view (follow setting, scope, filters)", function () {
    const normal = normalSpec(file, "git", root, "file");
    assert.ok(sameSpec({ scope: { kind: "file", vcs: "git", root, path: file }, filters: {} }, normal));
    assert.ok(!sameSpec({ scope: normal.scope, filters: { message: "fix" } }, normal));
    const wc = normalSpec(file, "svn", root, "workingCopy");
    assert.deepStrictEqual(wc.scope, { kind: "workingCopy", vcs: "svn", root, path: root });
    assert.ok(sameSpec({ scope: folderScope("svn", root, root), filters: {} }, wc));
  });

  it("distinguishes text, date bounds and historical starting points in the source cache", function () {
    const normal = normalSpec(file, "svn", root, "file");
    const at = { rev: "5", path: "trunk/a.txt", remote: "https://example.org/svn" };
    const historical = { ...normal, at };
    assert.ok(!sameSpec(normal, historical));
    assert.ok(!sameSpec(historical, { ...normal, at: { ...at, rev: "6" } }));
    assert.ok(!sameSpec(historical, { ...normal, at: { ...at, path: "branches/a.txt" } }));
    assert.ok(!sameSpec(historical, { ...normal, at: { ...at, remote: "https://example.org/other" } }));
    const text = { text: "Timeout" };
    assert.ok(hasFilters(text));
    assert.ok(!sameSpec({ ...normal, filters: text }, { ...normal, filters: { text: "timeout" } }));
    const dates = { dates: { from: "2024-01-01" } };
    assert.ok(hasFilters(dates));
    assert.ok(!sameSpec({ ...normal, filters: dates }, { ...normal, filters: { dates: { to: "2024-01-01" } } }));
  });

  it("reads local calendar days and ranges with either end open", function () {
    assert.deepStrictEqual(parseDateRange("2024-02-29"), { from: "2024-02-29", to: "2024-02-29" });
    assert.deepStrictEqual(parseDateRange(" 2024-02-29 .. 2024-03-01 "), { from: "2024-02-29", to: "2024-03-01" });
    assert.deepStrictEqual(parseDateRange("2024-02-29.."), { from: "2024-02-29" });
    assert.deepStrictEqual(parseDateRange("..2024-03-01"), { to: "2024-03-01" });
    for (const text of ["2024-02-29", "2024-02-29..2024-03-01", "2024-02-29..", "..2024-03-01"]) {
      assert.strictEqual(dateRangeText(parseDateRange(text)!), text);
    }
    for (const text of ["", "..", "2023-02-29", "2024-4-30", "2024-12-00", "..2024-04-31", "2024-13-01..", "2024-01-02..2024-01-01", "2024-01-01...."]) {
      assert.strictEqual(parseDateRange(text), undefined, text);
    }
  });

  it("includes the entire last local day, even across daylight saving changes", function () {
    // These are the 23- and 25-hour days when tested in America/New_York.
    for (const day of ["2024-03-10", "2024-11-03"]) {
      const dates = parseDateRange(day)!;
      const start = new Date(day + "T00:00:00").getTime();
      const end = new Date(day + "T23:59:59.999").getTime();
      assert.deepStrictEqual(dateBounds(dates), { from: start / 1000, to: Math.floor(end / 1000) });
      const commit = (ms: number) => ({ date: new Date(ms), subject: "Fix" }) as Commit;
      assert.ok(!matchesFilters(commit(start - 1), { dates }));
      assert.ok(matchesFilters(commit(start), { dates, message: "fix" }));
      assert.ok(matchesFilters(commit(end), { dates }));
      assert.ok(!matchesFilters(commit(end + 1), { dates }));
      assert.ok(matchesFilters(commit(start - 1), { dates: { to: day } }));
      assert.ok(matchesFilters(commit(end + 1), { dates: { from: day } }));
    }
  });

  it("matches author and message filters like the git side does (any case, part of the text)", function () {
    const c = { author: "Brian Smith", email: "brian@example.com", subject: "Fix the parser", body: "PROJ-12" } as Commit;
    assert.ok(matchesFilters(c, { author: { text: "brian" } }));
    assert.ok(matchesFilters(c, { author: { text: "EXAMPLE.COM" } }));
    assert.ok(!matchesFilters(c, { author: { text: "Brian" , exact: true } }));
    assert.ok(matchesFilters(c, { author: { text: "Brian Smith", exact: true } }));
    assert.ok(matchesFilters(c, { message: "proj-12" }));
    assert.ok(!matchesFilters(c, { message: "proj-13" }));
    assert.ok(!matchesFilters(c, { author: { text: "brian" }, message: "nope" }));
  });

  it("widens a revision filter to the whole working copy", function () {
    const root = path.join(tmpdir(), "wc");
    const file = path.join(root, "src", "a.txt");
    const spec = {
      scope: { kind: "file" as const, vcs: "svn" as const, root, path: file },
      filters: { lines: { range: { start: 1, end: 2 }, editor: { start: 1, end: 2 }, uncommitted: false }, text: "x", message: "fix" },
      at: { rev: "5", path: "src/a.txt" },
    };
    const set = withRevision(spec, "12");
    assert.deepStrictEqual(set, { scope: { kind: "workingCopy", vcs: "svn", root, path: root }, filters: { message: "fix", revision: "12" } });
    const cleared = withRevision(set, undefined);
    assert.deepStrictEqual(cleared, { scope: set.scope, filters: { message: "fix" } });
  });

  it("reads a revision number (svn) or a hash (git) and matches it", function () {
    assert.strictEqual(parseRevision(" r1234 ", "svn"), "1234");
    assert.strictEqual(parseRevision("R007", "svn"), "7");
    assert.strictEqual(parseRevision("0", "svn"), undefined);
    assert.strictEqual(parseRevision("abc", "svn"), undefined);
    assert.strictEqual(parseRevision("ABCDEF1", "git"), "abcdef1");
    assert.strictEqual(parseRevision("abc", "git"), undefined);
    assert.strictEqual(parseRevision("--output=x", "git"), undefined);
    assert.strictEqual(parseRevision("a".repeat(41), "git"), undefined);
    const svnRev = { rev: "123", author: "brian", email: "", subject: "x", body: "" } as Commit;
    assert.ok(matchesFilters(svnRev, { revision: "123" }));
    assert.ok(!matchesFilters(svnRev, { revision: "12" }));
    assert.ok(!matchesFilters(svnRev, { revision: "123", author: { text: "someone" } }));
    const gitRev = { rev: "0123456789abcdef0123456789abcdef01234567", author: "b", email: "", subject: "x", body: "" } as Commit;
    assert.ok(matchesFilters(gitRev, { revision: "0123456" }));
    assert.ok(matchesFilters(gitRev, { revision: gitRev.rev }));
    assert.ok(!matchesFilters(gitRev, { revision: "123456" }));
  });

  it("describes filters and the end of a filtered list", function () {
    const f = { author: { text: "<b@x>", exact: true, label: "Brian" }, message: "fix", lines: { editor: { start: 3, end: 5 }, uncommitted: false } };
    assert.strictEqual(filterSummary(f, "git"), "lines 3–5 · author Brian · message “fix”");
    assert.strictEqual(filterSummary({ revision: "1234" }, "svn"), "r1234");
    assert.strictEqual(filterSummary({ revision: "0123456789abcdef", message: "fix" }, "git"), "0123456 · message “fix”");
    assert.strictEqual(endText({ revision: "12" }, "svn"), "No revision r12 in this history");
    assert.strictEqual(endText({ revision: "abcdef12", author: { text: "brian" } }, "git"), "No commit abcdef1 in this history by brian");
    assert.strictEqual(endText({ author: { text: "brian" } }, "git"), "No more commits by brian");
    assert.strictEqual(endText({ lines: { editor: { start: 1, end: 1 }, uncommitted: false } }, "svn"), "No older revisions changed these lines");
    const text = { text: "timeout = 30", dates: parseDateRange("2024-02-29") };
    assert.strictEqual(filterSummary(text, "git"), "added or removed “timeout = 30” · on 2024-02-29");
    assert.strictEqual(endText(text, "svn"), "No more revisions adding or removing “timeout = 30” on 2024-02-29");
    assert.strictEqual(filterSummary({ dates: { from: "2024-02-01", to: "2024-03-01" } }, "svn"), "from 2024-02-01 through 2024-03-01");
    assert.strictEqual(endText({ lines: f.lines, dates: { to: "2024-03-01" } }, "git"), "No more commits changing lines 3–5 through 2024-03-01");
  });
});

describe("finding a workspace's repositories", function () {
  let dir: string;
  const git = (p: string) => {
    mkdirSync(path.join(p, ".git"), { recursive: true });
    writeFileSync(path.join(p, ".git", "HEAD"), "ref: refs/heads/main\n");
  };
  const svn = (p: string) => mkdirSync(path.join(p, ".svn"), { recursive: true });

  before(function () {
    dir = mkdtempSync(path.join(tmpdir(), "stitch-repos-"));
    // Two repositories side by side, one with a nested folder.
    git(path.join(dir, "one"));
    mkdirSync(path.join(dir, "one", "sub", "deep"), { recursive: true });
    svn(path.join(dir, "two"));
    // A folder holding several repositories, plus a plain folder and a hidden one.
    git(path.join(dir, "many", "a"));
    svn(path.join(dir, "many", "b"));
    mkdirSync(path.join(dir, "many", "plain"));
    git(path.join(dir, "many", ".hidden"));
    // A repository inside a nested folder of "many": not an immediate child, so not found.
    git(path.join(dir, "many", "plain", "nested"));
  });

  after(function () {
    rmSync(dir, { recursive: true, force: true });
  });

  const rel = (ms: { kind: string; dir: string }[]) => ms.map((m) => `${m.kind}:${path.relative(dir, m.dir)}`);

  it("two repositories as workspace folders", async function () {
    assert.deepStrictEqual(rel(await findRepositories([path.join(dir, "one"), path.join(dir, "two")], new Resolver())), ["git:one", "svn:two"]);
  });

  it("a workspace folder inside a repository finds that repository", async function () {
    assert.deepStrictEqual(rel(await findRepositories([path.join(dir, "one", "sub")], new Resolver())), ["git:one"]);
  });

  it("a workspace folder holding several repositories finds each (not recursively)", async function () {
    assert.deepStrictEqual(rel(await findRepositories([path.join(dir, "many")], new Resolver())), ["git:many/a", "svn:many/b"]);
    assert.deepStrictEqual(rel(await childRepositories(path.join(dir, "many"))), ["git:many/a", "svn:many/b"]);
  });

  it("lists a repository once when folders overlap", async function () {
    const found = await findRepositories([path.join(dir, "one"), path.join(dir, "one", "sub"), dir], new Resolver());
    assert.deepStrictEqual(rel(found), ["git:one", "svn:two"]);
  });
});

describe("releasedBy", function () {
  const root = path.resolve("/wc");
  const a = path.join(root, "src", "a.c");
  const b = path.join(root, "src", "b.c");
  const file = { kind: "file" as const, vcs: "svn" as const, root, path: a };
  const lines = { range: { start: 3, end: 5 }, editor: { start: 3, end: 5 }, uncommitted: false };
  it("ends a line filter when the editor switches to another file", function () {
    assert.strictEqual(releasedBy({ scope: file, filters: { lines } }, b), true);
    assert.strictEqual(releasedBy({ scope: file, filters: { lines, author: { text: "ann" } } }, b), true);
  });
  it("keeps it for the same file", function () {
    assert.strictEqual(releasedBy({ scope: file, filters: { lines } }, a), false);
  });
  it("keeps other held views", function () {
    assert.strictEqual(releasedBy({ scope: file, filters: { author: { text: "ann" } } }, b), false);
    assert.strictEqual(releasedBy({ scope: { ...file, kind: "folder", path: path.join(root, "src") }, filters: {} }, b), false);
    assert.strictEqual(releasedBy({ scope: { ...file, kind: "workingCopy", path: root }, filters: { message: "fix" } }, path.join(root, "x.c")), false);
  });
});
