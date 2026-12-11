# 变更记录

## 0.1.40 — 2026-12-11

- **「全部恢复」按字面意思恢复全部**：面板点「全部恢复」（命令行 `restore <归档> --all`）现在会
  按「工作区 → 全部会话 → 默认设置 → 备份里的插件」依次恢复，不再需要单独点「恢复插件」。
  - 已在本机装过的插件仍然跳过，不会覆盖正在运行的副本；覆盖仍要走 `--force`。
  - 只想恢复数据：命令行加 `--plugins none`；单独 `restore`（不带 `--all`）仍然不安装插件。
  - 插件装完需要重启引擎才会加载，恢复结果里会写明。
- README 同步说明；「重装 App 之后怎么恢复」改为市场优先，`.tgz` 从本地导入明确标为离线备选。
- 测试 153 → 155（新增「`--all` 装回插件」「`--all --plugins none` 保持纯数据」），面板自测同步更新。

## 0.1.39 — 2026-12-11

- 只改文档，代码无变化：
  - README 新增「重装 App 之后」：卸载重装会清空私有目录，先从插件市场装回本插件，再恢复会话、
    设置与工作区；其它插件用「恢复插件」单独装回。
  - README 首屏补一句：重装后可以从插件市场装回本插件，备份里也存了一份插件包。

## 0.1.38 — 2026-12-11

- 只改文档，代码无变化：
  - README 增加 DSH Go 插件市场安装说明，并把市场作为推荐安装方式。
  - 删除「目前没有提交通道」的过期说明，补充市场收录后的安装步骤。
  - 统一 DSH Go 称谓与说明文语气；示例路径改为通用路径，去掉作者本机路径。
  - 隐私说明补充 `--no-mirror` 的代价、设置文件中手写 Key 的风险，以及归档未加密的提醒。

## 0.1.37 — 2026-12-11

- 修复一个会误删**别的 `DSH_HOME` 的备份**的清理缺陷：
  - 保留策略原来把共享目录里扫到的所有归档一起排序，只留最近 2 份整机备份；用临时 `--dsh-home`
    跑导出时，本 home 的新归档排在最前，共享目录里原有的归档被当成「超期」直接删除。
    现在只清理**本机索引里登记过**的归档，索引外的文件一律不动（仍会在 `list` 里列出来）。
  - `--no-mirror` 不再执行清理：这次导出没有写共享存储，清理只会删掉上次留下的可用副本。
- README 的「保留份数」写明这两条边界；RELEASING 的自测一节补一条提醒：手动跑 `export` 必须把
  `DSHGO_PERSISTENT_DIR` 指到临时目录。
- 测试 151 → 153：新增「索引外的归档必须保留」「`--no-mirror` 不碰共享目录」；原保留用例改用
  自己的隔离存储，避免被其他用例留在共享目录里的归档干扰。

## 0.1.36 — 2026-12-11

- 内容扫描改为**默认关闭**（反馈：把「扫描上限 64 MiB」误当成「备份上限」，而且默认读全部内容太重）：
  不加 `--scan` 时只按文件名规则判定（`.env`、`*.pem`、`id_rsa*` 等照旧不打包），一个字节都不读；
  导出结果里 `contentScan` 为 `off`，命令行会打印一行「内容扫描：关闭」。
- 开启后只扫 **64 KiB 以下**的文本文件，整篇读；超过上限的文件**直接跳过并计数**（`contentSkippedLarge`），
  不再抽首尾各 1 MiB —— 只读了一半就下结论更容易误导。
- 三个上限：`--scan-max-files <n>`（默认 2000）、`--scan-max-file-size <KiB>`（默认 64，单位由 MiB
  改为 KiB）、`--scan-budget <MiB>`（默认 64）。`--no-scan` 仍接受，且与 `--scan` 同时给出时以它为准。
- 备份本身的体积上限没有变：单文件 1 GB、整包 20 万文件 / 20 GB；0.1.34 的 64 MiB 只影响扫描。
- 测试仍是 151：改写 6 条扫描用例（默认关闭、`--scan` 开启、`--no-scan` 仍生效、超限文件跳过计数、
  数量上限、全文字面命中的回归）。

## 0.1.35 — 2026-12-11

- 只改文档，代码无变化：
  - README 的安装命令改成手机上实际可用的路径（`/sdcard/Download/DSH-Go/...`）。
  - README 的 Node 版本要求改成 ≥ 22.15（内置 zstd 的最低版本），与 `package.json` 一致。
  - 发布流程文档去掉与本机环境相关的细节。

## 0.1.34 — 2026-12-11

- 新增 `--no-scan`：跳过工作区内容扫描，只保留文件名规则（`.env`、`*.pem`、`id_rsa*` 等照样不打包）。
- 内容扫描默认值改成「少文件、大文件」：每工作区 2000 个文本文件（原 20000），单文件全文上限 64 MiB
  （原 16 MiB）；超过上限的仍抽首尾各 1 MiB，读取总量仍是 256 MiB。
- 三个上限可在命令行调：`--scan-max-files <n>`、`--scan-max-file-size <MB>`、`--scan-budget <MB>`。
  抽样警告里的数字跟着配置走，不再写死。
- 测试 149 → 151：`--no-scan` 必须静默、`--scan-max-files` 截断要计数并告警、抽样窗口与告警文案一致。

## 0.1.33 — 2026-12-10

- 继续放宽内容扫描（反馈：1 MiB 还是太小）：
  - 全文扫描上限 1 MiB → **16 MiB**；超过 16 MiB 的文件抽开头和结尾各 1 MiB（中间那段会漏，报告里写明
    有几个这样的文件）。不再有「完全不读」的文本文件。
  - 每工作区上限 10000 → 20000 个文件，读取总量 64 MiB → 256 MiB，触顶仍写进警告。
  - 导出结果里的 `contentOversize` 换成 `contentUnscanned`（因数量/总量上限没扫到的文件数）。
- 让全文扫描变便宜：`高熵串` 从正则改成手写字节扫描（40+ 连续 base64 字符、且大小写数字齐全），
  整体成本 22.8 → 8.9 ms/MiB（含读盘与解码），60 MB 工作区约 0.5 s，2 MiB 单字符文件 11 ms。
