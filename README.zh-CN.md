# IdeaGitTool

[English](README.md) | 简体中文

在 VS Code 里使用 IntelliJ 的 Git 工作流。

如果你从 JetBrains IDE 转到 VS Code，又怀念它的 Git 工具，这个插件可以把它们带过来，菜单、文案和快捷键都保持一致。它复刻了 [Rebased](https://github.com/detachhead/rebased)（基于 IntelliJ 平台的独立 Git 客户端）的界面，可以和 VS Code 自带的 Git 同时使用。默认跟随 VS Code 主题，也可以切换为 IntelliJ New UI 外观。

> 插件界面沿用 IntelliJ 的英文文案，下文提到的菜单、按钮名称都按界面上的原文写出。

![](docs/image/20261102183431.jpg)
![](docs/image/20261102185743.jpg)

## 为什么用它

- **用三栏合并窗口解决冲突。** 合并、变基或 cherry-pick 停下来时，直接弹出冲突对话框：Yours、可编辑的 Result 和 Theirs 并排显示，还可以一键解决所有简单冲突。
- **在日志里改历史。** 在提交图上右键，就能 fixup、squash、drop、改提交信息，或开始交互式变基。
- **勾选哪些文件就提交哪些。** 默认不用管暂存区，用 changelist 和 shelf 把不同的工作分开；需要时可以在设置里启用暂存区。

此外还有 Local History、行内 blame、多仓库日志、worktree，以及一个显示所有 git 命令的控制台。完整列表见[功能](#功能)。

## 安装

```
code --install-extension ideagittool.ideagittool
```

也可以在扩展视图里搜索 **IdeaGitTool**，或打开[插件市场页面](https://marketplace.visualstudio.com/items?itemName=ideagittool.ideagittool)安装。插件市场发布新版本后，VS Code 会自动更新。

**环境要求：** VS Code 1.90 或更高版本；Git 2.25 或更高版本，并已加入 `PATH`（也可以在设置 `ideagittool.gitPath` 里指定 git 路径）。Log 里不动工作区直接改提交的操作（Drop / Extract Selected Changes、Add Commits to Remote Branch、Push Selected Commits）需要 Git 2.40 或更高版本；Rebase 的 `--update-refs` 选项需要 Git 2.38 或更高版本。

### 用 .vsix 安装包安装

1. 从本仓库的 `releases/` 目录下载 [`ideagittool-0.5.1.vsix`](https://github.com/PGshen/vs-idea-gittool/raw/master/releases/ideagittool-0.5.1.vsix)。
2. 任选一种方式安装：
   - 在 VS Code 里打开扩展视图（Ctrl+Shift+X / Cmd+Shift+X），点顶部的 `⋯` 菜单，选 **Install from VSIX…**（从 VSIX 安装），再选中下载的文件。
   - 或者在终端里运行：
     ```
     code --install-extension ideagittool-0.5.1.vsix
     ```
3. 如果 VS Code 提示重新加载窗口，点确定即可。

升级时用同样的方式安装新版本的 .vsix。卸载时在扩展视图里找到 **IdeaGitTool**，选择 **卸载**。

### 从源码构建安装

```
git clone https://github.com/PGshen/vs-idea-gittool.git
cd vs-idea-gittool
npm install
npm run package                                  # 生成 ideagittool-<version>.vsix
code --install-extension ideagittool-*.vsix
```

## 开始使用

- 打开一个包含 Git 仓库的文件夹，活动栏里会出现 **IdeaGitTool** 图标（Commit / Shelf / Stash / Branches）。使用 **Show Git Log** 打开日志。默认不自动打开；如需启动时打开，启用 `ideagittool.log.openOnStartup`。
- **Branches** 标签页（Ctrl+Shift+`）就是 IntelliJ 的分支弹出菜单：Update Project…、Commit…、Push…、New Branch…，以及所有本地、远程分支和标签及其操作。
- IdeaGitTool 可以和 VS Code 自带的 Git 扩展同时使用，不需要禁用任何东西。
- IntelliJ 快捷键默认开启，会覆盖部分 VS Code 快捷键（例如 Ctrl+T）。想保留 VS Code 的快捷键，关闭设置 `ideagittool.intellijShortcuts` 即可（见"设置"一节）。

## 功能

**Git 日志**（默认在底部的 **Git** 面板中；设置 `ideagittool.log.showInEditor` 可改为像 Rebased 一样在编辑器区域打开）
- 提交图：IntelliJ 的分支线配色、分支/标签标记、当前分支高亮，滚动时按需加载。
- 日志默认按提交日期排序。*Linearize Merges* 只在完整提交图中生效，且需同时关闭 *First Parent* 和 *No Merges*。
- *按命令显示 Git 日志…* 支持分支和路径筛选。选择分支可以缩小 `--all` 的范围。命令已限定修订范围或路径时，对应筛选项会禁用。
- *推送选中的提交…* 和 *将提交添加到远程分支…* 会先获取目标分支，在最新远程提交上仅重放所选提交，确认预览后执行普通推送。即使日志使用 `--reverse`，也会先处理父提交。如果远程再次前进导致拒推，请重新预览后再推送。
- 过滤栏：*Text or hash*（支持正则、区分大小写），Branch、User、Date、Paths 过滤；Graph Options（By Commit Date / Topologically / Linearize Merges、First Parent、No Merges）；View Options；Go to Hash/Branch/Tag；可开多个日志标签页（Alt+G）。
- 分支面板：HEAD / Local / Remote / Tags，收藏、领先/落后计数、按目录分组，完整的分支右键菜单。
- 所选提交的变更文件列表，以及提交详情面板（"In N branches … Show all"）。
- 提交右键菜单：Copy Revision Number、Create Patch、Cherry-Pick、Checkout、Show Repository at Revision、Compare、Reset Current Branch to Here、Revert、Undo Commit、Edit Commit Message、Fixup、Squash Into、Drop、Squash Commits、Interactively Rebase from Here、Push All up to Here、New Branch、New Tag、Go to Child/Parent。
- 文件历史（File History）、Show History for Selection、Annotate with Git Blame、与指定版本 / 分支或标签比较。
- 行内提交信息（Inline blame）：在光标所在行的行尾，用浅色斜体显示"提交者, 日期, 时间 • 提交描述"，鼠标悬停可跳到日志或查看 diff（设置 `ideagittool.inlineBlame.enabled`，命令 *Toggle Inline Git Blame*）。
- 长连线折叠、GPG 签名列、diff 预览（并排 / 合并视图）、折叠 / 展开线性分支、Not Cherry-Picked Commits、Show My Branches。
- 多仓库合并日志（按仓库着色）、按仓库分组；在提交的文件列表里直接丢弃或拆分部分改动（Drop / Extract Selected Changes）、Add Commits to Remote Branch。
- 单击某一条线性分支可以单独折叠或展开它。父提交或子提交不止一个时，*Go to Parent / Child Commit* 让你选择，并且能跳到尚未加载的提交。同一个提交出现在两个仓库里时是两行，操作落在它所属的仓库。

**Commit 工具窗口**（活动栏）
- Commit / Shelf / Stash / Branches 四个标签页。支持 changelist、未跟踪文件、合并冲突分组、复选框、Group By、快速搜索、拖放。打开 *Show Diff Preview*（⋮ 选项菜单）后，单击或用方向键选中文件即可预览其差异，同 IntelliJ 的差异预览。
- Amend（也能修改更早的提交）、提交信息历史、Commit / Commit and Push…，提交选项（Author、Sign-off、为文件移动额外生成一个提交）。默认和 IntelliJ 一样不经过暂存区，只提交勾选的文件；启用暂存区后只提交勾选文件的已暂存内容。
- **使用 AI 生成提交消息**：消息历史旁的星光按钮把勾选文件的 diff 发给配置的 AI 提供方——OpenAI 兼容端点（OpenAI、DeepSeek、Kimi、Qwen、Ollama、LM Studio、内网网关）或 Anthropic Messages API——生成过程流式填入消息框，同 IntelliJ 的 AI Assistant。风格跟随仓库近期提交和 `ideagittool.ai.language`；`ideagittool.ai.prompt` 可整体替换内置指令（例如改成 Conventional Commits 格式）；diff 超过 `ideagittool.ai.maxDiffChars` 会截断。生成期间输入框只读、Commit 禁用；取消或失败会恢复原消息。API 密钥可选、按提供方存放在 SecretStorage（命令 *Set API Key for AI Commit Messages…*）；留空则请求不带认证头（适配内网网关）。
- *搁置更改…* 和 *静默搁置* 支持混选已跟踪和未跟踪文件，排除已忽略的文件及冲突文件。目录不可访问时，可通过 *更改搁置位置…* 重新连接或选择其他目录，原数据保留在原处。
- 取消搁置、储藏和取消储藏对话框、回滚、添加到 VCS、添加到 .gitignore。
- 冲突对话框采用 IntelliJ 的迭代模式（Rebased 的默认设置）：
  - Unresolved / Resolved 两组，每个文件带 `已解决/总数` 徽标，行内 Accept 按钮。
  - 右键菜单有 Accept ‘Yours’ / ‘Theirs’ 和 Revert Conflict Resolution；Resolve All Simple Conflicts 会显示处理结果；可按目录分组。
  - 底部按钮为 Close / Accept and Finish / Resolve Manually（全部看过后显示 Review Changes）。
  - 合并窗口的 *Save and Close* 会保存处理到一半的文件，重新打开时从上次的进度继续；点 *Accept and Finish* 才会在 git 里标记为已解决。
- 冲突出现的时机和 IntelliJ 一致：合并、变基、cherry-pick、revert、pull、更新项目、检出、Unstash 或 Unshelve 出现冲突时，直接弹出冲突对话框；只有在还有未解决的冲突时关闭对话框，才会在右下角提示。
  - Smart Merge / Smart Checkout / 更新项目在恢复暂存（stash 或 shelf）的本地改动时出现冲突，对话框显示 "Uncommitted changes that were saved before merge have conflicts with files from feature"，合并窗口左右两栏标题为 "Uncommitted changes from the stash" / "Changes from feature"。和 IntelliJ 一样，解决后 stash（shelf）会保留，确认不再需要后自行删除。
  - 合并或变基的冲突全部解决后，会自动提交合并、继续变基。
  - 在编辑器里打开有冲突的文件时，编辑器标题栏和第一个冲突标记上方会出现 *Resolve Conflicts… (IdeaGitTool)*，点击后打开冲突对话框和该文件的合并窗口。
- IntelliJ 风格的三栏合并窗口：
  - 左栏是 Yours（镜像布局，操作栏靠近分隔条），中间是可编辑的 Result，右栏是 Theirs。
  - 栏与栏之间用曲线色块连接（解决后变为虚线），同步滚动，按词高亮。
  - 行号旁有 » / « / × / 魔棒操作（Ctrl+点击一次解决整个冲突，第二侧变为"追加"）。
  - 和 IntelliJ 一样跟踪手动编辑：改动范围随输入调整，编辑过的块不再提供自动解决。魔棒算法移植自 IntelliJ 的 MergeResolveUtil。
  - 编辑器右键菜单（Accept / Resolve using / Resolve Automatically / Ignore、Compare with Clipboard、Collapse Unchanged Fragments、Synchronize Scrolling）。
  - 折叠未改动的部分（上下文行数由 `ideagittool.merge.contextLines` 设置）、Apply Non-Conflicting Changes（Left / All / Right）、Resolve Simple Conflicts、Revert Conflict Resolution、Compare Contents、F7 / Shift+F7、撤销。
  - 底部按钮：Accept Left / Accept Right / Save and Close / Apply Changes。保留 CRLF 换行和文件末尾换行。
  - 二进制文件和"一边删除、一边修改"的冲突，改为简单的 Accept Left / Accept Right 选择。
  - 想用 VS Code 自带的合并编辑器，可打开设置 `ideagittool.merge.useVsCodeMergeEditor`。
- 资源管理器和编辑器标签页按 IntelliJ 的颜色显示文件的 Git 状态。
- Rollback File…、Remove from VCS、Revert Resolved、Copy Path/Reference…、Create Patch 对话框。
- **按块或按行选择要提交的更改**：在修改过的文本文件上右键，选 *Select Changes to Commit…*，在差异里勾选代码块或具体的行。没有勾选的更改留在工作区，已经暂存的内容保持不变；同一个文件的不同更改块可以放进不同的更改列表。
- **可选的暂存区**（`ideagittool.commit.stagingArea`，默认关闭）：开启后分为 Staged / Unstaged 两组，可以暂存或取消暂存整个文件，也可以只暂存某个更改块；提交时只提交勾选的已暂存内容。*Compare HEAD, Staged and Local Versions* 并排比较三个版本，中间的已暂存版本可以直接编辑。切换模式时保留原有的更改列表。
- 部分暂存的文件有两行预览，分别显示 HEAD 到暂存区、暂存区到工作区的差异。只有已暂存行可以勾选提交。`ideagittool.commit.allWhenEmpty` 默认关闭。开启后，所有仓库都没有暂存内容、勾选项和冲突时，可用 *全部提交* 提交所有仓库的已跟踪更改。
- **可选的提交检查**（默认全部关闭）：提交前对所选文件重新格式化代码、优化导入、检查 VS Code 报告的错误和新增的 TODO，或运行一个 VS Code 任务。按块提交和暂存提交不会被改写，只做只读检查；不受信任的工作区不运行任何检查。在齿轮菜单的 *Commit Checks…* 里配置。

**Local History（本地历史）**
- 在保存、新建、删除、重命名以及外部改动（包括 git 操作）时自动记录快照，git 操作前会打上 "Before Update" 这类标签。
- Show History、Show History for Selection、Show Project History、Recent Changes（Alt+Shift+C）、Put Label…，可还原、可生成补丁。

**工具栏与 Git 操作**
- Commit 工具窗口的 **Branches** 标签页（Ctrl+Shift+`），布局与 IntelliJ 的分支弹出菜单一致：顶部是搜索框（"Search for branches and actions"，匹配的字符高亮），右侧有 Fetch 和设置（Group by Directory、Show Recent Branches、Show Tags 等）；下面是 Update Project…、Commit…、Push…，merge / rebase 进行中时的 Abort / Continue，New Branch…、Checkout Tag or Revision…；再往下是按目录分组的 Recent / Local / Remote / Tags，显示当前分支、收藏（点星标切换）、待拉取/待推送计数，行末的 `›` 打开分支操作（Checkout、New Branch from、Checkout and Rebase、Compare、Show Diff with Working Tree、Rebase onto、Merge into、Pull using Rebase/Merge、Update、Push、Rename、Delete 等）。双击分支即签出；有本地改动挡路时支持智能签出（Smart Checkout）。
- 对话框：Push（Force Push、推送标签、Run Git hooks）、Push Rejected、Update Project、Pull、Fetch、Merge、Rebase、交互式 Rebase（Rebasing Commits）、Reset HEAD、New Branch、Tag、Remotes、Clone、Edit Commit Message、Create Patch。
- Git 菜单（`IdeaGitTool: Git Menu…`）和 VCS Operations Popup（Alt+`）。
- 更新项目、智能签出和智能合并默认使用搁置（`ideagittool.update.saveChangesPolicy`）。有已暂存更改时自动改用储藏，恢复时一并还原暂存区。更新项目会保留未跟踪文件。另支持重置到远程分支和更新被强推的分支。
- 删除未合并的本地分支前会先确认，当前会话中可通过 *恢复已删除的分支…* 撤销删除。
- 优选已发布到受保护分支的提交时，默认追加来源哈希（`ideagittool.cherryPick.addSource`）。冲突时若还有后续分组，请使用 *继续优选* 或 *跳过提交*。队列完成或中止前，该仓库会阻止普通提交和推送。中止会清空队列，保留已完成的分组。
- 修改较早的提交时，如果变基遇到冲突且本地更改已储藏，扩展会提示储藏哈希。完成或中止变基后，选择 *恢复暂存区和工作区* 可分别恢复两个版本，并保留原储藏作为备份。
- Worktrees 视图和 New Worktree 对话框；多仓库时可同步执行分支操作。
- 所有 git 命令都会显示在 *IdeaGitTool: Git Console* 输出面板中。
- **受保护分支**（`ideagittool.protectedBranches`，默认 `main;master`）：用分号分隔分支名或正则表达式。不允许向受保护的分支强制推送，也不能改写已经推送到受保护分支的提交。
- **多仓库的分支操作**：在多个仓库上同步执行分支操作时，先检查所有仓库再动手；部分仓库失败时列出每个仓库的结果，并提供撤销已成功仓库的选项。撤销只在本地进行，操作之后 HEAD 或工作区有了新的改动时拒绝撤销。
- **Update Info**（更新信息）：更新项目后列出每个仓库的结果，按更新前的 HEAD 和获取后的上游快照列出引入的提交，排除重放的本地提交。拒推后自动更新会在重推前记录快照。拉取没有引入新提交时，该仓库上次的提交列表会清空。由 `ideagittool.update.showInfo` 控制，默认在更新后自动打开。
- **自动获取**（`ideagittool.fetch.autoFetch`，默认关闭）：在后台定期从所有远程获取，间隔由 `ideagittool.fetch.intervalMinutes` 决定。

## 设置

- `ideagittool.language`（默认 `system`）：选择 `system` 跟随 VS Code 显示语言，也可以指定 `en`（英文）或 `zh-cn`（简体中文）。更改设置后需重载窗口。此设置控制 IdeaGitTool 视图、对话框和通知的语言；VS Code 菜单和设置页中的扩展贡献项标签仍跟随 VS Code 显示语言。
- `ideagittool.appearance`：
  - `vscode`（默认）：所有视图和对话框都按 VS Code 原生样式绘制，按钮、输入框、复选框、列表、菜单、悬停提示、滚动条、字体和颜色都取自当前 VS Code 主题，单色图标使用主题的图标颜色。
  - `intellij`：保留 IntelliJ New UI 的外观（IntelliJ 的浅色/深色配色和控件形状）。
  - 两种外观的布局和功能完全相同，`scripts/layout-check.mjs` 会检查元素位置没有变化。
- `ideagittool.log.showInEditor`、`ideagittool.log.openOnStartup`、`ideagittool.commit.gpgSign`、`ideagittool.commit.skipHooks`、`ideagittool.ai.*`、`ideagittool.updateMethod`、`ideagittool.push.*`、`ideagittool.fetch.*`、`ideagittool.protectedBranches`、`ideagittool.update.showInfo`、`ideagittool.commit.stagingArea`、`ideagittool.commit.checks.*`、`ideagittool.annotate.*`、`ideagittool.branches.*` 等。在设置编辑器里搜索 "ideagittool" 可以看到全部设置。
- `ideagittool.inlineBlame.enabled`（默认开启）：在光标所在行的行尾显示该行最后一次提交的信息。打开 *Annotate with Git Blame* 时会自动隐藏。
- `ideagittool.merge.handleConflicts`（默认 `ask`）：工作区里第一次出现冲突时询问一次，是否由 IdeaGitTool 代替 VS Code 自带的冲突界面处理冲突。同意（或设为 `always`）后，会在用户设置里关闭 `merge-conflict.codeLens.enabled`、`merge-conflict.decorators.enabled`，以及你手动打开过的 `git.mergeEditor`。设为 `never` 则不改动 VS Code 的设置；未经你同意绝不修改。命令 *Restore VS Code's Built-in Merge Conflict UI* 可恢复原来的值。git 扩展自带的 *Resolve in Merge Editor* 按钮没有对应的设置，无法隐藏。
- `ideagittool.dialogs.openInNewWindow`（默认关闭）：对话框和合并窗口改为在独立窗口中打开，像 IntelliJ 的浮动对话框一样，而不是编辑器标签页。对话框关闭时窗口也随之关闭。
- `ideagittool.intellijShortcuts`（默认开启）：Ctrl+T 更新项目、Ctrl+Shift+K 推送、Ctrl+Shift+` 分支菜单、Alt+` VCS Operations Popup、Ctrl+Alt+N 新建分支、Alt+9 打开 Git 日志、Ctrl+K 提交（仅在 Commit 视图有焦点时；开启 `ideagittool.intellijShortcutsInEditor` 后在任何位置生效）。这些快捷键会覆盖 VS Code 在同样按键上的默认功能（例如 Ctrl+T 的"转到工作区中的符号"、Ctrl+Shift+` 的"新建终端"）。关闭此设置即可恢复 VS Code 的快捷键。

## 与 Rebased 的差异

插件没法在 VS Code 工作台上方画悬浮的弹出层，也不能在行号栏加菜单，因此：
- 对话框以编辑器标签页的形式打开，外观做成 IntelliJ 对话框的样子。打开设置 `ideagittool.dialogs.openInNewWindow` 后会改为在独立窗口里打开（窗口大小和位置由 VS Code 决定，且不是模态窗口）。分支弹出菜单做成了 Commit 工具窗口里的 Branches 标签页，原本在工具栏上的操作（Update Project、Push、分支组件）也都放在这里，不再放在状态栏。
- Diff 使用 VS Code 的 diff 编辑器；合并使用基于 CodeMirror 实现的 IntelliJ 风格三栏合并窗口。
- Blame 注解的选项放在悬停提示和行号区的右键菜单里。

其他限制：
- 工作区里有多个仓库时，文件历史和分支比较只显示单个仓库（与 IntelliJ 相同），合并后的日志按日期排序。
- 同步分支操作时，分支子菜单显示的是第一个仓库的当前分支名。
- 打开 worktree 总是在新窗口中打开。

## 开发

```
npm install
npm run build        # 把 contrib/*.json 合并进 package.json，并打包到 dist/
npm test             # node:test，包括在临时仓库上执行真实的 git 操作
npm run typecheck
npm run package      # 生成 ideagittool-<version>.vsix
node scripts/preview.mjs <bundle> test/fixtures/<x>.mjs out.png [--light | --vscode=dark|light]   # 用模拟的宿主渲染某个 webview 并截图
node scripts/layout-check.mjs [--base=<ref>]                                # 对比 <ref>，检查元素位置和尺寸没有变化
sh scripts/preview-vscode.sh <dir> dark|light                              # 截取 VS Code 外观下主要界面的截图
xvfb-run -a node scripts/e2e.mjs test/e2e-log.mjs                          # 在真实 VS Code 中运行一个测试场景
```

### 打包

需要 Node.js 20 或更高版本（`@vscode/vsce` 的要求）和 npm。

```
npm install                 # 首次执行，安装构建工具（esbuild、TypeScript、vsce）
npm test                    # 可选：打包前跑一遍单元测试
npm run package             # 在仓库根目录生成 ideagittool-<version>.vsix
```

`npm run package` 会依次：把 `contrib/*.json` 合并进 `package.json`，把 `src/` 压缩打包到 `dist/`，再执行 `vsce package`。
文件名里的版本号取自 `package.json` 的 `"version"` 字段。

发布新版本的步骤：

1. 修改 `package.json` 里的 `"version"`，并在 `CHANGELOG.md` 里补充这一版的改动。
2. 运行 `npm run package`。
3. 把生成的安装包复制到 `releases/` 目录（仓库只在这个目录下提交 `.vsix` 文件）：
   ```
   cp ideagittool-<version>.vsix releases/
   ```
4. 提交代码，然后打版本标签：`git tag -a v<version> -m "IdeaGitTool <version>"`，再 `git push origin v<version>`。

安装方法：`code --install-extension ideagittool-<version>.vsix`（详见"安装"一节）。

代码结构见 ARCHITECTURE.md。

## 许可证

Apache 2.0。界面图标来自 IntelliJ Platform，详见 NOTICE 文件；插件 logo 为原创。
