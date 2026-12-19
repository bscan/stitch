# Changelog

## 0.0.11

- **SVN property changes show up in history.** A revision that changed only a file's properties (`svn:eol-style`, `svn:keywords`, `svn:executable`, custom ones) is marked "properties only", and clicking it shows the properties before and after instead of an empty diff. When the text changed too, the row says "+ properties" and right-click → **Diff Properties** shows them. A commit's multi-diff editor adds a "*file* (properties)" entry for each file whose properties changed. **Copy Diff** adds a "Property changes on:" section to each file, as `svn diff -c` prints it. A folder or working-copy history lists folders whose properties changed (`svn:mergeinfo`, `svn:ignore`) under the commit; Stitch can't show their values. Such a commit used to say only "No files changed (properties only)".
- **Text added or removed** finds changes to the number of occurrences of a literal string in a file, including code that's gone. SVN reuses the batched line-history search.
- **Date range** filters files, folders and working copies by one day, an inclusive range or an open-ended range in local time. On SVN a search ends at the range's first day instead of offering to search further back.
- **Back and Forward** in the history title revisit files you had open and previous scopes, filters, starting branches and changed-file histories. Going back to another file holds its history until you clear it. A view that failed to load isn't a step.
- **Show File History** on a changed file opens its unfiltered history, including newer and incoming changes. Deleted files open at the last version before deletion.
- **Compare with incoming changes**: click the working-copy separator to compare against server HEAD or Git upstream in one diff.
- **Incoming filter results** now flag a truncated SVN page even when it has no matches. A revision found in the incoming list no longer gets a contradictory missing-revision message.
- **Filter to one revision or commit.** The Filter button has a new **Revision…** (SVN: `1234` or `r1234`) or **Commit…** (Git: a hash, or its first 4 or more digits) entry. It always looks at the whole working copy (Git: repository): setting it widens the scope and drops a line or text filter, and choosing a narrower scope removes it. The history then shows just that revision, or says it isn't there. On SVN, a revision your working copy doesn't have yet shows in the incoming list. It combines with the author and message filters. You can look up Git merges by hash and follow SVN folders back through copies and renames.
- **SVN line history searches harder.** Each search now looks through up to 1000 revisions before it pauses (or until it has a page of matches, reaches the revision that added the lines, or 10 seconds pass). It used to pause about 20 revisions after its first match, which could hide older changes to the lines.
- **Clearer row when a search pauses.** It used to say "No older revisions changed these lines back to r18", which read like the end. It now says **Search further back…** with "searched back to r18" beside it; the end of a search still says there's nothing older.
- **"Copy Revision" is now "Copy Revision Number" (SVN) or "Copy Commit Hash" (Git)** in the right-click menu, to say what it copies.
- **Copy Diff on a whole commit.** In a folder or working-copy history, right-click a commit and **Copy Diff** copies its details and the diff of every file it changed (it used to be only on files and on file-history commits). SVN diffs include moves, copies and empty files even when the text stays the same.
- **The Filter button works with no file open** (or with a file outside git and SVN). It used to say "Open a file under git or SVN first."; it now lets you pick a workspace folder (each root of a multi-root workspace) or another working copy in the workspace.
- **Fixed: files an SVN merge added showed the wrong diff.** Under a merge's "Changed files", a file the branch added and then edited had the "added" icon, but clicking it showed only the later edit. svn records such a file as a copy from the branch at the revision that added it. It now opens as a new file. A file the merge replaced shows as modified, compared with the version before the merge.

## 0.0.10

- **SVN line history is much faster on large files and slow servers.** It now fetches revisions the way `svn blame` does: one request per 50 revisions, each sent as a delta from the one before, instead of downloading the whole file once per revision. If the server can't, or the request fails, Stitch goes back to the old way for that repository until you refresh.

## 0.0.9

- **SVN line history searches further by itself.** It used to stop after 30 revisions, often before finding anything, so you had to keep clicking **Search further**. Now each search looks through at least 200 revisions, keeps going until it finds a revision that changed the lines, and then looks 20 revisions past it. Matches show up while it searches. It stops early once it has traced the lines back to the revision that added them or has a full page, and any search pauses after 10 seconds on a slow server.
- **Line history ends when you switch files.** Switching to another file clears a line history and the view follows the new file, so you don't need to press Clear after each lookup. Folder, working-copy and author/message views still stay until you clear them.

## 0.0.8

