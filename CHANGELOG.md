# Changelog

## 0.7.0

### Changed behaviour

- Update Project and smart operations now use Shelf by default. When changes are staged, they use Stash to preserve the index separately from the working tree.
- Cherry-picking commits published to protected branches adds the source hash by default. Turn this off with `ideagittool.cherryPick.addSource`.
- With the staging area enabled, `ideagittool.commit.allWhenEmpty` lets you commit all tracked changes when nothing is staged or checked. This option is off by default.

### Commit and Shelf

- Use the editor gutter to stage a change, commit it, amend the last commit or move the change to another changelist. Partially staged files have separate selection and diff previews in Staged and Unstaged.
- Configure a GPG signing key and additional commit checks, including cleanup and dependency diagnostics.
- Amend checks protected commits before writing to any selected repository. Cherry-pick keeps the remaining selection across conflicts.
- Move the Shelf to another folder, recover from an unavailable storage location and view stashes alongside shelves.

### Git Log, branches and remotes

- Open a log from a Git command, linearize merges and display GitHub Checks. Regular log tabs can reuse cached history pages.
- Clean up local branches, confirm force deletion of unmerged branches and restore deleted local branches during the session.
- Push selected commits onto the fetched remote branch. Review file changes across multiple commits in Push and Update Info. Rebased local commits are excluded from incoming updates.
- Configure tag fetching and optionally sync protected branch names from GitHub.

## 0.6.0

### Changed behaviour

- Update Project opens Update Info after every update, where it used to show a notification with a "View Commits" button. Turn it off with `ideagittool.update.showInfo`.
- `ideagittool.localHistory.retentionDays` now also accepts 0, which stops recording Local History. The lowest value used to be 1.
- Commit and Push follows `ideagittool.push.showDialogForCommitAndPush`: with "never" it pushes without the Push dialog when the branch is pushed to its own upstream, with "protected" only when the target is a protected branch. The default, "always", shows the dialog as before.

### Commit

- Select changes to commit by chunk or by line in a modified text file ("Select Changes to Commit…"). Unselected changes and already staged content are kept. Chunks of one file can go to different changelists.
- Optional staging area (`ideagittool.commit.stagingArea`, off by default): stage and unstage files and chunks, commit exactly the staged files that are checked, and compare HEAD, staged and local versions side by side with the staged version editable. Changelists are kept when switching back.
- Optional commit checks before committing: reformat code, optimize imports, analyze code, check new TODOs and run a VS Code task. All off by default; partial and staged commits are never rewritten. Commit and Push always checks before committing.
- "Save to Shelf" keeps the local changes when shelving.
- Amending an earlier commit offers the commits of the repository the selected files belong to and refuses an invalid target before anything is written.
- Cherry-picking selected files asks which changelist to put them in.

### Branches, push and update

- Protected branches (`ideagittool.protectedBranches`): no force push to them and no rewriting commits already published to them.
- A rejected push only updates the current branch when that branch is pushed to its own upstream.
- "Update Force-Pushed Branch" replays only the commits made after the old upstream.
- Interactive rebase refuses reordering and non-adjacent squashes when the history contains merge commits instead of silently ignoring them, and folds adjacent commits into the right one.
- Branch operations on several repositories check every repository first, report the result per repository and offer to undo the ones that succeeded when another one fails. "Branches have diverged" is shown when the repositories are not on the same branch.
- Optional automatic fetch in the background (`ideagittool.fetch.autoFetch`, off by default).
- Update Info shows the result of each repository after an update, with the commits of the selected one. It opens automatically after Update Project (`ideagittool.update.showInfo`, on by default).
- Checkout Tag or Revision asks which repository to use instead of taking the first one.

### Git Log

- Fold or expand a single linear branch by clicking it; "Go to Parent / Child Commit" offers a choice when there are several and works beyond the loaded rows.
- Search history for the text filter.
- Locating a commit in a long history can be cancelled and is no longer limited to a number of rows.
- A repository and its clone keep separate rows for the same commit; file actions use the versions of their own repository and refuse a selection that mixes repositories.
- Toolbar actions apply to the selected files only, like the context menu. A stale selection is cleared when the commit changes.
- "Show Only Affected Changes" works with several repositories.

### Fixes

- Reverting, getting and cherry-picking selected files no longer match sibling files whose names look like a pattern (for example `[id].ts` matching `i.ts`).
- An untracked folder no longer brings ignored files into a commit, a patch, a shelf or an AI commit message.
- Conflicts that cannot be merged as text are applied only when the dialog is confirmed, not before.
- A shelved changelist stays after an unshelve with conflicts until the conflicts are resolved.
- Local History no longer reverts a file when it could not be saved, keeps the last days with changes rather than calendar days, and lists files whose content was not stored.
- Resetting to the remote branch reports when the tracking branch could not be set.
- Branch deletion messages use the correct singular and plural forms.