- 测试 148 → 149：2 MiB 文件中间位置的密钥必须告警（原来正好落在抽样间隔里会漏）、17 MiB 文件只抽首尾
  且 `contentSampled` 计数正确、抽样告警出现在导出报告里。

## 0.1.32 — 2026-12-10

- 修复内容扫描的覆盖范围（反馈：原来的上限太小，文件稍大就扫不到）：
  - 旧行为只读 ≤256 KiB 的文件，而且只读**开头 64 KiB**。一个 390 KB 的 Markdown 里写死一个 `sk-` 密钥，
    既不告警、也不算跳过，是静默漏掉的。
  - 现在：≤1 MiB 整篇读；1–4 MiB 抽开头、中间、结尾各 64 KiB；>4 MiB 不读，但计入报告的
    `contentOversize`，命令行会打印「N 个文件超过 4 MiB，未做内容扫描」。每工作区的文件上限
    2000 → 10000，另加 64 MiB 读取总量上限，触顶时同样写进警告，不静默省略。
  - 导出结果里每个工作区新增 `contentScanned` / `contentSampled` / `contentOversize`。
- 修复：`高熵串` 那条正则用了三个「从当前位置扫到串尾」的前瞻，遇到长串重复字符会平方级回溯——
  一个几 MB 的单字符文件（压缩后的 bundle、日志）能让一次导出占满 CPU 好几分钟。改成线性实现
  （先找连续串，再在串内判断字符类别），同一个文件 11 ms。
- 顺带：`sk-` 规则允许 `-` 和 `_`，`sk-proj-…` / `sk-ant-…` 这类真实格式能识别；高熵串改为要求
  大小写和数字出现在**同一段**连续串里，40 位十六进制 sha1 不再误报。
- 测试 145 → 148：大文件尾部的密钥必须告警、抽样与超限的计数正确、2 MiB 单字符文件必须 5 s 内扫完。

## 0.1.31 — 2026-12-10

- 文档同步，**无功能改动**。这次发版只为让 npm 上的 README / CHANGELOG 与 GitHub 一致。
- README：去掉内部阶段用语（「阶段 I」「阶段 2」「S2」），把已过时的「面板范围勾选在阶段 I」更正为
  「面板的范围勾选与『恢复工作区』从 0.1.24 起」；插件示例里的包名改用 `<包名>` 占位符。
- CHANGELOG：历史条目里的内部编号与 spike 代号、本机实测数据改为中性表述，不影响功能描述。
- 代码零改动（只有 `package.json` 版本号与 `lib/index.js` 的 `VERSION`），测试 145 项 + panel smoke 全过。

## 0.1.30 — 2026-12-10

- 修复真机问题：点「立即备份」后偶尔整页变成「连不上插件」，点「重试」才恢复。原因：范围视图的
  统计在 invoke 里同步遍历全部会话、工作区文件树和插件目录，冷缓存下约 **2.4 s**，
  而桥的 invoke 上限是 **3,000 ms**；超时返回 504，App 就画成加载失败。现在统计移到 worker 线程，
  `backupNow` 立即返回（约 5 ms），范围视图先显示「统计中」，算好后自动刷新；结果缓存 5 分钟，
  每次任务结束（备份/恢复/装插件）失效重算，引擎启动 2.5 秒后预热。
- 面板视图加兜底：渲染异常不再把整页交给 App 的错误页，而是显示「这一屏没读出来，点刷新再试」，
  异常写进引擎日志；数据函数读不到侧车时按空处理。
- 测试：新增「打开范围视图不得同步走盘（<500 ms）」「大小在后台到达」两项断言。

## 0.1.29 — 2026-12-10

- 修复（真机反馈）：「恢复说明」整页把 50 多行文本逐行铺开，被 App 截断（「还有 13 项没有显示」），
  连页尾的「返回」一起被挤出屏幕。现在只列 4 条速查（装回插件 / 恢复会话 / 恢复工作区 / 设置与凭据），
  加一行「复制完整说明」（副标题是文件路径），页尾固定有「返回」；全文走剪贴板。
- 状态行按要求改为**只在进行中显示**（真机反馈）。任务完成或失败后，同一行再出现一次，
  约 12 秒后自动刷新收起；15 分钟以前的旧结果不再重播（引擎重启也不会把昨天的「完成」翻出来）。
- 清理：删掉一次测试恢复留下的目录、任务记录和登记记忆；恢复说明页的截断上限常量
  `NOTE_MAX_LINES` 随旧渲染一起删除。
- 测试：新增「完成只画一次」「进行中仍显示进度」两组断言；说明页断言改为速查行。

## 0.1.28 — 2026-12-10

- 面板主界面重做（真机反馈：字太多、第一眼看不到重点）。主界面只剩四块：**最近一次任务**一行、
  **备份列表**、**立即备份 / 刷新**两个按钮、**设置与说明**入口；原来铺在主界面的
  备份位置/份数/插件包/版本/范围说明/恢复须知全部收进子页。
- 选中备份后不再渲染一堆段落，只多 4–6 个短行：恢复工作区、恢复插件、恢复一个会话、
  恢复界面设置、恢复引擎设置、删除（副标题 ≤ 8 字）；「全部恢复」仍是独立确认块。
- 新增「恢复结果」子页：落地路径（点按复制）、是否加入工作区列表、恢复的会话数、最多 4 条提醒；
  主界面只用一行摘要，例如「工作区 1 个 · 已加入工作区列表」，目录已被删时显示「目录已不在」。
- 新增「设置与说明」子页：备份位置、备份数量、插件包、版本、恢复说明。
- 状态行去掉「最近任务：」前缀；插件行在全部已安装时写「2 个 · 已安装」，不再出现「0/2 个可装」。
- 测试随布局更新（设置页、结果页、行标题、确认删除的行内文案）。

## 0.1.27 — 2026-12-10

- 恢复后**自动加入工作区列表**（真机反馈）：恢复任务结束时，面板对 `workspacePaths` 里的
  每个目录调用宿主引擎的 `ctx.workspaceRegistry.create(path)` —— 与 App 自己「添加工作区」是同一个
  服务，App 通过 `workspace/follow` 实时刷新，**不需要手改 `storages/workspace.json`**。
  `create` 幂等：重复恢复或再打开面板都不会多出一行。
