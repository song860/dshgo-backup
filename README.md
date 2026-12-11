# @song860/dshgo-backup · 备份与恢复

[![ci](https://github.com/song860/dshgo-backup/actions/workflows/ci.yml/badge.svg)](https://github.com/song860/dshgo-backup/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@song860/dshgo-backup)](https://www.npmjs.com/package/@song860/dshgo-backup)

DSH Go 手机应用的原生插件：备份和恢复**会话**、**主机侧设置**与**工作区文件**，统一写入同一个归档。
工作区导出从 0.1.19 起支持，恢复从 0.1.20 起支持；面板中的范围勾选与「恢复工作区」从 0.1.24 起提供。

主要特点：

- 备份默认写入共享存储目录，在 Android 上卸载重装 App 后仍然保留；重装后从插件市场可以装回本插件，备份里也存了一份插件包。
- 恢复只读取私有目录中的归档；共享存储或下载目录中的文件需先 `import`（`--recover-shared` 会自动导入）。
  这样设计是因为归档旁的摘要文件可能与归档一起被替换，只有私有副本可作为可信来源。
- 恢复一律生成**新会话 id**，不覆盖、不删除任何已有对话。
- 核心逻辑是独立的命令行工具，不依赖引擎私有接口，也不会主动重启引擎；**不安装插件也可以使用**。

面板集成依赖 DSH Go 的本机引擎（当前为 Android）；命令行工具不依赖 App，可在 macOS/Linux 的 Node 环境中运行。

## 安装

本插件以 MIT 许可发布，包含 `dsh.bundle.patch` 与 `dshGo` 原生声明，可在 DSH Go 插件市场中安装。

### 从 DSH Go 插件市场安装（推荐）

1. 打开 `设置 › 插件 › 插件市场`。
2. 搜索「备份与恢复」或 `@song860/dshgo-backup`。
3. 选择目标主机，点「安装到…」。
4. 安装完成后重启一次引擎，面板才会出现。

市场安装前会核对 npm registry 声明的摘要。

重装 App 后按同样步骤装回本插件即可；没有网络或市场不可用时，用 `.tgz` 离线装回，
见 [重装 App 之后怎么恢复](#重装-app-之后怎么恢复)。

### 从 npm 安装

```sh
dsh plugin --profile web add @song860/dshgo-backup
```

如果 npm 镜像同步滞后，可临时指定官方源：

```sh
dsh plugin --profile web add @song860/dshgo-backup --registry https://registry.npmjs.org
```

### 在 App 内导入 `.tgz`（仅 Android）

已发布的 `.tgz` 可以从 [Releases](https://github.com/song860/dshgo-backup/releases) 下载，不需要自行编译。

1. 下载 `song860-dshgo-backup-<版本>.tgz` 到手机。
2. 打开 App 的 `设置 › 插件 › 已安装`，点顶部「从本地导入」，选择该 `.tgz` 并安装。
3. 安装完成后重启一次引擎，面板才会出现。

也可以直接在命令行安装已下载的 `.tgz`：

```sh
# 共享存储默认是 /sdcard/Download/DSH-Go
dsh plugin --profile web add "/sdcard/Download/DSH-Go/song860-dshgo-backup-<版本>.tgz"
```

### 从 GitHub 安装

需要能够访问 GitHub：

```sh
dsh plugin --profile web add github:song860/dshgo-backup
```

### 从源码目录安装

```sh
git clone https://github.com/song860/dshgo-backup.git
cd dshgo-backup
dsh plugin --profile web add "$PWD"
```

以上方式安装后的功能一致，但来源与升级方式不同。安装或更新后通常需要重启一次引擎。如果已经安装同名插件，使用 App 的「从本地导入」时会被拒绝，需要先卸载。

### 卸载

```sh
dsh plugin --profile web remove @song860/dshgo-backup
```

## 用在哪

- App「全部功能」→「备份与恢复」面板。主界面包含四块：**任务状态**（只在任务进行中显示）、
  **备份列表**、**立即备份 / 刷新**两个按钮、**设置与说明**入口；备份位置、份数、插件包位置和
  版本号都在设置页。
- 任务结束后会再显示一次结果，约 12 秒后自动收起；超过 15 分钟的结果不会重播。
- 选中一份备份后，列表下方出现短动作行：恢复工作区 / 恢复插件 / 恢复一个会话 / 恢复界面设置 /
  恢复引擎设置 / 删除（每行一行副标题），「全部恢复」是独立确认块。
- 恢复结束后的落点、加入工作区结果和提醒都在「恢复结果」子页，主界面只留一行摘要
  （如「工作区 1 个 · 已加入工作区列表」）。
- 面板中的「恢复说明」提供 4 条速查（装回插件 / 恢复会话 / 恢复工作区 / 设置与凭据），并可将完整说明复制到剪贴板；受 App 协议限制，完整说明不以文件形式打开。
- 面板里的「恢复一个会话」：备份里有多条会话时出现，按时间列出标题与大小，只恢复其中一条。
- 范围视图的「会话 / 设置 / 工作区 / 插件」括号里是各自的大小；统计在后台进行，刚打开时显示「统计中」属于正常状态，完成后会自动刷新。统计需要遍历全部会话和工作区，因此不会阻塞按钮。
- 对话右侧栏「信息」→「导出此对话」：单会话备份。

## 备份范围

面板的「立即备份」会先打开**范围视图**，四个勾选框各自带数量和大小：

| 勾选项 | 内容 |
|---|---|
| 会话 | 全部会话（不含 `_no-cwd`） |
| 设置 | `dsh-go/ui.json`、`AGENTS.md`、`profiles/<profile>/cordis.patch.yml`、`storages/workspace.json`、`companion/state.json`（存在时） |
| 工作区 | 发现的全部工作区文件（排除 `node_modules` 与缓存；疑似敏感文件默认跳过） |
| 插件 | 已登记的原生插件源码；本备份插件自身总会附带 |

- 第一次打开时默认勾选**会话 + 设置**；之后会记住上次的选择（保存在
  `$DSH_HOME/dsh-go-backup/panel.json`，仅本机使用，不写入归档）。全不勾选会提示「至少选一项」。
- 视图会显示预计大小和「疑似敏感文件 N 个默认不备份」；工作区较大时，预计大小会显示为 `≥`（估算有上限，不影响实际导出）。
- 估算在打开视图时算一次，勾选框的点按不会重新扫描；改动工作区后重新打开即可刷新。
- 不含附件与凭据。

面板主界面的「全部恢复」等价 `restore <归档> --all`：**工作区 → 全部会话 → 默认设置 → 备份里的插件**。
已在本机装过的插件会跳过；只想恢复数据时加 `--plugins none`，或在面板里单点「恢复插件」逐项确认。

只想要会话、不把设置写进共享存储：

```sh
node bin/dshgo-backup.mjs export --settings none
```

`<profile>` 取 `$DSH_PROFILE`，默认 `web`。

## 备份工作区文件

工作区**不在默认备份里**（默认仍是会话 + 设置），要显式开启：

```sh
node bin/dshgo-backup.mjs export --with workspace                 # 会话 + 设置 + 所有已知工作区
node bin/dshgo-backup.mjs export --with workspace --settings none # 只要工作区
node bin/dshgo-backup.mjs export --with workspace --workspace /path/to/project-a,/path/to/project-b
```

- **工作区发现**：`storages/workspace.json` 登记过的、所有会话 `header.cwd` 指向的、以及 `--workspace`
  显式给的路径，按 realpath 去重。`--workspace all`（默认）用前三类；`current` 用当前命令的目录；
  也可以给逗号分隔的绝对路径（是追加，不是替换）。登记表为空/损坏时只靠会话 cwd。
- **拒绝的路径**：`/`、`/proc`、`/sys`、`/dev`、`/data`、`/sdcard`、`$DSH_HOME` 及其任意子目录、共享备份目录本身；
  不存在、不可读或为符号链接的目录会被跳过并写入报告，不会导致整次备份失败。
- **默认排除**：`node_modules`、`.cache`/`cache`/`tmp`/`.tmp`/`__pycache__`/`.venv`、`*.log`；`.git/` **默认包含**。
  隐藏文件会包含，符号链接不会被跟随，硬链接会展开为普通文件，空目录保留。
  `--include-node-modules`、`--workspace-exclude 'dist,*.tmp'` 可调整。
- **敏感文件**：文件名命中 `.env`、`.env.*`、`*.pem`、`*.key`、`id_rsa*`、`*.p12`、`*credential*`、`*token*`
  的默认不打包（`.env.example` / `.env.sample` / `.env.template` 例外），`--include-sensitive` 才包含。
  **内容扫描默认关闭**：默认只按文件名判定，不读取文件内容；需要时加 `--scan`，此时只读 **64 KiB 以下**的
  文本文件（整篇读，不抽样），更大的文件跳过并计数（报告里的 `contentSkippedLarge`）。内容命中 `sk-`、
  `Bearer`、`token=`、高熵串仅告警，不会排除。上限可用 `--scan-max-files <n>`（默认 2000）、
  `--scan-max-file-size <KiB>`（默认 64）、`--scan-budget <MiB>`（默认 64）调整；`--no-scan` 仍可显式关闭。
  在本机测试中约为 9 ms/MiB，实际速度取决于设备与文件类型。
- **规模**：单文件默认 1 GB，整包默认 20 万文件 / 20 GB，按整包合计在开跑前检查，超过上限会直接拒绝，
  `--allow-oversize` 才放行（`--force` 只管覆盖冲突）。`--workspace-max-file <MB>`、
  `--workspace-max-files <n>`、`--workspace-max-bytes <GB>` 可调。空间按「staging + 私有归档 + 共享副本」
  ≈ 3× 预检，不足时退出码 5。
- **归档结构**：`workspace/w1/…`、`workspace/w2/…`（序号，tar 里没有绝对路径），manifest 里记
  `originalPath`、`title`、文件数/字节数和跳过示例；导出结果的 `workspaces` 字段给出每个工作区的
  跳过计数（`node_modules`、`sensitive`、`too-large` 等）。
- **恢复**（0.1.20 起）：`restore <归档> --workspace all` 把工作区写回磁盘，规则见下一节
  「恢复工作区文件」。`--all` 表示工作区 → 会话 → 默认设置 → 插件一次做完。

## 备份原生插件

插件源码不在默认备份范围内，需要显式开启：

```sh
node bin/dshgo-backup.mjs export --with plugins                     # 只要插件
node bin/dshgo-backup.mjs export --with sessions,workspace,plugins  # 会话 + 设置 + 工作区 + 插件
```

- **只备份已登记的原生插件**：`profiles/<profile>/package.json` 的 `dependencies` 与
  `dsh.profile.bundles` 里登记、`package.json` 带 `dshGo` 字段、且不是官方包
  （`@deepseek-ai/*`、`dsh-go-bridge`）。`dsh-go/plugins/` 下没登记的旧副本会在报告里列出名字，
  但不会打包——它们可能与已安装插件使用相同的面板 id。
- **两种来源**：
  - 本地源码（依赖值是 `link:` / `file:`，或源码就在 `dsh-go/plugins/`）：整个目录进包；
  - npm 安装（依赖值是版本/区间）：只记录 `name@version`，不打包文件，恢复时需要联网安装。
- **本地源码的排除**：`node_modules`、`test/`、`.git/`、`tmp/`、缓存目录、`*.log`。
  `--include-node-modules` 可把依赖树也带进去（通常没必要，恢复时本来就会装）。
- **可恢复性预检**：`dsh.bundle.patch` 指向的补丁文件、`main` 入口必须在包内。
  缺失时仍会打包以保留数据，但 manifest 中会标 `restorable: false` 并写明原因，任务状态记为 `partial`，
  恢复流程会跳过这类插件。
- **去重**：同一份备份里两个插件贡献了相同的 `panels` / `session.actions` id 时，
  保留先登记的一项并告警。
- **归档结构**：`plugins/<safeName>/…`（`@song860/dshgo-backup` → `song860-dshgo-backup`），
  manifest 的 `plugins` 字段记录包名、版本、`engines.dsh`、来源、注册信息、贡献 id、依赖清单和可恢复标记。

## 恢复原生插件

插件不在默认恢复范围内：普通的 `restore` 不会安装插件，`--all` 会一并安装（见下）。
安装插件会替换运行中的代码，因此单点「恢复插件」时仍要逐项确认。

```sh
node bin/dshgo-backup.mjs restore <归档> --plugins auto --session none --settings none   # 装回全部可恢复的插件
node bin/dshgo-backup.mjs restore <归档> --plugins <包名> --session none --settings none
```

- **安装位置**：`$DSH_HOME/dsh-go/plugins/<safeName>`，然后 `dsh plugin --profile <profile> add <目录>`。
  `profile` 取归档里第一个本机存在的 profile；都不存在就按记录的名字首次初始化。安装完成后**需要重启引擎**才会加载。
- **同名冲突默认跳过**：目标目录已存在、或 profile 已经登记该包时只报告而不修改
  （`dsh plugin add` 对同名包是静默重链，不会报错）。`--force` 会先把旧目录改名成
  `<目录>.bak-<时间>` 再装，`.bak` 不会自动删除。`--allow-oversize` 只管体积，不能当覆盖用。
- **失败时会回滚**：找不到 `dsh`、`dsh plugin add` 非零退出、超时（300 s）→ 删除未完成的安装目录、
  将 `.bak` 恢复原位、还原 profile 的 `package.json` / `pnpm-lock.yaml`、清理 pnpm 留下的
  `node_modules/<包名>` 链接，任务状态记为 `partial`，其余插件继续处理。
- **版本不匹配时默认拒绝**：按当前 DSH 版本检查 `engines.dsh`；`--allow-engine` 会先写一个**只对这个版本**生效的
  豁免（`dsh plugin allow-version … --accept-risk`）再装。检测不到引擎版本时加 `--dsh-version <版本>`。
- **npm 插件**不进包：按 `name@version` 交给 `dsh plugin add` 联网装（不校验完整性）。
  例外是**本插件自身**：导出插件时即使它来自 npm，也整包打包源码（`kind` 记 local），
  这样归档里自带工具，离线也能从 `tar -xf` 取出 `bin/dshgo-backup.mjs` 自举。
- **不可恢复的插件**（缺 `dsh.bundle.patch` / 入口）在 `auto` 下跳过并写明原因、任务 `partial`；
  显式指定它会直接报用法错误。
- **`auto` 与备份插件自身**：只有本机**已经安装**（profile 登记，或 `dsh-go/plugins/<safeName>` 里有目录）
  才会跳过，以避免替换正在运行的副本；重装 App 后本机没有它，`auto` 会按普通插件安装。如需覆盖或升级
  已装副本用 `--plugins @song860/dshgo-backup --force`（旧目录改名 `.bak-<时间>`）。
- 面板：选中带插件的备份后点「恢复插件」，逐项「装回」（点一次确认、再点一次执行）；
  已存在的行会写「已存在 · 将跳过（命令行 --force 可覆盖）」。「全部恢复」会一并安装可恢复的插件。

## 恢复工作区文件

工作区**不在默认恢复范围内**，需要显式指定；与会话恢复一样，这是写盘操作：

```sh
node bin/dshgo-backup.mjs restore <归档> --workspace all --session none --settings none  # 只恢复工作区
node bin/dshgo-backup.mjs restore <归档> --all                                          # 工作区 → 会话 → 默认设置 → 插件
node bin/dshgo-backup.mjs restore <归档> --workspace w1,w2                              # 只恢复指定工作区（key 或原路径）
```

目标目录规则（`<path>` 指该工作区在 manifest 里的 `originalPath`）：

| 情况 | 落到哪里 |
|---|---|
| `<path>` 不存在 | **直接恢复到 `<path>`**（原路径，不需要 remap，会话天然接得上） |
| `<path>` 存在但是**空目录** | 默认落到 `<path>-restored-<时间>`；加 `--workspace-in-place` 确认后才原地恢复 |
| `<path>` 存在且有内容 | 落到同级 `<path>-restored-<时间>`（冲突再追加 `-1`、`-2`），原目录不会被修改 |
| 加 `--workspace-overwrite` | 先把原目录改名为 `<path>.bak-<时间>`，再原地恢复；失败时会整体改名还原 |
| `<path>` 的上级目录不可写 | 回退到 `$DSH_HOME/dsh-go-backup/restored/<时间>/<目录名>`，报告中会说明 |

- **嵌套工作区**：`--workspace all` 会跳过被另一个已选工作区包含的目录（它的文件已经在父工作区里），
  报告里标「已包含在工作区 w2」；如需单独恢复，请显式指定它的 key（`--workspace w1`），此时会多一份重复内容。
- **换机后路径不同**：`--workspace-map <原路径>=<新路径>[,...]`；新路径父目录不存在会自动创建。
  单个工作区也可以用 `--workspace-dir <目录>` 指定落点。
- **原子性与校验**：先在同级隐藏目录 `.dshgo-restore-<任务id>-<key>` 复制，按 manifest 逐文件核对
  sha256 与大小，再把整目录 `rename()` 到位——校验失败不会留下半成品目录。
- **权限**：tar 解包用 `--no-same-permissions`，恢复时只按 manifest 的 `x` 标记补 `0700`，其余 `0600`；
  `setuid`/`setgid` 一律剥离（不会恢复出 setuid 文件）。
- **回滚**：`rollback <restoreId>` 把恢复出的工作区**改名**成 `<path>.rollback-<时间>`（不会删除用户数据）；
  被覆盖的原目录会从 `.bak-<时间>` 还原回来。
- **安全边界**：归档不可信，manifest 里的 `originalPath` 以及 `--workspace-map` / `--workspace-dir` 的落点
  都按导出时的规则拒绝 `/`、`/proc`、`/sys`、`/dev`、`/data`、`/sdcard`、`$DSH_HOME` 及其子目录、共享备份目录；
  被拒绝的工作区记为失败，其余继续处理。
- **会话 cwd 不改**：落在 `-restored-` 目录时报告会写明「会话仍指向原路径」，需要时用
  `--workspace-map` 或手动移动目录。

面板中也有入口：选中带工作区的备份 → 点「恢复工作区」。视图逐条列出工作区和**将会落到的目录**
（原路径为空/有内容/不可写都会写明），可以打开「原路径为空时直接恢复进去」（`--workspace-in-place`），
或被占用的目标连点两次开启覆盖（`--workspace-overwrite`）；最后点「恢复工作区」再确认一次。
恢复完成后，面板会对每个落地目录调用宿主引擎的 `workspaceRegistry.create()`（和 App 自己
「添加工作区」同一个服务），新目录直接出现在工作区列表里；这一步可以在「恢复工作区」里关掉
（`panel.json` 的 `autoRegisterWorkspaces`，默认开）。如果关闭该选项、宿主机没有该服务或登记失败，
主界面仍会列出目录（点按一行可复制路径），可据此手动添加工作区。面板不会直接改写
`storages/workspace.json`。更细的控制（`--workspace-map`、`--workspace-dir`、只恢复某个 key）仍通过命令行提供。

## 备份在哪

一次导出会写入以下位置（私有目录在卸载后消失，共享存储保留）：

| 位置 | 用途 | 卸载重装 App 后 |
|---|---|---|
| `$DSH_HOME/dsh-go-backup/archives/` | 私有工作区，快、原子写 | **会消失** |
| `$DSH_HOME/dsh-go-backup/plugin/` | 插件包私有副本，`plugin.json` 记每文件 sha256 | **会消失** |
| `<共享存储>/backups/` | 归档本体 | **保留** |
| `<共享存储>/plugin/` | 插件包镜像（旁边 `plugin.json` 只存摘要） | **保留** |
| `<共享存储>/song860-dshgo-backup-<版本>.tgz` | 插件 tgz（npm 形状，App「从本地导入」用） | **保留** |

共享存储默认按平台决定，可用 `DSHGO_PERSISTENT_DIR` 覆盖：

| 平台 | 默认位置 |
|---|---|
| Android（本 App） | `/sdcard/Download/DSH-Go` |
| macOS | `~/Downloads/DSH-Go` |
| Linux | `~/Downloads/DSH-Go`（没有该目录则 `~/DSH-Go`） |

目录结构：

```
<共享存储>/
  backups/    dshgo-backup-*.tar + .json
  cli/        bin/ lib/ package.json 恢复说明.txt
  plugin/     package.json lib/ bin/ cordis.patch.yml README.md
  plugin.json 插件包摘要（sha256、版本、文件数、tgz 摘要）
  song860-dshgo-backup-<版本>.tgz   npm 形状的插件包（package/ 根）
```

每次导出（整机 / 单会话 / `sync`）成功后都会重写 `cli/`、`plugin/`、`plugin.json`、插件 tgz 和 `恢复说明.txt`，
`plugin/` 只含运行需要的文件，**不含 `test/`**。加 `--no-mirror` 时这些镜像文件都不会更新。

插件包不是直接复制到共享存储的：先在私有目录打包、算 sha256，校验通过后才镜像过去并再算一次；
共享存储上的副本和 `plugin.json` 只是镜像，下次发布仍从 profile 登记的源码重建，
所以共享存储中的文件被修改也不会影响报告或私有副本。`export --json` 的
`pluginBundle` 会给出 `{path, sha256, version, files, tarball}`（`tarball` 为 `{name, bytes, sha256}`）。

**保留份数**：整机备份最近 2 份、单会话导出最近 5 份；每个归档只存一份（在共享存储）。
`--keep-full 3` / `--keep-session 10` 可调。清理只针对**本机索引里登记过**的归档：共享存储里由别的
`DSH_HOME` 留下的、或索引丢失后重新发现的归档，不会被自动删除；`--no-mirror` 也不清理共享存储。

## 重装 App 之后怎么恢复

插件本体安装在 `$DSH_HOME/dsh-go/plugins/` 下，卸载重装后会消失；共享存储里的备份和插件包副本不受影响。

**首选：从插件市场装回**

1. `设置 › 插件 › 插件市场`，搜索「备份与恢复」或 `@song860/dshgo-backup`，安装到本机。
2. 重启一次引擎，面板回到「全部功能」。
3. 选中一份备份点「全部恢复」：工作区 → 全部会话 → 默认设置 → 备份里的插件，一次做完；已装过的插件会跳过。

**离线备选：没有网络、市场不可用，或想全程不联网装回时**，用事先保留的 `.tgz` 从本地导入：

1. 准备 `song860-dshgo-backup-<版本>.tgz`（`Releases` 里的附件，或共享存储里的同名校验副本）。
2. `设置 › 插件 › 已安装 › 从本地导入`，选中该文件。
3. 重启一次引擎。

上面的两种方式都不需要终端，也不需要事先导入备份：面板会直接读取共享存储目录，原有备份立即出现在列表里。

需要终端时（`node` 与 `dsh` 都可用）：

```sh
# 1) 装回插件（只想恢复会话可跳到第 2 段）
mkdir -p "$DSH_HOME/dsh-go/plugins"
cp -r "/sdcard/Download/DSH-Go/plugin" "$DSH_HOME/dsh-go/plugins/dshgo-backup"
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/dshgo-backup"

# 2) 重启引擎：App →「引擎」页 → 重启
```

`$DSH_HOME` 默认是 `/root/.dsh`。目录名不要求等于包名。

**只恢复会话**（不安装插件也可以；CLI 位于共享存储的 `cli/` 目录）：

```sh
node "/sdcard/Download/DSH-Go/cli/bin/dshgo-backup.mjs" list
node "/sdcard/Download/DSH-Go/cli/bin/dshgo-backup.mjs" import <归档名>
node "/sdcard/Download/DSH-Go/cli/bin/dshgo-backup.mjs" restore <归档名> --settings default
```

恢复只读取**私有目录**：共享存储中的归档需先 `import`（复制进私有目录并打印 sha256），
`--recover-shared` 会让 `restore` 自动先导入。面板执行恢复时默认会带上该参数。

如果备份时带了插件（`--with plugins`），归档里也含本插件自身的源码（即使它是 npm 装的）：
它让归档自带走一份可直接运行的 CLI，离线时也能用。连共享 `cli/` 和 npm 都没有时：

```sh
tar -xf <归档> plugins/<safeName>
node "plugins/<safeName>/bin/dshgo-backup.mjs" restore <归档> --plugins auto --session none --settings none
```

## 恢复行为

**只恢复一个会话**有两种方式：

- 面板：选中一个多会话备份 → 点「挑会话」→ 选一条 → 确认。只写入这一条。
- 命令行：`restore <归档> --session <originalId>`（多个用逗号，`all` 表示全部）。
  未选中的会话会记入 `unselected`，不算失败；如果子代理的父会话未被选中，该子会话默认跳过
  （`--allow-orphan` 可保留原引用）。

- 恢复只从私有目录读取归档：共享存储、下载目录中的文件需先 `import`（`--recover-shared` 会自动导入）。
  这样设计是因为归档旁的摘要文件可能与归档一起被替换，只有私有副本可作为可信来源。
- 恢复一律生成**新会话 id**，不覆盖、不删除任何已有对话。
- 被引擎删除过的会话 id 会留下永久标记，因此不能原地恢复；这是设计限制。
- 恢复后副本保留原 `createdAt`，会排在原会话附近，不在列表顶部。
- **App 会话列表可能不会立刻刷新**：数据已经写入磁盘，重启引擎后可以看到；
  部分版本重新进入列表即可。报告不会声称会话已出现在列表中。
- 工作区路径不存在的会话会跳过（并写进报告），避免恢复出打不开的会话；
  换到新机器时先恢复工作区（面板「恢复工作区」或「全部恢复」；命令行 `--workspace all` / `--all`
  会自动先写工作区再写会话），或者手动建好与原机同名的目录再跑一次恢复。
- 面板「全部恢复」= `--all`：工作区先落地，再写会话，最后合并默认设置，最后安装备份里的插件；
  某一类失败时其余继续，任务标记为「部分完成」。

## 包含 / 不包含

默认导出：全部会话（不含 `_no-cwd`）、`AGENTS.md`、`profiles/<profile>/cordis.patch.yml`、`dsh-go/ui.json`、
`storages/workspace.json`（工作区登记）、`companion/state.json`（伙伴状态，存在时）。
工作区文件不在默认范围内，要加 `--with workspace`（见「备份工作区文件」）。

**始终不包含**：`.credentials.yaml`、`sessions/.dsh-go-lifecycle/`、`session.lock`、`package.json`、
`node_modules`、`skills/`、缓存与搜索索引。当前不支持备份附件。

面板里选中备份后会出现「恢复设置」和「恢复引擎设置」两行（两段确认）：前者只写 `ui.json` / `AGENTS.md`，
后者写渠道补丁、MCP、工作区（需重启引擎）。也可以只恢复设置、不写会话：

```sh
node bin/dshgo-backup.mjs restore <归档> --settings-only --settings ui,agents
```

设置恢复默认只做 `ui.json` / `AGENTS.md`；引擎侧设置（渠道补丁、MCP、工作区列表）需要显式加参数：

```sh
node bin/dshgo-backup.mjs restore <归档> --settings ui,agents,profile-patch,mcp,workspace --allow-engine
```

`--allow-engine` 只是放行风险较高的项，不会自动选中它们；要恢复哪几项就写哪几个 key。

两类设置并非整体替换：

- `storages/workspace.json`（`workspace`）是登记表，恢复时**按 id 合并**：本机已有的登记保留，
  归档里多出来的追加在后，`workspaceIds` 本地在前，`archivedSessionIds` 取并集；归档中某个路径在本机
  不存在时保留登记并在报告里注明。本机登记损坏（不是合法 JSON）时这一项直接失败，不会覆盖。
- `companion/state.json`（`companion`）整体替换，替换前把当前文件拷到 `rollback/<restoreId>/`，
  所以可以用 `rollback` 还原。它默认**导出**、但默认**不恢复**（避免误将伙伴状态恢复到旧快照），
  需要 `--settings companion --allow-engine` 显式指定。

## 命令行

```sh
node bin/dshgo-backup.mjs info
node bin/dshgo-backup.mjs export [--with sessions,settings,workspace,plugins] [--workspace all|current|<路径,...>]
      [--settings default|none|ui,agents,workspace,companion] [--workspace-exclude <glob,...>]
      [--workspace-max-file <MB>] [--workspace-max-files <n>] [--workspace-max-bytes <GB>]
      [--include-node-modules] [--include-sensitive] [--allow-oversize] [--out <目录>]
      [--scan] [--scan-max-files <n>] [--scan-max-file-size <KiB>] [--scan-budget <MiB>]
node bin/dshgo-backup.mjs export-session <sessionId>
node bin/dshgo-backup.mjs list [--rebuild]
node bin/dshgo-backup.mjs sync
node bin/dshgo-backup.mjs delete <归档名>
node bin/dshgo-backup.mjs import <归档> [--force]
node bin/dshgo-backup.mjs verify <归档>
node bin/dshgo-backup.mjs restore <归档> [--session <id,...|all|none>] [--settings default|none|ui,agents,workspace,companion]
      [--workspace all|none|<key|原路径,...>] [--plugins none|auto|<包名,...>]
      [--all] [--workspace-map <from>=<to>[,...]] [--dsh-version <版本>]
      [--workspace-in-place] [--workspace-overwrite] [--workspace-dir <目录>]
      [--allow-engine] [--force] [--settings-only] [--recover-shared]
node bin/dshgo-backup.mjs rollback <restoreId>
node bin/dshgo-backup.mjs status [jobId]
```

退出码：`0` 成功（部分成功也是 0，看任务状态里的 `partial`），`1` 用法错误，`3` 参数/校验失败，`4` 有任务在跑，`5` 空间不足。

## 已知限制

- 附件不备份：恢复后历史图片/文件可能不显示。
- 面板的范围勾选覆盖会话/设置/工作区/插件；更细的参数仅在 CLI 中提供：`--workspace` 只恢复某一项、
  `--workspace-map`/`--workspace-dir` 换落点、`--include-node-modules`、`--settings <key>`。
- 面板的「恢复工作区」按 `--workspace all` 恢复（嵌套工作区会被跳过，并在日志中说明）；
  只恢复其中几个仍然要用命令行写 key。
- 工作区默认排除 `node_modules` 与缓存目录；需要时用 `--include-node-modules` 等参数重新导出。
- 插件恢复不会自动重启引擎（需要手动重启）；`--force` 留下的 `.bak-<时间>` 不会自动清理；
  从面板装插件不会带 `--allow-engine`，`engines.dsh` 不匹配时需要用命令行的 `--allow-engine`。
- 面板的「恢复插件」不提供 `--force`：已存在的插件会被跳过，覆盖安装要用命令行。
- 工作区内容扫描**默认关闭**，只按文件名规则判定。加 `--scan` 才会读取内容，且只读 64 KiB 以下的文本文件
  （整篇读取；更大的文件会跳过并计数，二进制不读）。达到数量（2000 个）或读取总量（64 MiB）上限时，报告会说明
  还有多少文件未扫描；三个上限可通过命令行调整。
- 设置恢复后需要重启引擎（引擎侧）或重启 App（界面）；设置可以单独恢复（面板入口或 `--settings-only`）。
- 伙伴状态（`companion/state.json`）默认导出但不默认恢复：面板入口暂未提供该项，需用
  `--settings companion --allow-engine` 显式恢复；工作区登记（`storages/workspace.json`）
  恢复时按 id 合并，不会丢失本机已有登记。
- 凭据不备份：换机后模型渠道要重填 Key。但如果 `AGENTS.md` 或设置文件里手写了 Key，
  备份会原样打包（导出时会给出告警）。
- 跨 DSH 大版本不迁移：会话格式不是 v4 时会直接拒绝。
- 共享存储默认路径按平台选（见上表）；如果目标目录不可写，会退化为仅保留私有目录并给出告警。
- 「挑会话」最多列 50 条，更多的用命令行 `--session` 指定。
- 归档当前不加密。

## 开发

```sh
node test/synthetic.mjs      # 合成环境端到端（用临时 DSH_HOME，不会读写真实数据）
node test/panel-smoke.mjs    # 插件壳与 CLI 子进程烟测
```

需要 Node ≥ 22.15（用到内置 zstd）和 `tar`；CI 在 Node 24 上运行。

修改 `lib/` 中的代码后需要重启引擎；仅修改 `package.json` 清单会自动重读。
注意 `$DSH_HOME/dsh-go-backup/runtime/<版本>/` 的 CLI 副本仅在**缺失**时复制，
因此修改 `lib/` 或 `bin/` 时必须同时更新 `package.json` 与 `lib/index.js` 的 `VERSION`。

## 隐私

- 备份**包含聊天记录**，并写入共享存储目录；其他应用可能读取。如果不希望写入共享存储，可使用 `--no-mirror`，但归档只保留在私有目录，卸载 App 后会随应用数据一起删除。
- 备份**不包含**凭据、`.credentials.yaml`、skills、缓存。
- 如果 `AGENTS.md` 或设置文件中写有 API Key 等敏感信息，备份会原样包含；导出时会给出告警。分享或上传归档前请先检查。
- 归档当前不加密，请勿上传到不受信任的位置或公开分享。

## 相关文档

- [SECURITY.md](./SECURITY.md)：安全边界、数据与隐私、漏洞报告
- [RELEASING.md](./RELEASING.md)：发布流程与版本号注意事项
- [CHANGELOG.md](./CHANGELOG.md)：变更记录

## 许可

[MIT](./LICENSE)