## 0.5.6

- Keep the current Git Log filters and selection without showing a warning when a branch or commit falls outside the filtered results.

## 0.5.5

- Hide full repository paths in branch operations, repository pickers, Git Log tooltips and Git console command prefixes. Number repositories with the same name to distinguish them.

## 0.5.4

- Treat selected file names literally so Git operations on paths such as `[id].ts` leave matching siblings untouched.
- Keep shelf patches compatible with `diff.noprefix`, reject incomplete patches before changing files, and warn when local changes cannot be restored after an update.
- Restore pre-existing manual edits when discarding a partial merge and protect external edits made during the merge session.
- Use the original commit message for pure renames and report when a separate move commit succeeds but the following commit fails.
- Preserve hidden Git Log column positions during reordering and prevent modified mouse gestures from starting a column drag.

## 0.5.3

- Shorten branch deletion prompts by hiding repository paths and redundant remote labels. Show repository names only when deleting across multiple repositories.

## 0.5.2

- Hide deleted upstream branches in the Commit and Git Log views after pruning, including rows shared across repositories.
- Confirm branch deletions in one native dialog without opening editor tabs. Batch remote deletions, report partial failures, and allow restoring deleted local branches.

## 0.5.1

- Git log: drag a column sideways on the rows to move it, e.g. Date and Author before the graph and message, like IntelliJ; View Options ▸ Columns ▸ *Reset Column Order* restores the default (#41).
- Git log: with *References on the Left*, branch and tag labels sit between the graph and the commit message, so the graph no longer shifts on rows with labels (#41).
- Commit tool window: the icon in the Activity Bar shows the number of changed files, like VS Code's Source Control icon (#45).
- Commit tool window: *Stash Changes…* in the changes toolbar and in the Git submenu of the changes context menu, opening the Stash dialog for the repository of the selection (#42).
- Fetch and Update Project prune remote-tracking branches that were deleted on the remote, like IntelliJ: `ideagittool.fetch.prune` is now on by default, and the Fetch button of the Branches popup follows it too (#43).
- Local History: Git-ignored files are no longer recorded in workspaces opened through a symlinked directory or, on Windows, with a different drive letter case (#44).

## 0.5.0

- Commit tool window: *Generate Commit Message with AI*, for OpenAI-compatible endpoints and the Anthropic API (#22).
- Commit tool window: optional *Show Diff Preview*: a single click on a file shows its diff (#35).
- Commit tool window: button labels shorten with an ellipsis in a narrow panel (#34).
- Git log: it no longer opens on startup; turn on `ideagittool.log.openOnStartup` to bring that back (#27).
- Git log: dates use one fixed format, `2026/3/20, 17:00`.
- Shortcut hints use macOS glyphs (⌘D, ⌥⌘A) on macOS, and ⌫ deletes the selected item, like IntelliJ (#23).
- Context menus: submenus open on click and appear beside the parent menu (#25).
- Blame, file status and other per-file actions work in workspaces opened through a symlinked directory (#13).

## 0.4.3

- New setting `ideagittool.language` (`system` / `en` / `zh-cn`): choose the language of IdeaGitTool's views, dialogs and notifications independently of VS Code's display language. Reload the window after changing it. Labels contributed to VS Code's menus and Settings editor still follow the display language.
- Merge window: Cut, Copy and Paste work through the keyboard and the editor context menu, also in pop-out windows. The read-only side panes can be focused and support selecting and copying text.
- Shortcuts: Option+letter shortcuts on macOS now fire (Option+M Amend, Cmd+Option+K/Z/A/U, Option+G). Ctrl+K in the Commit view's changes tree focuses the commit message, and Ctrl+Alt+K no longer risks committing twice. `ideagittool.intellijShortcutsInEditor` also binds Ctrl+K to Commit everywhere; with it on, Ctrl+K no longer starts VS Code's Ctrl+K chords.
- Git log branches pane with several repositories and *Group by Repository* off: branches with the same name are merged into one row that lists its repositories, like IntelliJ (`dev (gvideo-hub, gvideo-task, console)`). Its actions (Checkout, Update, Push, Rebase, Merge, Compare, Delete, New Branch from…, favorites) run in each of those repositories. Branch names in the pane are no longer cut to make room for the hint.
- Git log branches pane: *Group by Directory* and *Group by Repository* exclude each other; turning one on turns the other off.
- Multi-root Git log: consecutive commits of one repository share a single continuous root color strip, like IntelliJ.

## 0.4.2

- Simplified Chinese UI: commands, settings, notifications, dialogs and all tool windows follow the VS Code display language (*Configure Display Language*), with IntelliJ's Chinese wording. English stays the default.
- Commit tool window: *Show Git Log* and *Show Git Console* buttons in the title bar.
- Git log: once a file's diff is open from the changes tree, a single click (or the arrow keys) on another file shows it in the same diff editor, like IntelliJ's diff preview tab.
- Git log: the "doesn't match the filters" warning names the branch (or a short hash) instead of the full hash.
- Text in the tool windows is no longer thinned on macOS (no `-webkit-font-smoothing: antialiased`), which made it look blurry on 1x screens.
- "vscode" appearance: the commit graph uses IntelliJ's light-theme brightness in light themes.

## 0.4.1

- Jump to Source from Diff via the editor context menu or F4, including native multi-file diff editors. Context-menu navigation uses the clicked file even when no text editor is active, and renamed files open their current working path.

## 0.4.0

- Popup menus (branch actions, context menus) stand out in themes whose menu colors match the sidebar, such as Tokyo Night Storm: a contrasting border, a theme-independent shadow, a slightly lifted background and a stronger highlighted item.
- Conflicts: when an operation stops with conflicts (merge, rebase, cherry-pick, revert, pull, update, checkout, Smart Merge / Smart Checkout restoring local changes, Unstash, Unshelve) the Conflicts dialog opens right away, like IntelliJ's GitConflictResolver; the notification ("Local changes were restored with conflicts", "Conflicts were not resolved during unstash", …) only appears when conflicts are left after the dialog is closed. Restored stash / shelf conflicts use IntelliJ's texts ("Uncommitted changes that were saved before merge have conflicts with files from feature", "Uncommitted changes from the stash" / "Changes from feature") and the saved changes stay on the left. Once the conflicts of a merge or rebase are all resolved, the merge is committed and the rebase continues. Smart Merge no longer tries to unstash in the middle of a conflicted merge: the changes are restored after the merge is finished.
- *Resolve Conflicts… (IdeaGitTool)* in the editor title and as a CodeLens above the first conflict marker of a file git reports unmerged.
- New setting `ideagittool.merge.handleConflicts` (`ask` / `always` / `never`): asked once per workspace whether IdeaGitTool should handle conflicts instead of VS Code's built-in conflict UI; with your consent it turns off `merge-conflict.codeLens.enabled`, `merge-conflict.decorators.enabled` and `git.mergeEditor`. Command *Restore VS Code's Built-in Merge Conflict UI* puts them back.
- File type icons for Go, Rust, Python, Ruby, PHP, Kotlin (kt / kts), Scala, Dart, Lua, R, Svelte and Elixir.
- Git log: the selected commit stays clearly visible, also when the log has no focus and in themes with low-contrast selection colors such as Tokyo Night Storm (accent bar on the left, selection color mixed with the theme accent), and the current-branch highlight is lighter and only shown when the log also contains commits outside the current branch, like IntelliJ.

## 0.3.0

- New **Branches** tab in the Commit tool window (next to Commit / Shelf / Stash) with the content and layout of IntelliJ's branches popup: search, Fetch, settings, Update Project… / Commit… / Push…, New Branch…, Checkout Tag or Revision…, Recent / Local / Remote / Tags grouped by directory, favorites, branch submenus. `Branches…` (Ctrl+Shift+`) opens it.
- The status bar widgets (Update Project, Push, branch, merge/rebase actions) and the `ideagittool.statusBar.enabled` setting are removed; their actions are in the Branches tab, the Commit tab banner and the Git menu.
- The Git log opens in the **Git** panel at the bottom by default (`ideagittool.log.showInEditor` is now off by default).
- Clickable elements in all views and dialogs show the hand cursor.
- Inline blame after the caret line ("author, date, time • subject"), like IntelliJ; setting `ideagittool.inlineBlame.enabled` (default on) and command *Toggle Inline Git Blame*.
- New setting `ideagittool.dialogs.openInNewWindow` (default off): dialogs and the merge window open in their own window.

## 0.2.0

- Native VS Code look by default (`ideagittool.appearance`: `vscode`); the IntelliJ look stays available as `intellij`. Layout and features are unchanged.
- IntelliJ's three-pane merge window and the iterative Conflicts dialog (Save and Close, Accept and Finish, gutter operations, magic resolve, collapse unchanged fragments).
- Local History, Create Patch dialog, Rollback File…, Remove from VCS, Revert Resolved, Copy Path/Reference….
- Git log: long edges, GPG signature column, diff preview, collapse linear branches, Not Cherry-Picked Commits, Show My Branches, multi-repository log, Drop / Extract Selected Changes, Add Commits to Remote Branch.
- Worktrees view, synchronous branch control, Update Project with Stash or Shelve, Reset to the Remote Branch, Update Force-Pushed Branch.
- Renamed to IdeaGitTool (command and setting ids `ideagittool.*`); new logo and activity bar icon.
- Simplified Chinese README.

## 0.1.0

- First version: Git log with graph, Commit tool window (changelists, shelf, stash), branches popup, push / update / pull / merge / rebase / interactive rebase / reset dialogs, conflicts, annotate and file history.