- 自动加入可以关：「恢复工作区」里新增开关（本机偏好 `panel.json` 的 `autoRegisterWorkspaces`，默认开）。
  关掉、宿主机没有注册表、或 `create` 被拒时，面板照样列出路径并提示手动「添加工作区」，
  失败会带上原因；目录已被手动删掉时只说「已经不在了」，不报原始错误。
- 触发时机：打开面板时补一次；本面板发起的恢复另起 1.5 s 轮询，完成后登记并调 `dshGo.refresh`
  让面板自己更新（老桥不认 `refresh` 只是不自动刷新，登记不受影响）。
- 处理结果按任务 id 记在 `panel.json`（最多 20 条），引擎重启后不会把很久以前的恢复再登记一遍。
- 面板偏好写入改为**合并**：改备份范围不再清掉自动加入开关，反之亦然。
- 测试：panel smoke 增加「自动加入 / 被拒回退 / 目录已删 / 结果持久化 / 开关」五组断言。

## 0.1.26 — 2026-12-10

- 修复（真机反馈）：恢复完成后面板只说「恢复备份 · 完成」，不写文件落到哪。现在恢复类任务
  结束后，主界面直接列出 `workspacePaths` 里的每个目录（原目录未改动），点一行复制路径，
  并写明「App 的工作区列表单独登记：到 工作区 → 添加工作区 选上面的目录」；
  同时显示恢复了多少会话（`--session none` 时为 0，就不显示）和最多两条 `needRestart` 提醒。
- 「恢复工作区」预览的每一行补上该工作区在归档里的大小（如 `约 8.6 MB`），点确认前能估算要占多少空间。
- 「恢复工作区」预览不再对**嵌套工作区**承诺落点：包含在另一个工作区里的目录（如
  `/root/workspace/dshgo-backup` 之于 `/root/workspace`）标「本次跳过（--workspace w1 可单独恢复）」，
  与 CLI 的实际行为一致；标题里也写明有几个会被跳过。
- 说明：面板从不写 App 的 `storages/workspace.json`。工作区恢复只落地文件，列表要靠
  「添加工作区」这一步；这是有意为之，避免动 App 自己的注册表。
- 测试：panel smoke 增加恢复结果断言（路径出现、提示添加工作区、`copyPath` 返回 `copy`）。

## 0.1.25 — 2026-12-10

- 修复：`restore --plugins` 里的 `dsh plugin ...` 子进程原先继承**环境里的** `DSH_HOME`，
  用 `--dsh-home` 跑恢复时会把插件装到另一个 home（默认 `~/.dsh`）的 profile。现在显式传
  `DSH_HOME=<本次 dshHome>`，`allow-version` 与 `add` 两条命令都走同一份环境。
  面板路径本来就在 `startCli` 里设了 `DSH_HOME`，不受影响。
- 测试：stub `dsh` 记录子进程的 `DSH_HOME`，断言它等于 `--dsh-home`；合成 145 项全过。
- 0.1.24 已发布到 npm（latest）与 GitHub Release，但不含这条修复。

## 0.1.24 — 2026-12-10

- 面板「立即备份」改成**范围视图**：会话 / 设置 / 工作区 / 插件四个勾选框，各带数量与大小，
  另显示预计总量和「疑似敏感文件 N 个默认不备份」。首次默认勾会话 + 设置（旧版行为），
  之后把选择记在 `$DSH_HOME/dsh-go-backup/panel.json`（本机状态，不进归档）；全不勾会提示至少选一项；
  读不懂的多选事件保持原选择，不会静默清空（多选回传 `{ values: [...] }`，也兼容数组与单值）。
  估算在打开视图时算一次（真实数据约 1 s，全量会话 / 工作区 / 插件），点勾选框不再重扫；
  工作区估算有 4 万条目录预算，超出时大小标 `≥`。
- 面板主界面新增**「全部恢复」**（原来的确认按钮从「恢复所选备份」改名）：等价
  `restore <归档> --all --recover-shared`，即**工作区 → 全部会话 → 默认设置**；插件仍不自动装。
  之前面板的整包恢复只写会话、遇到工作区只告警。
- 面板新增**「恢复工作区」**入口（归档 sidecar 里有工作区时出现）：逐条列出工作区与**将会落到的目录**
  （原路径不存在 / 空目录 / 有内容 / 上级不可写分别写明，预览用 dry-run，不创建任何目录），
  可开启 `--workspace-in-place`；被占用的目标要**连点两次**才开启 `--workspace-overwrite`；
  最后「恢复工作区」再确认一次。只恢复其中几个 key、换落点仍用命令行。
- 最近一次导出只落在私有目录时（共享存储不可写），面板顶部新增醒目告警，写明卸载即丢与补救办法。
- sidecar 的 `workspaces` 摘要增加 `originalPath`，面板才能预览落点；0.1.19–0.1.23 的旧 sidecar
  没有该字段，仍然可以「恢复工作区」，只是不显示预览（由 CLI 按原路径决定）。
- 内核：`planWorkspaceTarget({ dryRun })`（预览不建目录）、`collectWorkspaceFiles({ maxEntries })`
  返回 `truncated`、新增 `lib/core/prefs.mjs`（范围规范化与原子读写）。
- 测试：合成 145 项（新增 4 项：`--all` 带默认设置、`--all` 部分失败、dry-run、条目预算）、
  panel smoke 新增范围勾选、选择记忆（跨进程重载）、工作区视图三种落点、视图预算、私有目录告警。
- 发布：本版起 npm latest 与 GitHub Release 对齐。

## 0.1.24
## 0.1.23 — 2026-12-10

- 新增：`restore --plugins none|auto|<包名,...>`（默认 `none`，`--all` 也不含插件）。`auto` 装归档里所有
  可恢复的插件；写包名按**包名**（不是 safeName）精确指定，写错或指定了不可恢复的插件按用法错误退出 3。
  条目 `restorable: false` 在 `auto` 下跳过并写明原因、任务记 `partial`；显式点名则直接拒绝。
