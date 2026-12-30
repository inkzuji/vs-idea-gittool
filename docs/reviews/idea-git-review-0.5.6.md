# IdeaGitTool 0.5.6 全仓审查与 IntelliJ IDEA Git 对照

2026-12-29 · `f25d184` · 本机 IntelliJ IDEA 2026.3（263.7307.200）· Git 2.56.1

**建议先修正选中范围和写入目标，再补分块提交和图形导航。** 当前日志的基础布局、分支管理、三栏合并、提交历史编辑已经覆盖常用流程。但同样标作“还原所选更改”的两个入口，会对不同数量的文件执行操作。相似问题也出现在仓库、分支和父提交选择上。

[官方交互基准与 11 篇 JetBrains Help 原文](idea-git-official-baseline.md) · [代码规范](../../ARCHITECTURE.md) · [项目功能说明](../../README.zh-CN.md) · [列拖动设计](../superpowers/specs/2026-12-14-log-column-reorder-design.md)

## 先看实际操作结果

| 操作 | 实测或拦截结果 | 修复前的使用建议 |
|---|---|---|
| 单选 `beta.ts`，点日志右侧工具栏还原 | 发出 `alpha.ts, beta.ts, gamma.ts`。同一选区右键只发出 `beta.ts` | 避免用该按钮做部分还原。右键仍受特殊路径、多仓和父版本问题影响 |
| 历史操作选择 `[id].ts` | Git 差异查询和移除预演都额外匹配 `d.ts`、`i.ts` | 对含通配符的名字，暂缓在日志中执行 Get、还原或部分优选 |
| 未跟踪模式设为 `normal`，选一个新目录 | 隔离索引生成的补丁包含被忽略的测试文件及其正文 | 保持默认 `all`，核对勾选文件，避免用整个目录生成提交消息 |
| 在 `main` 上推送 `feature`，被拒后自动 Rebase | 仓库替身记录到推送 `feature` → 变基至 `origin/main` → 再推 `feature` | 对非当前分支不要使用拒推后的自动更新 |
| A、B 仓库各选一个提交，执行 Cherry-Pick 或 Revert | 宿主把两条哈希一起交给 A | 逐仓操作。共享历史的仓库还需核对日志行所属根 |

以上模拟没有向外发送代码、执行远端推送或对用户仓库做还原。P0 表示建议优先防止非预期写入或内容外发，P1 表示会产生错误结果或影响恢复，P2 表示交互、一致性或维护问题。编号用于追踪，验收场景可直接转成回归测试。

## Standards

### S1 · P0 · 混合冲突在用户确认前写入索引

