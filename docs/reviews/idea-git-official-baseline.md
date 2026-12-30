# 审查附录｜IntelliJ IDEA 图形 Git 交互基准

适用范围为 **JetBrains IntelliJ IDEA 2026.3 Help**。2026-12-29 核对下列 11 个官方页面，链接指向会随新版更新的在线帮助。表中记录文档描述的操作和预期结果，未实测本机 IDEA，也未检查插件实现。控件沿用英文名，快捷键按帮助页示例，实际按键取决于 Keymap。涉及丢弃修改、改写历史或推送的场景宜在隔离样例仓库中验证。

## 1. Git → Log

| 核验场景 | 操作与可观察结果 | 官方来源 |
|---|---|---|
| 布局与联动 | 左侧为 Branches，中间为提交图和列表。选中提交后，右侧显示 Changed Files，右下显示提交详情。用 `Hide Git Branches` 隐藏分支栏，在文件区 `View Options` 中分别切换 `Show Details`、`Show Diff Preview`。 | [Log tab](https://www.jetbrains.com/help/idea/log-tab.html) |
| 排序与合并历史 | 找到含合并提交的历史，在 `Graph Options` 将默认 `By commit date` 改为 `Topologically`，观察合入的提交紧随合并提交。分别试 `Show First Parent` 和 `No Merges`，前者沿第一父提交追溯，后者隐藏合并提交。 | [Log tab](https://www.jetbrains.com/help/idea/log-tab.html) |
| 图线与导航 | `Collapse Linear Branches` 将连续提交折成虚线，`Expand Linear Branches` 展开，也可单击单条线性分支切换。`Long Edges` 默认关闭，长连线以向下箭头表示，开启后显示完整连线。左右方向键分别跳到父、子提交。 | [Log tab](https://www.jetbrains.com/help/idea/log-tab.html) |
| 单击分支 | 在 `Branches Pane Settings` 分别选 `Update Branch Filter` 和 `Navigate Log to Branch Head`。单击同一分支，前者改变提交筛选范围，后者定位该分支顶端提交。 | [Log tab](https://www.jetbrains.com/help/idea/log-tab.html) |
| 条件筛选 | `Branch` 可选分支或收藏，`All` 包括本地和远端。`User` 按作者，`Date` 按日期或区间，`Paths` 按目录筛选。多仓库可选多个根，提交行以色条区分根，`Show Root Names` 可显示根名称。 | [Log tab](https://www.jetbrains.com/help/idea/log-tab.html) |
| 文本筛选与直接定位 | `Ctrl+L` 聚焦搜索框，输入部分提交消息或修订号，回车或移出焦点执行筛选。可切换 `Regex`、`Match Case`，调取历史或清空。`Ctrl+F` 打开 `Go to Hash/Branch/Tag`，按哈希、分支或标签定位提交。 | [Log tab](https://www.jetbrains.com/help/idea/log-tab.html) |
| 比较与行历史 | 选中两次提交 → `Compare Versions`，从差异文件列表选文件 → `Show Diff`。编辑器选中代码 → `Git → Show History for Selection`，单独显示片段历史，无选区时显示光标所在行的历史。 | [Investigate changes](https://www.jetbrains.com/help/idea/investigate-changes.html) |

上述两页未明确说明 Log 搜索框能否全文检索补丁正文，也未给出多项筛选的完整布尔组合规则。这两项不据此判定支持与否。

## 2. Commit、变更列表与暂存区

| 核验场景 | 操作与可观察结果 | 官方来源 |
|---|---|---|
| 变更列表 | `Commit → Changes → New Changelist` 新建列表并设为活动列表，后续编辑自动归入该列表。已有变更可拖动或用 `Alt+Shift+M` 移到其他列表。未纳入版本控制的文件列在 `Unversioned Files`。 | [Group changes into changelists](https://www.jetbrains.com/help/idea/managing-changelists.html) |
| 同一文件分块、逐行提交 | 在 `Commit` 选修改过的文件 → `Diff`，按块勾选。块内选行后用 `Split Chunks and Include Selected Lines into Commit`，也可使用边栏复选框。提交后，未选修改留在当前变更列表。 | [Commit and push](https://www.jetbrains.com/help/idea/commit-and-push-changes.html#select_chunks_in_commit_changes_dialog) |
| 同一文件分到不同列表 | 在 Diff 中对修改块执行 `Move to Another Changelist…`，或点编辑器边栏修改标记选择列表。分别提交两个列表，核对每次包含的块。 | [按块分配列表](https://www.jetbrains.com/help/idea/commit-and-push-changes.html#put_changes_into_different_changelists) |
| 可选 Git 暂存区 | `Settings → Version Control → Git → Enable staging area`。在 `Commit` 点加号暂存文件，编辑器边栏 `Stage` 暂存单块。`Compare HEAD, Staged and Local Versions` 左为 HEAD，中为可编辑的暂存内容，右为本地内容，可细调到行内。 | [Commit and push](https://www.jetbrains.com/help/idea/commit-and-push-changes.html) |
| 提交检查与钩子 | `Commit` 齿轮中可选 `Reformat code`、`Optimize imports` 等。`Advanced Commit Checks` 包括 `Analyze code`、`Check TODO`、`Run Configuration`。已配置的 Git 钩子自动执行，取消 `Run Git hooks` 可跳过本次执行。 | [提交设置](https://www.jetbrains.com/help/idea/commit-and-push-changes.html#commit_settings) |
| 检查时机 | 启用 `Run advanced checks after a commit is done` 后，普通提交可先完成，后续高级检查失败时提交仍保留。`Commit and Push` 仍在提交前执行检查。模态提交界面不支持延后检查。 | [Commit and push](https://www.jetbrains.com/help/idea/commit-and-push-changes.html) |

**官方文档冲突，切换暂存区后的列表保留行为待实测。** [提交指南](https://www.jetbrains.com/help/idea/commit-and-push-changes.html)写道 “When you switch from using changelists to the Git staging area, all existing changelists are saved.” [Git 设置页](https://www.jetbrains.com/help/idea/settings-version-control-git.html)写道 “If you enable the staging area, all existing changelists will be deleted.” 可在样例仓库记录两个列表的名称与分块归属，开启再关闭暂存区，分别核对列表、分组和文件内容。不能从列表是否保留推断代码是否丢失。

## 3. Push 保护与远端同步

| 核验场景 | 操作与可观察结果 | 官方来源 |
|---|---|---|
| 推送前复核 | `Git → Push` 打开 `Push Commits`。点击目标分支名可改目标，选提交可查看右侧文件并打开 Diff，多选提交可合看同一文件的变化。Log 中 `Push All up to Here…` 可限定推送截止提交。 | [Commit and push](https://www.jetbrains.com/help/idea/commit-and-push-changes.html) |
| 确认与强推保护 | `Show Push dialog for Commit and Push` 控制是否确认，可限定仅受保护分支弹窗。`Protected branches` 支持分号分隔的名称或正则，匹配的分支在 IDE 中只能普通推送。其他分支的 `Force push` 使用 `git push --force-with-lease`。 | [Git 设置](https://www.jetbrains.com/help/idea/settings-version-control-git.html) · [推送行为](https://www.jetbrains.com/help/idea/commit-and-push-changes.html) |
| 当前分支落后导致拒推 | 未开启自动更新时出现 `Push Rejected`，可选 `Merge` 或 `Rebase`，多仓库可选 `Update all repositories`。记住选择后可静默更新，取消 `Auto-update if push of the current branch was rejected` 可恢复对话框。 | [Commit and push](https://www.jetbrains.com/help/idea/commit-and-push-changes.html) |
| Fetch、Pull、分支 Update | `Git → Fetch` 获取远端信息，工作文件不变。`Git → Pull` 可指定仓库、远端、来源分支，整合到当前分支。分支菜单的 `Update` 使用所选分支跟踪的远端分支。 | [Sync with a remote Git repository](https://www.jetbrains.com/help/idea/sync-with-a-remote-repository.html) |
| Update Project | `Git → Update Project` 对项目各根和分支执行 Fetch，各 Git 根采用同一策略整合跟踪分支的更新。Merge 合入当前分支，Rebase 在上游之上重放本地提交。`Reset to the Remote Branch` **会丢弃本地提交**。 | [Sync with a remote Git repository](https://www.jetbrains.com/help/idea/sync-with-a-remote-repository.html) |
| 更新结果 | 默认自动打开 `Git → Update Info`，展示上次同步以来的提交。全选提交可查看这次更新涉及的全部文件，在 `Changed Files → Group By` 取消分组可平铺查看。 | [Sync with a remote Git repository](https://www.jetbrains.com/help/idea/sync-with-a-remote-repository.html) |

## 4. 分支、多仓库与冲突解决

| 核验场景 | 操作与可观察结果 | 官方来源 |
|---|---|---|
| 创建、切换与比较 | 在窗口标题栏点当前分支名或打开 `Git → Branches` 面板。`New Branch` 从 HEAD 创建，`New Branch from Selected` 从所选分支创建。对远端分支 `Checkout` 创建本地跟踪分支。`Compare with Current` 列出仅所选分支具有的提交，`Swap Branches` 反转方向。 | [Manage Git branches](https://www.jetbrains.com/help/idea/manage-branches.html) |
| 本地修改阻碍切换 | 查看阻碍切换的文件列表。`Smart Checkout` 默认先搁置、切换、再恢复，恢复冲突时提示合并，`Clean working tree using` 可改用 Stash。`Force Checkout` 会覆盖未提交修改。 | [Manage Git branches](https://www.jetbrains.com/help/idea/manage-branches.html) |
| 多根同步 | 多根项目在 Git 设置开启 `Execute branch operations on all roots` 后，切换、合并等操作同步作用于各根，可选 `Common Remote Branches`。关闭后可按仓库选分支。部分根失败时 IDE 提供撤销其他根成功操作的选项，分支不一致时可见 `Branches have diverged`。 | [Manage Git branches](https://www.jetbrains.com/help/idea/manage-branches.html) |
| Merge 与 Rebase | 先检出目标分支，再选择来源分支合入，原提交哈希保留。`Git → Rebase` 选择新基底，重放后的提交有新哈希，过程中可在 VCS 控件使用 `Abort` 或 `Continue`。 | [Merge, rebase, or cherry-pick](https://www.jetbrains.com/help/idea/apply-changes-from-one-branch-to-another.html) |
| 挑选提交或文件 | 在目标分支的 Log 中对整个提交执行 `Cherry-pick`，无冲突时自动应用并提交。在右侧仅选部分文件执行 `Cherry-Pick Selected Changes`，修改进入指定变更列表，需另行提交。 | [Merge, rebase, or cherry-pick](https://www.jetbrains.com/help/idea/apply-changes-from-one-branch-to-another.html) |
| 冲突入口与三栏 | `Conflicts` 可整文件 `Accept Yours`、`Accept Theirs`，或 `Resolve Manually`。普通合并场景左为本地、右为仓库版本，两侧只读，中间以共同祖先为初始内容，可编辑。关闭后可从 `Commit → Changes → Merge Conflicts` 重入。 | [Resolve Git conflicts](https://www.jetbrains.com/help/idea/resolve-conflicts.html) |
| 分块解决与完成 | `Apply All Non-Conflicting Changes` 应用无冲突修改，再逐块接受、忽略或手改中栏。`Apply Changes` 转入下一文件，`Save and Close` 返回冲突列表，全部解决后 `Accept and Finish`。 | [Resolve Git conflicts](https://www.jetbrains.com/help/idea/resolve-conflicts.html) |

## 5. Shelf、Stash 与 Local History

| 核验场景 | 操作与可观察结果 | 官方来源 |
|---|---|---|
| IDEA Shelf | 在 `Commit` 选文件或列表 → `Shelve Changes`，所选修改存成补丁并从本地撤下，不支持未纳入版本控制的文件。`Save to Shelf` 保留本地修改。`Shelf → Unshelve` 可选目标列表，并决定是否从 Shelf 移除成功应用的文件。 | [Shelve or stash changes](https://www.jetbrains.com/help/idea/shelving-and-unshelving-changes.html) |
| Git Stash | `Git → Stash Changes` 核对根与分支，`Keep index` 保留已暂存修改，`Include untracked` 可包含未跟踪文件。`Stash` 页双击文件可看 Diff。`Apply` 恢复并保留条目，`Pop` 成功恢复后移除，`Reinstate Index` 可恢复暂存状态。 | [Stash changes](https://www.jetbrains.com/help/idea/shelving-and-unshelving-changes.html#stash) |
| 本地历史与片段恢复 | `File → Local History → Put Label` 标记项目状态。编辑器 `Local History → Show History` 选择旧版本，用差异视图箭头恢复片段，或 `Revert Selected and Later Changes` 回退整个文件。 | [Local History](https://www.jetbrains.com/help/idea/local-history.html) |
| 恢复已删文件与保留期 | 在原父目录上打开 `Local History → Show History`，选仍含该文件的版本，对文件执行 `Revert Selection`，也适用于未纳入版本控制的文件。默认保留 5 个有文件改动的工作日，可在 `Advanced Settings → IDE` 调整，设为 0 会禁用。 | [Local History](https://www.jetbrains.com/help/idea/local-history.html) |