- 恢复流程（`lib/core/plugin-restore.mjs`）：先按 `safeName` 定目标 `$DSH_HOME/dsh-go/plugins/<safeName>`
  （只用 `safeName`，manifest 的 `sourcePath`/`source` 只作展示，归档不可信），再在解出的副本里
  **重新做一次预检**（`dsh.bundle.patch` 与 `main` 必须在包内，否则 `dsh plugin add` 会装成普通依赖还不报错），
  然后备份 profile 的 `package.json` / `pnpm-lock.yaml` 到 `rollback/<restoreId>/plugins/<safeName>/`，
  最后复制 + `dsh plugin --profile <profile> add <目录>`。`profile` 取归档里第一个本机存在的 profile，
  都不存在则按记录的名字首次初始化。
- 同名冲突（实测：`dsh plugin add` 对同名包是静默重链，不会报错）：目标目录已存在、或 profile 已经登记该包
  → 默认跳过并提示；`--force` 先把旧目录 rename 成 `<name>.bak-<ts>` 再装（`.bak` 不删除）。
  `--allow-oversize` 只管体积，不能当覆盖用。
- 失败回滚：`add` 非零退出、找不到 `dsh`、超时（**300 s**）或任何复制错误 → 删除半装的目录、
  把 `.bak` 改回原位、还原 `package.json`/`pnpm-lock.yaml` 的字节、删掉 pnpm 可能留在
  `node_modules/<包名>` 的链接（实测 `plugin remove` 会留），任务记 `partial`，其余插件照常继续。
- `engines.dsh` 兼容性：按当前 DSH 版本比对（宽松比较，`0.2.2-rc.1` 算进 `>=0.2.1-rc.2 <0.3.0-0`），
  不匹配默认拒绝；`--allow-engine` 先写**精确版本豁免**
  （`dsh plugin allow-version <pkg>@<ver> --dsh-version <当前> --accept-risk`）再 add。
  范围解析不了或本机版本未知时不做预判，交给 `dsh plugin add` 自己拒绝。
  新增 `--dsh-version <版本>` 可显式指定比对用的版本（检测不到引擎版本时有用）。
- `auto` 只在**本机已安装**备份插件自身时跳过（profile 已登记，或 `dsh-go/plugins/<safeName>` 已存在）：
  避免替换正在运行的副本。重装 App 后本机没有它，`auto` 会把它当普通插件装回（换机后不用先手动装插件）；
  已安装时警告写明 `--plugins @song860/dshgo-backup --force` 才能覆盖/升级；显式点名装回时警告
  「当前运行的副本会被替换，装完需重启引擎」。
- npm 安装的插件不进包：按 `name@version` 交给 `dsh plugin add` 联网装（无 integrity 校验，见已知限制）。
  **例外**：备份插件自身即使来自 npm 也整包打包源码（`kind` 记 local），归档内含可直接运行的 CLI
  （需手动 `tar -xf` 解出，不会自动安装）。
- sidecar 摘要的 `plugins` 从 `{name, version}` 扩展为 `{name, version, safeName, kind, restorable, problem?}`：
  面板要在动手之前就显示「已存在 · 将跳过」。旧 sidecar 没有这些字段时按「可恢复」处理（与 CLI 同规则）。
- 面板：选中带插件的备份后多一行「恢复插件（N 个，可装回 M 个 · 需重启引擎）」，进去逐项「装回」；
  点一次是确认态，第二次才真正开始；已存在的行写「已存在 · 将跳过（命令行 --force 可覆盖）」，
  点它只给带同样提示的 toast；面板顶部说明覆盖与引擎豁免只能在命令行用。
  「全部恢复」仍然不含插件。新增任务阶段 `install-plugin`。
- 输出：`restore` 的文本结果列出每个插件的安装结果与 `.bak` 路径；报告新增 `plugins`（含跳过的条目）；
  任务状态新增 `plugins: {installed, failed, skipped}` 与 `pluginNames`；归档里有插件但本次没装时会写警告。
- 导出/`sync` 同时发布 `<共享存储>/<包名>-<版本>.tgz`（npm 形状，`package/` 根）：重装后可用
  App「从本地导入」装回，不需要终端；`plugin.json` 记录 `{name, bytes, sha256}`，下次发布只删除
  上一次记录过的旧 tgz，不碰未记录的文件；生成失败时只警告，目录方式仍可用。
- 恢复说明不再写死 `/root/.dsh`：写入本次实际 `DSH_HOME`（桌面与他人的机器上同样正确），
  并加回归断言（说明里不得出现 `/root/.dsh`）。
- 测试：合成测试 124 → **141 项全过**，`panel-smoke` 通过。新增 17 项：本地插件装回并调用 `dsh plugin add`、
  已存在默认跳过（含 `--allow-oversize` 不覆盖）、profile 已登记跳过、不可恢复跳过并 `partial`、
  未知/不可恢复包名退出 3、`--plugins` 默认不装、共享盘归档须先 `import`、`add` 失败回滚
  （package.json/lockfile/node_modules/目标目录）、`--force` 失败时旧目录复原、`dsh` 不在 PATH、
  `engines.dsh` 不匹配与 `--allow-engine` 的 allow-version → add 顺序、npm 插件按版本安装、
  `engines.dsh` 范围比较与 300 s 超时常量、`auto` 在本机未装时装回插件自身、已安装时跳过并提示
  `--force`（显式点名 + `--force` 覆盖改名）、npm 安装的备份插件自身仍整包打包并可离线装回、
  导出同时发布 npm 形状 tgz（`package/` 根、可解出 CLI）且旧 tgz 只删记录过的那个。
  面板 smoke 新增插件入口、确认态、冲突文案与
  「全部恢复不装插件」的断言。