[架构约定第 52–56 行](../../ARCHITECTURE.md#L52)和[功能说明第 84 行](../../README.zh-CN.md#L84)要求在最终确认时标记解决。二进制或无法建立文本模型的文件走 [prepareModel](../../src/features/commit/conflicts.ts#L298) 和 [acceptInGit](../../src/features/commit/conflicts.ts#L518)。[批量接受第 540 行](../../src/features/commit/conflicts.ts#L540)先处理这些文件，随后才询问是否覆盖文本合并结果。[acceptSide](../../src/features/commit/gitOps.ts#L386) 会检出、暂存或移除文件。

**模拟确认**　混选 `a.bin` 和已有合并进度的 `b.txt`，拦截顺序为 `acceptInGit(a.bin)` → 取消。没有实际写入文件。建议先统一确认，再保存会话选择，最终应用前核对外部修改。验收时取消混合选择后，工作文件和各冲突的索引阶段必须与操作前完全一致。

### S2 · P1 · 无参签出默认选首仓

[命令约定](../../ARCHITECTURE.md#L46)要求缺少根时走仓库选择。多仓、无活动文件时，[签出命令](../../src/features/ops/index.ts#L39)先调用 [activeRepo](../../src/features/ops/common.ts#L354)，回退到 `repositories[0]`。随后[签出对话框](../../src/features/ops/branches.ts#L74)仅选择引用。应复用 [RepositoryManager.pick](../../src/git/manager.ts#L123)。验收时从命令面板签出同名标签，取消仓库选择后两个根都不变化。

### S3 · P2 · 历史操作重复刷新

[批处理约定](../../ARCHITECTURE.md#L49)要求多步操作后统一刷新。[Reword](../../src/features/ops/history.ts#L92) 的 [batch](../../src/git/repository.ts#L93) 结束时会刷新，[reportOutcome](../../src/features/ops/common.ts#L53) 入口又刷新。Drop、Squash 和交互式变基也存在同类路径。应让操作层负责刷新，冲突处理后按需重读。用 Git 调用计数验证一次成功操作只触发一轮完整查询。

### S4 · P1 · 设置上游失败仍可能显示成功

[Git Console 约定](../../README.zh-CN.md#L112)要求可追踪命令。[重置到远端分支](../../src/features/ops/engine.ts#L493)对 `branch --set-upstream-to` 同时开启 `quiet` 与 `allowFailure`，没有处理退出码。[执行器](../../src/git/exec.ts#L51)会跳过安静命令的日志。应明确报告“已签出，但未设置跟踪分支”，并记录该写命令。用模拟非零退出码验证。

### S5 · P2 · 分支删除文案固定了错误单复数

[翻译规范](../../l10n/README.md#L19)要求整句和单复数独立翻译。[删除提示](../../src/features/ops/branchDeletion.ts#L100)只有复数键，并拼接跳过数量。[现有测试](../../test/branchDeletion.test.ts#L88)还断言 `1 unmerged commits`。补齐单数和完整数量键，覆盖中英文的 0、1、多项。

### S6 · 维护建议 · 四套变更状态解析

[日志](../../src/features/log/details.ts#L25)、[操作](../../src/features/ops/changes.ts#L25)、[历史补丁](../../src/features/commit/patchCommits.ts#L18)、[暂存记录](../../src/features/commit/gitOps.ts#L321)分别解析 `--name-status -z`。重命名和复制的双路径解析重复，`U` 和未知状态处理不同。这属于维护性判断。建议提取原始记录解析器，各界面独立决定如何展示状态，保留含特殊字符和双路径的测试。

## Spec

### 功能承诺与实际执行

| 编号 | 场景、证据与结果 | 修复与验收 |
|---|---|---|
| F1 · P0 | [只提交勾选文件、用选中 diff 生成消息](../../README.zh-CN.md#L77)。非默认 [normal 模式](../../contrib/00-base.json#L39) 会产生[目录项](../../src/git/repository.ts#L328)。[提交](../../src/features/commit/gitOps.ts#L57)和[补丁](../../src/features/commit/gitOps.ts#L210)对它使用强制添加。[AI 消息](../../src/features/commit/ai.ts#L173)将补丁正文交给[请求层](../../src/features/commit/ai.ts#L127)。**Git 实测**　虚构的 `ignored.test` 被忽略，仍进入隔离索引补丁。是否被发送取决于是否启用并调用生成、提供方及截断位置，没有发真实请求。[手动 Shelf](../../src/features/commit/shelf.ts#L97)还把原始未跟踪路径传给[递归删除逻辑](../../src/features/commit/gitOps.ts#L181) | 聚合目录先展开为明确的未忽略文件清单，提交、AI、Shelf 和回滚共享这份清单。只处理确认过的单文件，保留目录中新出现的文件。用虚构标记断言提交树、补丁、请求体中均无忽略内容，磁盘仍有原文件 |
| F2 · P0 | [分支 Push 和拒推处理](../../README.zh-CN.md#L107)。[分支入口](../../src/features/ops/branches.ts#L294)允许指定分支，[拒推处理](../../src/features/ops/remote.ts#L181)却只判断当前有无分支，[实际更新](../../src/features/ops/engine.ts#L357)固定读 `HEAD` 和 `@{upstream}`。**模拟确认**　推送 `feature` 被拒时会变基 `main` | 只有源为当前分支、目标等于它的上游时允许自动更新。覆盖非当前分支、改推另一远端、推到指定提交三种情况，断言当前 HEAD 不动 |
| F3 · P1 | [强推恢复承诺](../../README.zh-CN.md#L110)。[检测保留旧上游](../../src/features/ops/engine.ts#L371)，[通知回调](../../src/features/ops/update.ts#L97)只传根，[恢复](../../src/features/ops/engine.ts#L434)按新上游重算本地提交。**模拟确认**　原上游 A→B，本地 A→B→L，远端退回 A，恢复计划重放 B、L。[已有测试](../../test/ops-gaps.test.ts#L110)用不同克隆分别检测和恢复 | 在原仓保存旧上游、当前分支和 HEAD。先决定恢复策略，再执行普通更新。执行前检查分支未切换。用同一克隆走完通知链，最终只重放 L |
| F4 · P0 | [Squash 与交互式变基](../../README.zh-CN.md#L69)。[界面允许重排](../../src/webview/dialog/dialogs/ops/interactiveRebase.tsx#L98)，[含合并提交时](../../src/features/ops/history.ts#L164)启用 [transform](../../src/features/ops/engine.ts#L648)，只替换动作。[非相邻 Squash](../../src/features/ops/engine.ts#L789)依赖移动顺序。**实测计划转换**　计划把 C 压到 A，转换后仍为 `pick A → pick B → fixup C`，C 会压入 B。未执行真实变基 | 在能正确重排合并拓扑前禁用不支持的移动和跨提交压缩。在含 merge 的样例上逐项核对父节点、每笔内容和消息，不能只检查最终文件树 |
| F5 · P1 | [冲突后保留 Shelf](../../README.zh-CN.md#L86)。[自动恢复](../../src/features/commit/view.ts#L886)传 `removeApplied=true`，[unshelve](../../src/features/commit/shelf.ts#L117)未判断 `result.conflicts` 就进入最近删除。补丁尚可恢复，但会进入[清理范围](../../src/webview/commit/shelfTab.tsx#L127) | 有冲突时保留原始活动条目。无冲突成功后才按选项移动。覆盖整条、部分文件、取消解决、再次打开和清理 |
| F6 · P0 | [较早提交 Amend](../../README.zh-CN.md#L77)。[候选取首仓](../../src/features/commit/view.ts#L264)，[界面提交只传哈希](../../src/webview/commit/commitPanel.tsx#L107)，[每个仓库复用该哈希](../../src/features/commit/view.ts#L437)。[实现先创建临时提交再变基](../../src/features/commit/gitOps.ts#L134)。B 仓误用 A 仓的旧提交，可能留下额外提交后失败。根提交也没有 `~1` | 明确目标根，按勾选仓库切换候选。执行前验证所有目标可达、操作受支持。覆盖两个独立仓、共同历史和根提交，失败前后 HEAD、索引、工作区保持一致 |

### 图形日志与本地历史专项复核

| 编号 | 观察结果 | 修复与验收 |
|---|---|---|
| F7 · P0 | **Webview 复现**　[工具栏](../../src/webview/log/changes.tsx#L310)把 `allChanges` 传给还原和 Diff，[右键](../../src/webview/log/changes.tsx#L188)传实际选区。[宿主](../../src/features/log/logTab.ts#L685)对收到的路径直接生成并反向应用补丁。选择一个文件却发出三个，隐藏文件也可能被包含 | 工具栏、快捷键、右键共用当前可见选区。无选择或详情切换中禁用写操作。分别验证单选、多选、目录、路径筛选、空选区 |
| F8 · P0 | **Git 实测**　[历史 Get](../../src/features/log/logTab.ts#L613)、[部分变更](../../src/features/log/logTab.ts#L688)、[获取或移除历史文件](../../src/features/log/logTab.ts#L720)使用普通 pathspec。`--` 分隔选项，仍会展开通配符。选 `[id].ts` 时差异和移除预演匹配三个文件。另见[预览](../../src/features/log/fileDiff.ts#L48)和[导出补丁](../../src/features/ops/history.ts#L545) | 复用[提交模块的字面路径规则](../../src/features/commit/gitOps.ts#L22)。用三个同目录文件验证，确认预览、补丁、工作区、索引只涉及被选中的一个文件 |
| F9 · P0 | **模型与命令拦截确认**　[模型](../../src/features/log/model.ts#L185)以哈希去重，[宿主](../../src/features/log/logTab.ts#L126)用哈希反查根，失败回退主仓。同一历史用两个根标识输入后，105 条记录只保留一个根。另选 A、B 各一条，[菜单](../../src/webview/log/menus.ts#L46)允许混选，两个哈希都进入[首仓命令](../../src/features/log/logTab.ts#L476)。独立仓通常失败，共享对象时可能写错仓 | 日志行、图边、缓存、选中项和命令全程带根与哈希。单仓写命令在界面与宿主双重拒绝混选或失效根。两个同源克隆各自定位同一提交，验证只影响目标根 |
| F10 · P1 | [多仓详情](../../src/features/log/logTab.ts#L308)已计算每个根的左右版本，[预览](../../src/webview/log/diffView.tsx#L112)会读取，但[文件动作](../../src/webview/log/menus.ts#L197)统一使用首仓 `left/right`。打开[第二父提交](../../src/webview/log/changes.tsx#L52)下的文件也未携带父哈希。[文件键](../../src/webview/log/changes.tsx#L32)仅含新旧路径，跨根同名文件会相互命中 | 变更项携带根、新旧路径及明确的左右提交，父节点上下文进入选区键。用两个仓的同名文件和两个父版本内容不同的同一文件，核对预览与实际补丁 |
| F11 · P1 | **延迟响应复现**　[reset](../../src/features/log/model.ts#L106)增加代次，但在异步解析哈希后未校验就写回流和行。[前端](../../src/webview/log/store.ts#L161)也直接接收返回值。先查哈希，再切换至无匹配文本，旧响应返回后行数从 0 变成 1 | 每次查询绑定代次，所有异步边界丢弃旧结果并释放旧流。用可控延迟断言最后一次查询的标题、行、选区及详情一致 |
| F12 · P1 | 多仓[路径选择](../../src/features/log/logTab.ts#L829)返回绝对路径，[模型](../../src/features/log/filters.ts#L79)按根转相对路径，右侧[仅显示受影响变更](../../src/webview/log/changes.tsx#L42)却直接拿相对路径匹配原始绝对路径。左侧有提交，右侧可能为空 | 复用每个根的路径归一化，覆盖多仓、同名路径、重命名和目录根。隐藏的文件不得进入还原操作 |
| F13 · P0 | **模拟确认**　[本地历史还原](../../src/features/localHistory/view.ts#L275)等待 `save()`，未检查布尔结果，仍调用[磁盘还原](../../src/features/localHistory/recorder.ts#L330)。替身记录 `save=false → apply → 成功提示`。保存失败后可能覆盖磁盘内容 | 任一保存失败、文档仍脏或写前发生外部修改时停止。先验证全部还原内容可用，再执行写入。模拟多文件中一个保存失败，全部保持原状 |

## 与 IDEA 图形 Git 的差异

表中“已具备”表示主要入口和主流程有代码支撑。“部分”表示有明确缺口。“未见”限定在插件自身，VS Code 自带 Git 可以另行提供部分能力。具体操作步骤与官方链接见[交互基准](idea-git-official-baseline.md)。

| 工作流 | 0.5.6 现状 | 对齐重点 |
|---|---|---|
| Git Log 布局 | 已具备分支树、提交图、文件树、详情、底部或右侧预览、编辑器标签和底部面板。[入口](../../src/webview/log/main.tsx#L145) | 优先让选择、锁定的版本与动作一致，见 F7、F9、F10 |
| 图形与列 | 已具备日期和拓扑排序、第一父项、隐藏合并、长线箭头、全局折叠、引用标签、列拖动、GPG 和高亮。[图形菜单](../../src/webview/log/menus.ts#L334) | IDEA 可单击单条线性分支折叠或展开。插件[只绑定箭头跳转](../../src/webview/log/graph.tsx#L63)。Linearize Merges 存在于本机资源，常规可见性未确认，不列为必做 |
| 父子导航 | 部分。[父方向只取第一父节点，子方向只查缓存](../../src/webview/log/table.tsx#L348) | 多候选时提供选择，支持跨页定位。按提交图而非当前缓存判断是否存在子项 |
| 筛选与搜索 | 已有分支、作者、日期、路径、根、正则、大小写与直接定位。[输入实现](../../src/webview/log/filterBar.tsx#L55)用 600 毫秒延迟或回车触发 | 未见文本搜索历史选择。作者候选[上限 300](../../src/features/log/logTab.ts#L379)，直接查找[默认扫描约 5 万行](../../src/features/log/model.ts#L275)。IDEA 有日志索引管理。建议先支持可取消的深历史定位，区分未加载和确实被筛掉 |
| 分支单击与筛选提示 | [更新筛选或定位分支头](../../src/webview/log/branches.tsx#L237)两种方式已具备。0.5.6 对有效但被过滤的提交[静默返回](../../src/features/log/logTab.ts#L393) | **用户明确选择保留静默行为**。本机 IDEA 仍有该提示和两个操作的资源键，未据此推断它何时弹出 |
| 文件历史、注解 | [文件、选区、行历史](../../src/features/log/index.ts#L184)、[完整注解](../../src/features/log/annotate.ts#L367)、行尾 blame 和修订比较已具备 | [历史路径回溯](../../src/features/log/logTab.ts#L587)固定从 HEAD 开始，需覆盖只在别的分支上发生的改名。“比较修订”选择器[限 500 条](../../src/features/log/compare.ts#L32) |
| 同一文件分块与逐行提交 | **未见**。[勾选项](../../src/shared/commitProtocol.ts#L53)是根加路径，[提交面板](../../src/webview/commit/commitPanel.tsx#L107)只传文件键，[提交](../../src/features/commit/gitOps.ts#L78)取整个文件的工作区内容 | 第一优先的功能补齐。先支持分块，随后支持选择行和同文件跨 Changelist。验证未选内容、已有暂存内容及换行符均保留 |
| 暂存区模式 | 默认 Changelist 模式已有。[文件列表](../../src/webview/commit/commitTab.tsx#L76)未见独立 Staged / Unstaged 和可编辑的 HEAD、Index、Local 三方比较 | 作为独立可选模式实现。合并冲突的三栏编辑器处理另一种场景。官方文档对切换后列表去留表述冲突，先实测并保证可恢复 |
| 提交检查 | [作者、签署、文件移动](../../src/webview/commit/commitPanel.tsx#L243)、[钩子和 GPG](../../src/features/commit/view.ts#L427)已具备 | 未见 IDEA 式选择性格式化、优化导入、诊断、TODO、测试任务、失败详情和重跑。应限制到本次提交范围，并单独处理 Commit and Push |
| 分支与比较 | 常用创建、跟踪、收藏、最近、智能切换、[对调比较方向](../../src/webview/log/main.tsx#L85)已具备 | [Branches 标签和编辑器对话框](../../README.zh-CN.md#L127)属于宿主布局取舍。同步多仓[逐根执行](../../src/features/ops/branches.ts#L56)，未见部分失败后的统一撤销选择 |
| 推送与保护 | [预览、目标、推到指定提交](../../src/features/ops/remote.ts#L78)已具备。Force Push 有二次确认并从[界面](../../src/webview/dialog/dialogs/ops/push.tsx#L179)使用 [lease](../../src/features/ops/engine.ts#L276) | [forceAllowed 固定为 true](../../src/features/ops/remote.ts#L118)，未见按目标分支配置保护规则。[改写检测](../../src/features/ops/history.ts#L67)只查第一个哈希的远端包含关系。应区分源和目标，保护规则在宿主复核，覆盖全部所选提交 |
| Fetch、Pull、Update | 手动抓取、合并或变基更新、冲突处理和更新摘要已有 | IDEA 有自动抓取选项和 Update Info。插件[摘要合计各仓，查看提交只打开首个有更新的根](../../src/features/ops/update.ts#L110)。补齐逐仓前后版本和结果视图 |
| 历史编辑 | Reword、Drop、Fixup、Squash、交互变基、挑选和还原已具备 | 修 F4、F6。[文件级 Cherry-Pick](../../src/features/log/logTab.ts#L685)直接三方应用，未见目标 Changelist 选择。IDEA 支持为部分文件指定列表 |
| 冲突解决 | [三栏 CodeMirror](../../src/webview/merge/controller.ts#L48)、逐块接受或忽略、自动处理、撤销、保存和继续已有 | 补齐 S1、F5。以取消后磁盘、索引、备份一致为验收标准 |
| Shelf 与 Stash | [搁置与部分恢复](../../src/features/commit/view.ts#L577)、[Stash 的 Keep index 和 Include untracked](../../src/webview/dialog/dialogs/commit/stashDialogs.tsx#L36)、Apply、Pop 已具备 | 插件手动 Shelf 可包含未跟踪文件，超出官方文档描述。未见独立 Save to Shelf 保留本地修改入口。明确两种操作的移除、保留和冲突行为 |
| Local History | 文件、目录、项目、选区、标签、还原和补丁已有 | [按自然天清理](../../src/features/localHistory/store.ts#L188)，IDEA 默认按有修改的工作日计。插件另有限制 [2 MiB、目录遍历 2000 文件](../../src/features/localHistory/recorder.ts#L10)。修 F13，并让缺少快照可见 |
| Worktrees、快捷键与外观 | [工作树视图](../../src/features/ops/worktrees.ts#L32)、分支操作、命令和 IDE 风格快捷键已有，工作树总在新窗口打开 | 本次没有创建工作树或逐像素对照。优先验证焦点、快捷键冲突、双击与右键目标，外观细节排在结果正确性之后 |

## 建议执行顺序

1. **先限制误操作范围。** F7、F8、F1、F9、F10、S2。一次操作从界面到执行器都应携带明确的仓库、提交、父版本及文件范围。缺失或过期时停止。把本文的三文件、特殊文件名、忽略样例、同源双仓和双父提交写入测试。
2. **再保证取消和失败可恢复。** S1、F13、F5、F2、F3、F4、F6。逐场景核对 HEAD、索引、磁盘、冲突阶段和保留的备份，补齐受保护分支规则。修复 F11、F12 后再扩展日志筛选。
3. **补齐日常提交体验。** 同文件分块、逐行选择、按块组织 Changelist、提交检查，再评估可选暂存模式。验收样例为同一文件三段修改，只提交中间一段，其余内容与已有暂存状态不变。
4. **补齐图形交互。** 多父子选择、单线折叠、跨页跳转、文本历史、更新结果页和多仓失败撤销。用双方相同的含合并和改名样例操作对照。

## 依据与验证边界

- 以空树到 `f25d184` 为全量基准，共 105 笔历史提交。遍历 `src` 下 142 个文件、30,363 行，解析 131 个 TS/TSX 文件，盘点 124 个命令和 19 个快捷键声明。按风险追踪关键调用路径，未对每一行、全部图标和历史二进制包逐项审计。命令数不代表功能完成率。
- 本轮运行 18 个测试文件，共 **98 项通过**。两端类型检查和严格翻译检查通过，翻译缺失 0、未使用 10。直接内存打包运行，避开[测试入口的递归清理](../../scripts/test.mjs#L7)及涉及删除、工作树等操作的测试。没有运行完整测试套件、真实 VS Code 扩展宿主端到端测试或 IDEA 双端操作录像。
- 动态证据包括真实构建的日志 Webview 加模拟宿主、临时 Git 目录中的只读查询和预演、虚构目录和隔离索引、内存仓库替身、可控的异步查询与变基计划转换。命令拦截能验证插件打算执行的操作，实际磁盘损失或远端结果没有执行。F5、F6、F10、F12 等按静态调用链判断。
- 本机应用的 `Resources/product-info.json` 标明 2026.3。`intellij.platform.vcs.log.impl.jar` 中 `VcsLogBundle.properties` 提供父子选择、索引、筛选提示和预览选项。`intellij.vcs.git.shared.jar` 中 `GitBundle.properties` 提供分支保护、自动抓取、暂存三方比较和分支单击策略。`intellij.platform.vcs.core.jar` 中 `VcsBundle.properties` 提供提交检查、同文件分组。资源键只证明存在相应文案，交互以[官方帮助附录](idea-git-official-baseline.md)和实测范围为限。

**结论**　Standards 共 5 项规范偏差和 1 项维护建议，最需防止混合冲突取消前提前写入。Spec 共 13 项行为问题，最直接的是单选文件却批量还原，以及未跟踪目录扩大补丁范围。功能对照表不重复计入缺陷数量。