- **History of a folder or a whole working copy.** Right-click a folder in the Explorer and choose **Stitch: Show History**, or pick the scope with the new **Filter** button. Clicking a commit opens all its files in that folder in one multi-diff editor. Set `stitch.history.follow` to `workingCopy` to always see the active file's whole working copy.
- **History of lines**: right-click a line, or select several, and choose **Stitch: Show Git History** (or SVN). Git uses `git log -L`; SVN compares revisions one by one and shows how far back it has searched.
- **Filter by author or message** (Filter button), or right-click a commit for **Only This Author**. Filters list every matching commit, branch commits included. An active filter is flagged by a warning-colored first row and "Filtered ·" in the view title.
- **History from the Explorer**: **Stitch: Show History** on a file shows its history without opening it.
- **Other repositories** in the workspace are listed in the Filter menu.
- While the view shows a chosen scope or filter it stays put when you switch files; **Clear** (✕) follows the editor again.

## 0.0.7

- Fixed: after `svn update`, SVN gutter markers could keep showing the changes that came in as if they were local edits, until the window was reloaded. They now clear as soon as the updated file reloads, and at the latest on the next file switch or window focus. This mostly affected updates run from VS Code's integrated terminal.

## 0.0.6

- **Unpushed** marker (Git): commits on your branch that its upstream doesn't have yet are tagged "unpushed", also on later pages and under expanded merges. A separator (`──── upstream: origin/main ────`) sits between them and the commits the upstream has. Like incoming commits, this reflects the last fetch.
- **Revert Change** for SVN gutter diffs: click a gutter marker, then the revert button in the peek, to put that change back to BASE. It edits the editor only and doesn't save, so the file on disk is unchanged until you save, and Undo brings the change back.
- Switching back to a Git file is instant: its history, changed files and merge counts are reused while its branch and upstream haven't moved (a commit, pull, checkout or fetch loads it again). **Refresh** always reloads.
- Faster SVN history when opening several files in a row: the server's newest revision number is reused for 60 seconds (was 10), which saves one request per file. **Refresh** always asks again.
- Fixed: SVN history now follows a file through a revision that moved or copied its folder (or created its branch) and edited the file in the same commit. Before, diffs for that revision and older ones failed with "not found", and so could **Load more**.
- Fixed: **Refresh** (and changing a Stitch setting) on an SVN file no longer leaves the view stuck on "Reloading…" when a diff tab or the Settings editor is active.
- Fixed: switching quickly between files no longer lets a slow lookup for the file you left replace the history of the file you are on.

## 0.0.5

- New extension icon.

## 0.0.4

- The SVN **Open Changes** editor button now uses a different icon from the built-in Git one, so the two can be told apart when both appear (for example, when a stray `.git` folder sits in an SVN working copy).
- The Stitch History view no longer has a Collapse All button. Nothing in the view expands on its own, so it was rarely needed.
- New marketplace name, Stitch: SVN & Git File History, with a clearer description and search keywords.

## 0.0.3

- **Copy Diff** (right-click a history row, or a file under a commit): copies the commit's details and a unified diff of just that file, in `git log -p` style for Git and `svn log` + `svn diff` style for SVN.
- SVN `wc.db` is now read with VS Code's built-in SQLite, read-only and without locks, in a separate thread. Only the parts a lookup needs are read, instead of the whole database, which is much faster for large working copies on network drives. A stuck network share no longer freezes the extension.
- Damaged or incomplete working copies show a message in the Stitch History view suggesting `svn cleanup`, rather than a popup.
- `stitch.logLimit` now defaults to 40 entries per page (was 50).
- Requires VS Code 1.101 or newer.

## 0.0.2

- **Fetch** button (Git, cloud icon in the view title): fetches your branch's upstream so incoming commits are current. It doesn't prune, run hooks or prompt for credentials. It's offered only in trusted workspaces, and not for repositories on network paths.
- The view title notes a stale fetch (`main.c · fetched 3 d ago`, or `never fetched`). It never shows while autofetch is running.
- An empty `.git` folder no longer hides an SVN working copy.
- SVN diffs show the file's working-copy path.
- History rows no longer show the revision (it's in the tooltip).

## 0.0.1

- Stitch History view for any opened file, Git or SVN, with or without a workspace folder.
- Git: trunk view with expandable merges, rename tracking, paging, and incoming commits from the upstream branch.
- SVN: gutter diffs, Open Changes and keyword expansion for 1.4–1.14 working copies, read from `.svn/` with no svn binary.
- SVN history over http(s): renames, merges that expand like `svn log -g`, incoming revisions, and `svn://` URL mapping.
- Changed files per commit, author bubbles, a Stitch output channel, and support for Restricted Mode.