- 真机数据（2026-12-10，只读真实 `profiles`/`dsh-go/plugins`/`sessions` 副本 + 临时 `DSH_HOME` + PATH 上的
  stub `dsh`，未写 `/sdcard`、未动真实 profile）：`--with plugins` 0.34 s / 2 插件 / 27 文件；
  `restore --plugins auto` → 本地插件装回、`diff -r` 与真实源码一致、
  `dsh` 调用正是 `plugin --profile web add <目标>`、自身按旧规则「已在运行」跳过（最终规则改为按安装状态，
  合成测试覆盖）；再恢复一次 → 跳过并提示已存在；
  `--force` → 旧目录改名为 `<插件目录>.bak-<时间>`；`add` 失败 →
  profile 的 `package.json` 与 `pnpm-lock.yaml` sha256 与恢复前一致、`node_modules` 链接与目标目录清除、
  任务 `partial`；`--force` + 失败 → 旧目录 `OLD.md` 内容原样回位。含全部真实会话的整包
  （56.8 MB、225 文件）`restore --all` 5 s 写回全部会话、**没有**安装插件也没有调用 `dsh`。
  临时目录已清理。

## 0.1.22 — 2026-12-10

- 新增：`export --with plugins` 备份**原生插件**。只备 profile（`profiles/<profile>/package.json` 的
  `dependencies` / `dsh.profile.bundles`）登记过、`package.json` 带 `dshGo`、且非官方
  （`@deepseek-ai/*`、`dsh-go-bridge`）的插件；`dsh-go/plugins/` 下未登记的旧副本只在报告里列名字，
  不打包（避免装回去出现两个同名面板）。
- 来源分两类：本地源码（依赖值 `link:`/`file:`，或源码在 `dsh-go/plugins/`）整目录进包；
  npm 安装（版本/区间）只记 `name@version`，不打包文件，恢复时由 `dsh plugin add` 联网安装。
  本地源码默认排除 `node_modules`、`test/`、`.git/`、`tmp/`、缓存与 `*.log`；
  `--include-node-modules` 可把依赖树一起打包。
- 可恢复性预检（依据早期实测）：`dsh.bundle.patch` 指向的补丁文件与 `main` 入口必须在包内。
  缺失时源码仍会打包（保住数据），但 manifest 记 `restorable: false` + `problem`，任务 `partial`，
  恢复流程会跳过——`dsh plugin add` 对这类包会装成普通依赖（同名替换还会把它踢出 bundles），仍然退出 0。
- 去重：同一份备份里两个插件贡献相同的 `panels` / `session.actions` id 时，只保留先登记的那个并告警；
  `dsh-go/plugins/` 的未登记副本与已备份插件贡献相同 id 时也会点名。
- manifest：`plugins` 条目新增 `kind`（`local`/`npm`）、`registered`（profiles/bundles/dependency）、
  `contributes`（panels/sessionActions）、`dependencies`、`restorable`、`problem`、`sourcePath`（仅本地）；
  `assertPlugins` 对新增字段做结构校验。sidecar 摘要仍是 `{name, version}`，`contains.plugins` 计数照旧。
- 命令行：`--with` 接受 `plugins`；`info` 输出现可发现的原生插件数与包名；`verify` 输出插件数；
  `export` 结果新增 `plugins` / `pluginFiles` / `pluginBytes`，索引条目新增 `plugins` 计数；
  新增任务阶段 `scan-plugin`、`copy-plugin`。
- 修复：`staging` 在本次导出没有产生任何文件时（例如只备份插件、而所有插件都是 npm 安装）不会被创建，
  导致后续 manifest 遍历失败（ENOENT）；现在开跑就创建。
- 测试：合成测试 112 → **124 项全过**，`panel-smoke` 通过。新增 12 项：本地插件整包与元数据、
  未登记残留与面板 id 冲突、npm 安装只记版本、官方/非原生排除、缺补丁标不可恢复、
  两个插件同 id 去重、`--with` 可选性与组合、`--include-node-modules`、包名→安全目录名、
  拷贝计划（包外符号链接、coverage、执行位）、`info` 计数、插件与工作区共用一个归档；
  v2 畸形 manifest 用例补了 8 条插件字段。
- 真机数据（只读源码 + 临时 `DSH_HOME`，未写 `/sdcard`）：真实 `profiles` 与 `dsh-go/plugins` →
  0.34 s、2 个插件（备份插件 22 文件 / 本地插件 4 文件）、未登记的旧副本按「未登记」报出；
  再叠加真实会话与工作区 → 6.74 s、62.6 MB、725 文件，`verify` 通过（插件 2 个）。
  归档内无 `.git/`、`test/`、`node_modules`、`*.log` 成员；临时目录已清理。

## 0.1.21 — 2026-12-10

- 新增：工作区登记 `storages/workspace.json` 纳入默认导出（设置项 `workspace`），恢复时**按 id 合并**而不是整体替换：
  本机已有登记保留，归档里多出来的追加在后；`global.workspaceIds` 本地在前、恢复项追加，
  `archivedSessionIds` 取并集；归档中某个路径在本机不存在时保留登记，并在报告里写明「工作区「标题」的路径在本机不存在」。
  本机登记不是合法 JSON 时这一项直接失败（`partial`），原文件不动。合并前的文件照常进 `rollback/<restoreId>/settings/`。
- 新增：伙伴状态 `companion/state.json` 纳入默认导出（设置项 `companion`，`reload: 'app'`）。
  恢复是整体替换，替换前先备份当前文件到 `rollback/`，可用 `rollback` 还原；
  `defaultRestore` 保持 `false`，避免恢复会话时顺手把伙伴状态改回旧快照，需要
  `--settings companion --allow-engine` 显式指定。
- 合并实现：`lib/core/settings.mjs` 新增 `mergeWorkspaceRegistry()`，兼容 `tables.workspaces`
  的对象表与数组两种形态（数组保持数组），只合并 `workspaces` / `workspaceIds` / `archivedSessionIds`，
  其余字段原样保留；输出仍是 2 空格缩进 + 换行，沿用原子写（临时文件 + rename）。
- 审计：`auditSettingContent()` 增加 `skipPaths`，合并类设置不再输出泛泛的「引用的路径不存在」（改由带标题的合并提示报告），
  疑似密钥告警保留；恢复类设置只用「恢复前请自行确认」，不再复用导出时的措辞。
- 命令行：`restore` 的文本输出会打印已恢复设置的说明/告警（合并了多少项、哪些路径不存在），
  `--settings` 的用法示例更新为 `ui,agents,workspace,companion`。
- 面板：`ENGINE_SETTINGS` 只收 `reload: 'engine'` 的高风险设置，伙伴状态不会被误列进「恢复引擎设置」
  （面板暂未提供入口；CLI 与 `--allow-engine` 已可用）。
