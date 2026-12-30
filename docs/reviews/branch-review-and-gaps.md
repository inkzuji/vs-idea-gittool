# 分支审查与遗漏清单

2026-12-30 · 分支 `fix/log-filter-warning` · 基准 `master`（`151c340`）· 7 个提交，98 个文件

**更新（2026-12-30）**：下面"遗漏清单"的三处已修复，见文末"处理结果"。代码质量一节的问题未处理。

审查对象是分支相对 `master` 的全部改动。两个角度独立进行：**规范**（代码是否符合仓库文档化的规范）与**需求**（是否忠实实现了 [0.5.6 审查报告](idea-git-review-0.5.6.md) 的 18 项发现和 [IDEA 官方基准](idea-git-official-baseline.md)）。另按接口两端、文档同步、默认值逐类核对了遗漏。全程只读，未改动任何文件。

## 结论

18 项发现的功能实现和测试断言都经得起复核。没有发现硬性违规，也没有发现能构造出错误结果的问题。

审查时遗漏集中在三处：**一个设置项没有接到入口上**，**三份文档没有跟着代码更新**，**两个默认行为的改变没有写进变更日志**。三处现已全部修复。

## 遗漏清单

### 1. 一个用户可见的设置永远不生效

`ideagittool.push.showDialogForCommitAndPush`（始终显示 / 仅受保护分支 / 跳过推送对话框）。

