// SVN versioned properties (svn:eol-style, svn:keywords, svn:mergeinfo, custom ones):
// a file's properties at a revision come from a file-revs-report (dav.ts), as
// changes; this folds them into a property list and renders one as a plain text
// document, a side of a property diff tab. (history/patch.ts prints property changes
// as `svn diff` does, for Copy Diff.) Pure functions (no vscode), so they're unit-tested.

/** Property name → value bytes (values may be binary). */
export type Props = Map<string, Uint8Array>;

/** Changes against an earlier list: a value is set, or removed (null). */
export type PropChanges = Map<string, Uint8Array | null>;

/** Applies changes in order to `props` (changed in place) and returns it. */
export function applyPropChanges(props: Props, changes: PropChanges): Props {
  for (const [name, value] of changes) {
    if (value === null) props.delete(name);
    else props.set(name, value);
  }
  return props;
}

/** svn orders properties by name, byte by byte. */
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A value for the diff tab: control characters (other than tab and newline) as \xNN, so nothing invisible differs. */
function shown(value: Uint8Array): string {
  let utf8: string | undefined;
  try {
    utf8 = new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    utf8 = undefined;
  }
  const hex = (n: number) => `\\x${n.toString(16).padStart(2, "0")}`;
  if (utf8 !== undefined) {
    return utf8.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, (c) => hex(c.charCodeAt(0)));
  }
  // Not UTF-8: printable ASCII as is, every other byte escaped.
  return Array.from(value, (b) => (b === 0x09 || b === 0x0a || (b >= 0x20 && b < 0x7f) ? String.fromCharCode(b) : hex(b))).join("");
}

/**
 * One side of a property diff tab: the properties sorted by name. A value without a
 * newline is shown on the property's line ("svn:eol-style = native"); one with newlines
 * (svn:ignore, svn:externals, svn:mergeinfo) below it, a line per line, indented, so
 * a diff shows which lines changed.
 */
export function renderProps(props: Props): string {
  if (props.size === 0) return "(no properties)\n";
  const out: string[] = [];
  for (const name of [...props.keys()].sort(byName)) {
    const text = shown(props.get(name)!);
    if (!text.includes("\n")) {
      out.push(text === "" ? `${name} =` : `${name} = ${text}`);
      continue;
    }
    out.push(`${name} =`);
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    for (const line of lines) out.push(`    ${line}`);
  }
  return out.join("\n") + "\n";
}