- 测试：合成测试 106 → **111 项全过**，`panel-smoke` 通过。新增 5 项：默认导出含登记表与伙伴状态、
  登记表合并（本地在前、并集、缺失路径标注、无关字段保留、回滚还原）、冷启动直接写入、
  本机登记损坏时拒绝覆盖、伙伴状态往返 + 旧文件进 rollback。
  真机数据核对（只读副本，临时 `DSH_HOME`）：真实 `workspace.json`（1 项）与 `companion/state.json`
  导出后恢复到另一份登记（1 项）上 → 合并为 2 项、`workspaceIds` 本地在前、`archivedSessionIds` 82 条并集；
  伙伴状态恢复后 sha256 与真实文件一致。

## 0.1.20 — 2026-12-10

- 新增：`restore --workspace all|none|<key|原路径,...>` 恢复工作区文件。目标目录规则：
  原路径不存在 → 直接恢复到原路径（会话天然接得上）；存在且为空 → 默认落同级 `-restored-<时间>`，
  加 `--workspace-in-place` 才原地恢复；存在且有内容 → 同级 `-restored-<时间>`（原目录不动），
  加 `--workspace-overwrite` 则先把原目录改名为 `.bak-<时间>` 再原地恢复；上级目录不可写则退到
  `$DSH_HOME/dsh-go-backup/restored/<时间>/<目录名>`。
- 新增：`restore --all` 按 **工作区 → 会话 → 设置** 顺序恢复（`--workspace` / `--session` / `--settings`
  显式指定时以显式值为准）；`--workspace-map <from>=<to>[,...]` 支持换机路径映射（父目录自动建），
  `--workspace-dir <目录>` 指定单个工作区落点。
- 新增：`--session none` 明确表示「不恢复会话」；`--all` 与 `--settings-only`、`--settings-only` 与
  `--workspace/--session` 的冲突直接报用法错误。
- 恢复流程：先在同级隐藏目录 `.dshgo-restore-<任务id>-<key>` 复制，按 manifest 逐文件核对大小与 sha256，
  再整目录 `rename()` 到位——校验失败不留半成品；`--workspace-overwrite` 的第二次 rename 失败会把原目录
  改名还原。权限只按 manifest 的 `x` 标记恢复 `0700`/`0600`，`setuid`/`setgid` 一律剥离。
- 工作区恢复按「每个工作区独立失败」处理：一个失败记入报告，其余照常，任务 `partial`、退出码 0。
  会话全部不可恢复且本次只要求会话时仍报错（与旧行为一致）；多类恢复（`--all` 或带设置/工作区）
  则降级为 `partial` 并写警告，不再中止整个恢复。
- 嵌套工作区：`--workspace all` 跳过被另一个已选工作区包含的目录并在报告里标注「已包含在工作区 wN」；
  显式点名 key/路径时照常单独恢复（会有重复内容，报告里提示）。
- 安全：归档**不可信**，恢复目标的 `originalPath` 与 `--workspace-map` / `--workspace-dir` 落点都按导出时的
  边界校验（拒绝 `/`、`/proc`、`/sys`、`/dev`、`/data`、`/sdcard`、`$DSH_HOME` 及其子目录、共享备份目录），
  恶意归档不能借工作区恢复写系统目录；被拒的工作区记 `failed`，其余继续。
- 回滚：覆盖恢复后 `rollback` 会把 `.bak` 还原回原目录；一般恢复则把恢复出的工作区改名为 `<path>.rollback-<时间>`（保留数据，不删除），
  被 `--workspace-overwrite` 覆盖的原目录从 `.bak-<时间>` 还原；恢复记录（台账）新增 `workspaces`。
  新增 phase `restore-workspace`。
- 面板：版本号与阶段文案同步（`restore-workspace` → 「恢复工作区」）；恢复入口与范围勾选当时尚未提供。
- 测试：合成测试 89 → **106 项全过**，`panel-smoke` 通过。新增 17 项：四条目标规则、覆盖原子性、
  哈希失败不落盘、`+x` 保留且剥离 setuid、`--workspace-map` 建父目录、`--workspace-dir` 指定落点、兜底目录、原路径不是目录、嵌套跳过与显式恢复、
  `--all` 换机顺序、单类失败不中止、未知 key 拒绝、回滚改名。
- 真机数据（只读副本，未写 `/sdcard`、未动真实 `DSH_HOME`）：真实仓库副本（189 文件 / 964 KB）导出 0.6 s、
  恢复 0.97 s，恢复目录与原目录 `diff -r` 一致、执行位零差异；真实会话 + 2 个嵌套工作区
  （`/root/workspace` 与 `/root/workspace/dshgo-backup`）导出 4.1 s / 62.9 MB，
  `restore --all --workspace-map /root/workspace=/tmp/…` 6.7 s：会话全部写回、w2 落到映射目录
  （214 文件，含嵌套仓库 189 文件）、w1 按嵌套规则跳过并写明原因；`tmp/` 与目标同级均无残留。
- 未做：面板仍跑 `runtime/0.1.15`（下次引擎启动才复制 0.1.20）；低磁盘/ENOSPC 分支仍无自动化用例
  （兜底目录只用注入 `writable` 的纯函数测试覆盖）。

## 0.1.19 — 2026-12-10

- 新增：`export --with workspace` 备份工作区文件。归档内是 `workspace/w1/…`（tar 里不写绝对路径），
  manifest 记录 `originalPath` / `title` / 文件数 / 字节数和跳过示例。
- 工作区发现：`storages/workspace.json` 的 `tables.workspaces` 值 + 所有会话 `header.cwd` + `--workspace` 显式路径，
  按 realpath 去重；`/`、`/proc`、`/sys`、`/dev`、`/data`、`/sdcard`、`$DSH_HOME` 及其子目录、共享备份目录一律拒绝；
  不存在/不可读/符号链接跳过并写进报告。登记表为空或损坏时退回会话 cwd 推导。
- 过滤：`.git` 默认包含；`node_modules`、`.cache`/`cache`/`tmp`/`.tmp`/`__pycache__`/`.venv`、`*.log` 默认排除，
  `--include-node-modules`、`--workspace-exclude <glob,...>` 可调整。隐藏文件包含，符号链接永不跟随，
  硬链接展开成普通文件；空目录保留。
