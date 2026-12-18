import * as assert from "assert";
import { ChangedFile } from "../src/backend";
import { combineChanges, IncomingChange } from "../src/history/incoming";

/** "a.txt@1 → b.txt@9", "(none) → c.txt@9", "d.txt@1 → (none)". */
const show = (cs: IncomingChange[]) =>
  cs.map(({ left, right }) => {
    const side = (s: IncomingChange["left"]) => (s.kind === "rev" ? `${s.path}@${s.rev}` : "(none)");
    return `${side(left)} → ${side(right)}`;
  });

const m = (p: string): ChangedFile => ({ path: p, status: "M" });
const a = (p: string): ChangedFile => ({ path: p, status: "A" });
const d = (p: string): ChangedFile => ({ path: p, status: "D" });
const r = (from: string, to: string): ChangedFile => ({ path: to, status: "R", oldPath: from });
const c = (from: string, to: string): ChangedFile => ({ path: to, status: "C", oldPath: from });

describe("combining incoming changes", function () {
  it("lists each changed file once, from base to tip, sorted", function () {
    assert.deepStrictEqual(show(combineChanges([[m("b.txt"), m("a.txt")], [m("a.txt")]], "1", "9")), ["a.txt@1 → a.txt@9", "b.txt@1 → b.txt@9"]);
  });

  it("follows renames, also chained, and edits after them", function () {
    assert.deepStrictEqual(show(combineChanges([[r("a.txt", "b.txt")], [m("b.txt")], [r("b.txt", "c.txt")]], "1", "9")), ["a.txt@1 → c.txt@9"]);
  });

  it("shows added files as new, deleted ones as gone, and drops a file added and deleted again", function () {
    const got = combineChanges([[a("new.txt"), a("tmp.txt")], [d("old.txt")], [d("tmp.txt")]], "1", "9");
    assert.deepStrictEqual(show(got), ["(none) → new.txt@9", "old.txt@1 → (none)"]);
  });

  it("compares a file deleted and added again with the base version", function () {
    assert.deepStrictEqual(show(combineChanges([[d("a.txt")], [a("a.txt")]], "1", "9")), ["a.txt@1 → a.txt@9"]);
  });

  it("a rename whose old path gets a new file: two changes, nothing listed as gone", function () {
    assert.deepStrictEqual(show(combineChanges([[r("a.txt", "b.txt"), a("a.txt")]], "1", "9")), ["(none) → a.txt@9", "a.txt@1 → b.txt@9"]);
  });

  it("swapped names within one commit read the state before it", function () {
    assert.deepStrictEqual(show(combineChanges([[r("a.txt", "b.txt"), r("b.txt", "a.txt")]], "1", "9")), ["b.txt@1 → a.txt@9", "a.txt@1 → b.txt@9"]);
  });

  it("a copy is a new file, or the file's earlier name in a single file's history", function () {
    assert.deepStrictEqual(show(combineChanges([[c("a.txt", "b.txt")]], "1", "9")), ["(none) → b.txt@9"]);
    assert.deepStrictEqual(show(combineChanges([[c("a.txt", "b.txt")]], "1", "9", true)), ["a.txt@1 → b.txt@9"]);
  });

  it("a file renamed and then deleted shows as deleted at its base path", function () {
    assert.deepStrictEqual(show(combineChanges([[r("a.txt", "b.txt")], [d("b.txt")]], "1", "9")), ["a.txt@1 → (none)"]);
  });
});