它要实现 IDEA 的 *Show Push dialog for Commit and Push*。逻辑已经写好，在 [remote.ts:122](../../src/features/ops/remote.ts#L122)，跳过对话框前还会校验上游是否匹配。问题在入口：[view.ts:608](../../src/features/commit/view.ts#L608) 调用推送命令时只传 `{ root }`，而这个分支要求参数 `commitAndPush` 为真才读取该设置。**整个代码库里没有任何地方传入 `commitAndPush: true`**，所以三档的实际效果都是"始终显示"。

这段分支既没有调用方，也没有测试。[review-progress.md](review-progress.md) 没有提到这项功能的状态。

### 2. 三份文档没有同步

本次改动没有碰这三份文件中的任何一行。

| 文件 | 遗漏 | 严重程度 |
|---|---|---|
| [ARCHITECTURE.md](../../ARCHITECTURE.md) 第 52–57 行 | 写着已解决文件在 "Accept and Finish **/ Close**" 时暂存。代码现在是关闭即丢弃，只有明确完成才暂存（S1 的修复内容）。**文档描述的正是被修掉的旧行为** | 高：这份文档本身就是规范 |
| ARCHITECTURE.md 命令清单 | 缺 `ideagittool.updateInfo`、`ideagittool.assignPickedChanges`；`updateForcePushedBranch` 的 `forcePushed` 参数也未记录 | 中 |
| ARCHITECTURE.md 布局 | `git/` 和 `shared/` 是逐文件列出的，缺 `nameStatus.ts`、`logIdentity.ts`。`commit/`、`ops/`、`localHistory/` 的目录概述没有提到分块提交、提交检查、分支保护、自动 Fetch、按活跃日保留 | 中 |
| [README.md](../../README.md) 第 16 行、第 75 行；[README.zh-CN.md](../../README.zh-CN.md) 第 18 行、第 77 行 | 仍写着"不用管暂存区"。这次新增了**可选**的暂存区模式，默认行为没变，但读者不会知道它存在 | 中 |
| 两份 README 的"功能"与"设置" | 分块提交、提交检查、受保护分支、Update Info、自动 Fetch 完全没有提到；12 项新设置没有列出 | 中 |

### 3. 两个默认行为的改变没有写进变更日志

[CHANGELOG.md](../../CHANGELOG.md) 的 Unreleased 一节记录了功能，但没有说明这两处行为与之前不同：

- **更新项目后自动打开 Update Info**，默认开启。之前是一条通知加"查看提交"按钮，现在每次更新都直接弹出选择列表。变更日志只写了"Update Info 会显示结果"。
- **`ideagittool.localHistory.retentionDays` 的最小值从 1 改为 0**，0 表示停止记录。变更日志没有提。

两处都有官方依据，行为本身合理。

## 代码质量

以下不影响正确性，按建议处理顺序排列。

| 位置 | 问题 |
|---|---|
| [remote.ts:58](../../src/features/ops/remote.ts#L58) | 见遗漏 1：读取了设置，但入口没有传入标记 |
| [protection.ts:55](../../src/features/ops/protection.ts#L55) | `ensureRangeUnprotected` 没有任何调用方 |
| [changes.ts:25](../../src/features/ops/changes.ts#L25) | `export { parseNameStatus }` 是合并解析器时留下的转发，无人从这里导入 |
| [branches.ts:522](../../src/features/ops/branches.ts#L522) | `mergeIn` 只是 `merge` 的改名转发 |
| [update.ts:238](../../src/features/ops/update.ts#L238) | `countCommits` 与 [engine.ts:132](../../src/features/ops/engine.ts#L132) 的是同一函数的两份实现 |
| [view.ts:48](../../src/features/commit/view.ts#L48)、[chunks.ts:49](../../src/features/commit/chunks.ts#L49) | 同一条错误文案定义了两次 |
| [view.ts:761](../../src/features/commit/view.ts#L761)、[view.ts:775](../../src/features/commit/view.ts#L775) | 字面路径有三种写法并存；新的暂存命令应复用 `gitOps.ts` 的 `literalPaths` 和 `nulList()` |
| [view.ts:524](../../src/features/commit/view.ts#L524)、[commitPanel.tsx:233](../../src/webview/commit/commitPanel.tsx#L233)、[commitTab.tsx:461](../../src/webview/commit/commitTab.tsx#L461) | `fileKey\0listId` 的拆分逻辑手写了三遍，而合并只有一处 |
| [interactiveRebase.tsx:760](../../src/webview/dialog/dialogs/ops/interactiveRebase.tsx#L760) 等四处 | 同一个禁用条件重复了四次 |
| [store.ts](../../src/webview/log/store.ts)、[table.tsx](../../src/webview/log/table.tsx)、[menus.ts](../../src/webview/log/menus.ts) | `r.k ?? r.h` 这个回退表达式重复了 19 次。让宿主总是填 `k` 即可消除 |
| [model.ts:78](../../src/features/log/model.ts#L78) | 两条文档注释叠在一起：`deferred` 的注释被挪到了 `overrides` 上，`deferred` 自己没有注释 |
| [engine.ts:399](../../src/features/ops/engine.ts#L399)、[update.ts:24](../../src/features/ops/update.ts#L24) | 跳过原因用裸字符串传递，一侧定义了常量另一侧没有 |
| [branches.ts](../../src/features/ops/branches.ts) | 文件因三个原因被修改，多仓库同步运行与撤销可以独立成模块 |
| [update.ts:296](../../src/features/ops/update.ts#L296) | `recordUpdate` 有 7 个位置参数 |
| [branches.ts:245](../../src/features/ops/branches.ts#L245) | `undoRun` 逐条执行多条 Git 命令，没有用 `repo.batch` |

命名上有一处容易误读：`ExecOptions.quiet`（不写入 Git Console）和 `RunOpts.quiet`（不弹成功通知）同名但含义不同。

## 相关但不是本次引入

- **日志面板重载后总是恢复成第一个仓库的主日志**（[index.ts:76](../../src/features/log/index.ts#L76)）。在多仓库工作区里，额外打开的某个仓库的日志标签页，重载后会变成第一个仓库的日志。这与 F9 "操作要落到正确仓库" 的方向相悖，但这段代码本次没有改动。
- **本地历史面板和合并窗口没有序列化器**，重载窗口后不会恢复。同样是原有状态。

## 18 项发现的核实

| 编号 | 声称 | 核实 |
|---|---|---|
| S1 冲突确认时机 | 已修复 | 属实 |
| S2 无参签出选首仓 | 已修复 | 属实 |
| S3 重复刷新 | 已修复 | 属实 |
| S4 设置上游失败仍显示成功 | 已修复 | 属实 |
| S5 分支删除文案单复数 | 已修复 | 基本属实。需求要求覆盖 0、1、多项，测试覆盖了 1 和多项；0 的实现是不输出后缀，没有文案可测 |
| S6 四套状态解析 | 已修复 | 属实。四处都已合并；`createPatch` 解析的是带 blob id 的 `--raw`，格式不同，未合并是合理的 |
| F1 未跟踪目录带入忽略文件 | 已修复 | 属实 |
| F2 推送其他分支却更新当前分支 | 已修复 | 属实 |
| F3 强推恢复重放已撤回的提交 | 已修复 | 属实 |
| F4 含合并提交时变基忽略排序 | 已修复 | 属实 |
| F5 冲突后 Shelf 提前删除 | 已修复 | 属实 |
| F6 跨仓库 Amend | 已修复 | 属实 |
| F7 单选文件却还原全部 | 已修复 | 属实。"切换提交后清空选区"这段界面逻辑没有自动化测试，之前只在模拟宿主里验证过 |
| F8 特殊文件名误匹配 | 已修复 | 属实。同类入口逐个检查过；`git blame` 对含 `[]` 的路径是字面匹配，实测确认不需要改 |
| F9 多仓日志按哈希去重 | 已修复 | 属实 |
| F10 多仓文件动作用错版本 | 已修复 | 属实 |
| F11 旧响应覆盖新结果 | 已修复 | 属实，无专门测试，由其他用例间接覆盖 |
| F12 多仓路径筛选右侧为空 | 已修复 | 属实 |
| F13 本地历史保存失败仍还原 | 已修复 | 属实，7 个场景 |

## 验证

- 10 个与审查发现对应的测试文件共 129 项，全部通过，断言的是实际 Git 结果（提交树、索引、磁盘、HEAD）。
- 两端类型检查 0 错误；运行时文案 1487 条，0 缺失、0 未使用。
- 在隔离仓库里实测了三处：`rebaseTodoOrder` 读取后不留任何变基状态；`matchesCurrentUpstream` 对含斜杠的远程名比较正确；`git blame` 对含方括号的路径不展开通配。
- 没有在真实的 VS Code 扩展宿主里运行。

## 处理结果

三处遗漏已修复。

| 遗漏 | 处理 | 验证 |
|---|---|---|
| 推送确认设置不生效 | "提交并推送"调用推送命令时带上标记；命令注册处与说明注释补上该参数 | `pushConfirmation`（新，5 项）：在真实的临时仓库上，三档设置各自"对话框是否弹出、推送是否发生"；并通过真实的提交视图确认标记被传递 |
| 文档未同步 | ARCHITECTURE.md：合并约定改为与代码一致（关闭即丢弃），布局补 2 个文件并更新 3 个目录的概述，命令清单补 2 个命令和 3 个参数。两份 README：暂存区的说法改为"默认不用，可选"，补 7 项功能和设置列举 | 文档提到的每个文件都存在；命令参数与源码注册逐一对应 |
| 变更日志缺失 | 加"行为变化"一节：更新后自动打开 Update Info、保留天数可为 0、提交并推送的确认设置 | — |

修复时另发现并补上一处：`retentionDays` 的中文设置说明还是旧说法，没有写"设为 0 停止记录"，已更新。

修复后：37 个测试文件 289 项通过；两端类型检查 0 错误；翻译无缺失。