- 敏感文件：按文件名默认排除（`.env`、`.env.*`、`*.pem`、`*.key`、`id_rsa*`、`*.p12`、`*credential*`、`*token*`；
  `.env.example` / `.env.sample` / `.env.template` 例外），`--include-sensitive` 才打包；内容命中
  （`sk-`、`Bearer`、`token=`、高熵串）只告警不排除，扫描有上限（≤256 KiB、最多 2000 个文本文件）。
- 规模：默认单文件 1 GB、整包 20 万文件 / 20 GB，按整包合计预检；超限在开跑前报错，
  `--allow-oversize` 显式放行（与只表示覆盖冲突的 `--force` 分开）。空间预检按设备汇总
  （staging + 私有归档 + 共享副本 ≈ 3×），不足时退出码 5。
- 打包：tar 成员清单从 staging 树生成（`-T` filelist，避免几万文件名撞 ARG_MAX），
  带 `--no-recursion --hard-dereference`；新增 phase `scan-workspace` / `copy-workspace`。
  tar 条目上限（40 万）按「文件 + 目录 + 会话」预估，目录树特别多时在开跑前就拒绝。
- 其它：`export --with sessions,settings,workspace` 决定载荷（默认仍是 sessions,settings，兼容旧行为）；
  `--workspace all|current|<路径,...>`（默认 all）；`info` 增加可发现工作区数与路径，`verify` 输出工作区数。
  v1 包仍可校验/恢复（v1 manifest 没有 `workspaces`，读取时按空数组处理）。
- 未做：工作区**恢复**在 0.1.20；面板的范围勾选当时尚未提供（当前面板的「立即备份」仍只备会话+设置）。

## 0.1.18 — 2026-12-10

- 格式：归档升到 **v2**。manifest 新增 `workspaces` / `plugins` 元数据，tar 内可带 `workspace/` 与
  `plugins/` 载荷；读取同时接受 v1 与 v2，旧备份照常校验和恢复。v1 包按 v1 白名单校验，
  不能夹带 `workspace/` 成员；旧 CLI 读 v2 包会明确拒绝（需升级）。
- 格式：`manifest.files` 改为紧凑元组 `[路径, 字节数, sha256, 执行位?]`，manifest 不再缩进；
  带执行位的文件标 `x`，供恢复时补 `chmod +x`（解包用 `--no-same-permissions`，权限会丢）。
- 校验：v2 manifest 校验 `workspaces`（key 唯一且为单段安全名、`originalPath` 必填、`files`/`bytes`
  非负整数）与 `plugins`（`name` 唯一、`safeName` 为单段安全名），并核对
  `workspace/<key>/…`、`plugins/<safeName>/…` 的文件都能归属到已登记条目——否则恢复会写出没人认领的目录。
- 上限（按 v2 规模口径）：`MAX_ENTRIES` 10 万 → 40 万，`MAX_MANIFEST_BYTES` 16 MiB → 64 MiB，
  `MAX_BUFFER` 64 MB → 128 MB。`contains` 新增 `workspaces` / `plugins` 计数（`plugins` 由布尔改为数量）。
- `verify` 结果新增 `formatVersion`，命令行输出显示「格式 v2」；白名单改为按版本取表
  （`PREFIXES_BY_VERSION`），导出、manifest 校验、条目校验三处仍从同一张表派生。
- 本版本仍只导出会话与设置；工作区与插件载荷分别在 0.1.19 / 0.1.22 接入，本次先把格式和校验铺好。

## 0.1.17 — 2026-12-10

- 加固：归档解包前先做「条目集合 == manifest 登记文件」的精确比对，多出的成员、缺失的成员、
  符号链接与超量条目全部拒绝，且在落盘前就失败（0.1.16 及更早只检查列出的文件存在且哈希对，
  未登记的文件会被照常解出来）。
- 加固：解包前按 `manifest.totals.bytes` 做空间预检，不足时以退出码 5 拒绝。
- 加固：归档白名单收成单一常量（`ALLOWED_PREFIXES` / `ARCHIVE_ROOTS`），manifest 校验、
  条目形状校验、导出目录清单三处都从它派生，避免只改一处导致自己写的包读不回来。
- 性能：sidecar 从「整份 manifest 的副本」改为摘要（`createdAt` / `sessions` / `settings` /
  `totals` / `workspaces` / `plugins` 计数 + sha256），面板扫大量备份时不再解析逐文件清单；
  旧格式 sidecar 仍可读，旧备份照常恢复。
- 新增 `import <归档>`：把共享存储（或下载目录）里的归档复制进私有目录，复制走 `.part` → rename，
  校验条目形状后重写自己的 sidecar，并打印本次计算的 sha256；同名已存在时拒绝，`--force` 覆盖。
- 变更（行为）：`restore` 只读私有目录，共享存储与下载目录里的归档必须先 `import`；
  `--recover-shared` 会在恢复前自动 import。面板的恢复入口已默认带上该旗标。
- 新增 `--recover-shared`；`restore` 结果会写明「已从共享存储导入」与其 sha256 前缀。

## 0.1.16 — 2026-12-10

- 修复：`link:` 安装的插件每次导出都告警「插件包未能发布到共享存储」。插件源码改为按 profile
  登记解析（`profiles/*/node_modules/<包名>` 的 realpath；软链缺失时回退到 `dependencies` 里的
  `link:` / `file:` 路径），面板运行 `runtime/` 精简副本时也能找到源码。
- 加固：插件包先打包到私有副本并计算 sha256，校验通过后才镜像到共享存储并再次校验；
  共享存储上的副本与 `plugin.json` 只是镜像，不作为校验来源。导出结果新增 `pluginBundle.sha256`。
- `info` 的 `pluginBundle` 从路径改为 `{path, sha256, version}`；`export` 的 `pluginBundle` 同此形态。

## 0.1.15 — 2026-12-09

- 文档：安装说明补 npm 与 GitHub Release 两条通道，修正「没有发布到 npm」的旧说法；
  `RELEASING.md` 补上发布流程与 Release 附件要求。
- 无代码改动，安装与恢复行为同 0.1.14。

## 0.1.14 — 2026-12-08

- 修复：同一秒内启动的两个任务，面板与测试可能一直看到旧任务（按目录名排序，随机后缀决定顺序）。
  现在按 `startedAt` 取最新任务。

## 0.1.13 — 2026-12-08

- 新增：面板选中备份后可直接「恢复设置」（`ui.json` / `AGENTS.md`）或「恢复引擎设置」
  （渠道补丁、MCP、工作区，需重启引擎），各自两步确认；设置恢复不会写会话副本。
- CLI 新增 `restore --settings-only`：只恢复设置、不动会话。

## 0.1.12 — 2026-12-08

- 插件生成的 CLI 副本现在带 `LICENSE`（MIT 要求副本保留许可），发布到共享存储的 `cli/` 也会带上。
- 任务锁改为 `O_EXCL` 原子创建：两个 CLI 同时启动时不会都认为自己拿到了锁。

## 0.1.11 — 2026-12-08

- 修复（数据安全）：`sync` 在索引缺少哈希时，会拿未经校验的私有副本覆盖共享存储里的归档，
  校验失败后又把共享副本删掉。现在先算源文件哈希、无法确认就保留共享存储版本，复制走 `.part` → rename。
- 修复：单会话导出的 `manifest.totals` 恒为 0；`--no-mirror` 的单会话备份在索引重建后消失。
- 修复：`rollback` 后同一份归档会被判定「已恢复过」而拒绝，现在回滚会清掉台账。
- 修复：恢复时设置失败仍报「完成」；现在任务标 `partial`，命令行打印失败项与原因。
- 修复：未知参数（如把 `--session` 拼成 `--sesion`）被当成「没给」，从而恢复全部会话；现在直接报错。
- 修复：面板在选中多会话备份时有 5 个按钮，超过协议上限 4 个；「挑会话」改为列表入口。
- 修复：面板把已经崩溃的任务一直显示成「进行中」，现在纠正为失败并写明「进程已退出」。
- 修复：极端 `createdAt` 会让「挑会话」整个视图报错；现在退回不带时间。
- 修复：`sync --no-mirror` 被静默忽略；`export-session` 共享存储失败不再静默。
- 加固：导出时扫描设置里的疑似密钥并告警；`umask 077`，归档/sidecar 尝试 `chmod 0600`；
  索引、台账、sidecar 改为原子写；恢复时每写一条会话就落台账，中断后仍可回滚。
- 发布物料：插件包与 CLI 副本带 `LICENSE`；`package.json` 声明 `engines.node >= 22.15`；
  `verify` 也检查 zstd 支持。
- 文档：更正 `--allow-engine` 用法、退出码、附件与 YAML/整包校验的说法。

## 0.1.10 — 2026-12-08

- 修复「挑会话」点某些会话不显示「已选」：列表按时间从新到旧排序，点按却按备份清单的原始顺序取，
  两个顺序不一致时选中的是另一条。现在行里直接带会话 id，点哪条就是哪条；备份列表同理改用文件名定位。
- 「将恢复：」后面改为显示会话标题（原来只显示 id 尾号）。

## 0.1.9 — 2026-12-08

- 面板新增「恢复说明」：在面板内直接看恢复说明全文，可一键复制（协议没有「打开文件」能力）。
- 面板新增「挑会话」：备份里有多个会话时出现，按时间从新到旧列出标题与大小，可只恢复其中一条。
  标题取自引擎的投影缓存（只读，不进备份），老归档没有标题时退回 id 尾号。
- CLI 新增 `restore --session <id,...|all>`；没选中的会话记进 `unselected`，不再算作「部分失败」。
- 共享存储默认路径按平台决定（Android `/sdcard/Download/DSH-Go`、macOS `~/Downloads/DSH-Go`、
  Linux 优先 `~/Downloads/DSH-Go`），面板显示真实路径而不是写死的文案。
- 修复：恢复确认点「取消」后，列表行仍显示「已选」（只 patch 了文字，没有重渲染视图）。
- 修复：设置审计里跳过 `/root/.dsh` 写死，换 `DSH_HOME` 会误报路径不存在。
- 文档：新增 `SECURITY.md`、`RELEASING.md`。

## 0.1.8 — 2026-12-08

- 开源：MIT 许可证、GitHub Actions（Node 24 跑两份测试）、`files` 白名单、`.gitignore`。
- 包名改为 `@song860/dshgo-backup`。
- 恢复报告不再声称「会话无需重启即可出现」——真机上 App 列表可能要重进或重启引擎才刷新。
- 修复：篡改归档的测试硬编码偏移量，包名一变就失效；改为命中 manifest 首字节。

## 0.1.7 — 2026-12-08

- 面板显示当前版本号。
- 设置里的引擎补丁路径跟随 `$DSH_PROFILE`（原来写死 `profiles/web/`，换 profile 会漏备份）。

## 0.1.6 — 2026-12-08

- `export --settings none`：只备份会话，不把设置写进共享存储。
- 面板显示本次备份范围（几项设置、多大，不含附件/插件/凭据）。

## 0.1.5 — 2026-12-08

- 每次导出成功后把**插件包本身**发布到共享存储的 `plugin/`，重装 App 后可原样装回。
- `恢复说明.txt` 补上「拷回目录 → `dsh plugin add` → 重启引擎」三步。

## 0.1.4 — 2026-12-08

- 面板支持删除备份（两步确认），同时清掉共享存储里的归档与 sidecar。

## 0.1.2 — 2026-12-08

- 备份镜像到共享存储，私有目录退化为暂存与索引；卸载重装不再丢备份。
- 把 CLI 与 `恢复说明.txt` 发布到共享存储，不装插件也能恢复。
- 保留策略：整机 2 份、单会话 5 份；每个归档只存一份。

## 0.1.1 — 2026-12-08

- 面板：完成态不再漏英文 `done`；时间改本地时区；列表行改为短标题避免截断。

## 0.1.0 — 2026-12-08

- 首个可用版本：会话与主机侧设置的导出/校验/恢复，面板 + 「导出此对话」。
- 恢复一律分配新会话 id；不备份凭据；不重启引擎。