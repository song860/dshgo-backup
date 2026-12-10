# @song860/dshgo-backup · 备份与恢复

[![ci](https://github.com/song860/dshgo-backup/actions/workflows/ci.yml/badge.svg)](https://github.com/song860/dshgo-backup/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@song860/dshgo-backup)](https://www.npmjs.com/package/@song860/dshgo-backup)

dsh-go 手机 App 的原生插件：备份和恢复**会话**与**主机侧设置**，并把**工作区文件**打进同一个归档
（工作区导出从 0.1.19 起；恢复在 0.1.20，面板的范围勾选在阶段 I）。

特点：

- 备份默认落在手机共享存储，**卸载重装 App 不丢**；插件本体也会一起发布，重装后能装回来。
- 恢复只从私有目录读归档：共享存储、下载目录里的文件要先 `import`（`--recover-shared` 自动导入）。
  这样做是因为归档旁边的 sidecar 可以和归档一起被替换，只有私有副本才可信。
- 恢复一律生成**新会话 id**，不覆盖、不删除任何已有对话。
- 核心逻辑是一个独立 CLI，不依赖引擎私有接口，不重启任何进程；**不装插件也能用**。

## 安装

已发布到 npm（[`@song860/dshgo-backup`](https://www.npmjs.com/package/@song860/dshgo-backup)），也可以在 [Releases](https://github.com/song860/dshgo-backup/releases) 直接下 `.tgz`，两种都不需要自己编译。

方式一：从 npm 装（最省事）

```sh
dsh plugin --profile web add @song860/dshgo-backup
```

国内网络如果卡在 npmmirror 同步，临时指定官方源：

```sh
dsh plugin --profile web add @song860/dshgo-backup --registry https://registry.npmjs.org
```

方式二：App 里点选安装 `.tgz`（无需命令行，仅 Android）

1. 在 Releases 页下载 `song860-dshgo-backup-<版本>.tgz` 到手机。
2. App `设置 › 插件 › 已安装` → 顶部「从本地导入」→ 选这个 `.tgz` → 安装。
3. 装完在「引擎」页重启一次引擎，面板才会出现。

方式三：命令行装这个 `.tgz`

```sh
dsh plugin --profile web add ~/Download/song860-dshgo-backup-<版本>.tgz
```

方式四：直接从 GitHub 装（需要能连 GitHub）

```sh
dsh plugin --profile web add github:song860/dshgo-backup
```

方式五：clone 后用目录装

```sh
git clone https://github.com/song860/dshgo-backup.git
cd dshgo-backup
dsh plugin --profile web add "$PWD"
```

这几种方式效果相同，装完都要重启一次引擎。已经装过同名插件时，App 的「从本地导入」会拒绝导入，需要先卸载再导入。

卸载：

```sh
dsh plugin --profile web remove @song860/dshgo-backup
```

发布到 npm 不等于进了 DSH Go 插件市场：市场安装前会核对 registry 摘要，是否收录由官方决定，我这边没有提交通道。

## 用在哪

- App「全部功能」→「备份与恢复」面板：看备份列表、立即备份、恢复所选备份、删除所选备份。
  顶部显示备份位置、份数、插件包位置和**当前版本号**。
- 面板里的「恢复说明」：直接看恢复说明全文，可复制（协议没有「打开文件」能力）。
- 面板里的「挑会话」：备份里有多个会话时出现，按时间列出标题与大小，只恢复其中一条。
- 对话右侧栏「信息」→「导出此对话」：单会话备份。

## 备份范围

面板的「立即备份」= **全部会话 + 默认设置**（`AGENTS.md`、`profiles/<profile>/cordis.patch.yml`、`dsh-go/ui.json` 存在时），
不含附件、插件源码、凭据。面板上会直接显示这次会带几项设置、多大。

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
node bin/dshgo-backup.mjs export --with workspace --workspace /root/workspace,/root/notes
```

- **工作区发现**：`storages/workspace.json` 登记过的、所有会话 `header.cwd` 指向的、以及 `--workspace`
  显式给的路径，按 realpath 去重。`--workspace all`（默认）用前三类；`current` 用当前命令的目录；
  也可以给逗号分隔的绝对路径（是追加，不是替换）。登记表为空/损坏时只靠会话 cwd。
- **拒绝的路径**：`/`、`/proc`、`/sys`、`/dev`、`/data`、`/sdcard`、`$DSH_HOME` 及其任意子目录、共享备份目录本身；
  不存在、不可读、符号链接的目录跳过并写进报告，不会让整次备份失败。
- **默认排除**：`node_modules`、`.cache`/`cache`/`tmp`/`.tmp`/`__pycache__`/`.venv`、`*.log`；`.git/` **默认包含**。
  隐藏文件包含，符号链接永不跟随，硬链接展开成普通文件，空目录保留。
  `--include-node-modules`、`--workspace-exclude 'dist,*.tmp'` 可调整。
- **敏感文件**：文件名命中 `.env`、`.env.*`、`*.pem`、`*.key`、`id_rsa*`、`*.p12`、`*credential*`、`*token*`
  的默认不打包（`.env.example` / `.env.sample` / `.env.template` 例外），`--include-sensitive` 才包含；
  内容出现 `sk-`、`Bearer`、`token=`、高熵串时只告警、不排除（扫描上限 ≤256 KiB、最多 2000 个文本文件）。
- **规模**：单文件默认 1 GB，整包默认 20 万文件 / 20 GB，按整包合计在开跑前检查，超了直接拒绝，
  `--allow-oversize` 才放行（`--force` 只管覆盖冲突）。`--workspace-max-file <MB>`、
  `--workspace-max-files <n>`、`--workspace-max-bytes <GB>` 可调。空间按「staging + 私有归档 + 共享副本」
  ≈ 3× 预检，不足时退出码 5。
- **归档里长什么样**：`workspace/w1/…`、`workspace/w2/…`（序号，tar 里没有绝对路径），manifest 里记
  `originalPath`、`title`、文件数/字节数和跳过示例；导出结果的 `workspaces` 字段给出每个工作区的
  跳过计数（`node_modules`、`sensitive`、`too-large` 等）。
- **恢复**：0.1.20 实现；现在导出的归档已经能被 `verify` 校验，工作区载荷会随归档一起留在共享存储。

## 备份在哪

一次导出会写四处（两处在私有目录、两处在共享存储）：

| 位置 | 用途 | 卸载重装 App 后 |
|---|---|---|
| `$DSH_HOME/dsh-go-backup/archives/` | 私有工作区，快、原子写 | **会消失** |
| `$DSH_HOME/dsh-go-backup/plugin/` | 插件包私有副本，`plugin.json` 记每文件 sha256 | **会消失** |
| `<共享存储>/backups/` | 归档本体 | **保留** |
| `<共享存储>/plugin/` | 插件包镜像（旁边 `plugin.json` 只存摘要） | **保留** |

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
  plugin.json 插件包摘要（sha256、版本、文件数）
```

每次导出（整机 / 单会话 / `sync`）成功后都会重写 `cli/`、`plugin/` 和 `恢复说明.txt`，
`plugin/` 只含运行需要的文件，**不含 `test/`**。加 `--no-mirror` 时这三样都不更新。

插件包不是直接复制到共享存储的：先在私有目录打包、算 sha256，校验通过后才镜像过去并再算一次；
共享存储上的副本和 `plugin.json` 只是镜像，下次发布仍从 profile 登记的源码重建，
所以共享盘上的文件被改坏也不会污染报告或私有副本。`export --json` 的
`pluginBundle` 会给出 `{path, sha256, version, files}`。

**保留份数**：整机备份最近 2 份、单会话导出最近 5 份；每个归档只存一份（在共享存储）。
`--keep-full 3` / `--keep-session 10` 可调。

## 重装 App 之后怎么恢复

插件本体只装在 `$DSH_HOME/dsh-go/plugins/` 下，卸载重装就没了；共享存储里留着同样的副本：

```sh
# 1) 装回插件（只想恢复会话可跳到第 2 段）
mkdir -p "$DSH_HOME/dsh-go/plugins"
cp -r "/sdcard/Download/DSH-Go/plugin" "$DSH_HOME/dsh-go/plugins/dshgo-backup"
dsh plugin --profile web add "$DSH_HOME/dsh-go/plugins/dshgo-backup"

# 2) 重启引擎：App →「引擎」页 → 重启
```

`$DSH_HOME` 默认是 `/root/.dsh`。目录名不要求等于包名。装回后**不用导入备份**：
面板直接读共享存储目录，原有备份会立刻出现在列表里。

**只恢复会话**（不装插件也能做，CLI 在共享存储的 `cli/` 里）：

```sh
node "/sdcard/Download/DSH-Go/cli/bin/dshgo-backup.mjs" list
node "/sdcard/Download/DSH-Go/cli/bin/dshgo-backup.mjs" import <归档名>
node "/sdcard/Download/DSH-Go/cli/bin/dshgo-backup.mjs" restore <归档名> --settings default
```

恢复只读**私有目录**：共享存储里的归档要先 `import`（复制进私有目录并打印 sha256），
`--recover-shared` 会让 `restore` 自动先导入。面板点恢复时已经默认带这个旗标。

## 恢复行为

**只恢复一个会话**，两种做法：

- 面板：选中一个多会话备份 → 点「挑会话」→ 选一条 → 确认。只写回这一条。
- 命令行：`restore <归档> --session <originalId>`（多个用逗号，`all` 表示全部）。
  没选中的会话会记进 `unselected`，不算失败；子代理的父会话没被选中时，该子会话默认跳过
  （`--allow-orphan` 可保留原引用）。

- 恢复只从私有目录读归档：共享存储、下载目录里的文件要先 `import`（`--recover-shared` 自动导入）。
  这样做是因为归档旁边的 sidecar 可以和归档一起被替换，只有私有副本才可信。
- 恢复一律生成**新会话 id**，不覆盖、不删除任何已有对话。
- 被引擎删除过的会话 id 有永久墓碑，所以不能原地恢复——这是设计，不是缺陷。
- 恢复后副本保留原 `createdAt`，会排在原会话附近，不在列表顶部。
- **App 会话列表可能不会立刻刷新**：数据已经写盘，重启引擎一定能看到；
  部分版本重进列表即可。报告里不会假装「已经出现」。
- 工作区路径不存在的会话会跳过（并写进报告），避免恢复出打不开的会话；
  换到新机器时，先建好与原机同名的工作区目录，再跑一次恢复。

## 包含 / 不包含

默认导出：全部会话（不含 `_no-cwd`）、`AGENTS.md`、`profiles/<profile>/cordis.patch.yml`、`dsh-go/ui.json`（存在时）。
工作区文件不在默认范围内，要加 `--with workspace`（见「备份工作区文件」）。

**永不包含**：`.credentials.yaml`、`sessions/.dsh-go-lifecycle/`、`session.lock`、`package.json`、
`node_modules`、`skills/`、缓存与搜索索引。附件暂不支持备份。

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

## 命令行

```sh
node bin/dshgo-backup.mjs info
node bin/dshgo-backup.mjs export [--with sessions,settings,workspace] [--workspace all|current|<路径,...>]
      [--settings default|none|ui,agents] [--workspace-exclude <glob,...>]
      [--workspace-max-file <MB>] [--workspace-max-files <n>] [--workspace-max-bytes <GB>]
      [--include-node-modules] [--include-sensitive] [--allow-oversize] [--out <目录>]
node bin/dshgo-backup.mjs export-session <sessionId>
node bin/dshgo-backup.mjs list [--rebuild]
node bin/dshgo-backup.mjs sync
node bin/dshgo-backup.mjs delete <归档名>
node bin/dshgo-backup.mjs import <归档> [--force]
node bin/dshgo-backup.mjs verify <归档>
node bin/dshgo-backup.mjs restore <归档> [--settings default|none|ui,agents] [--allow-engine] [--force] [--settings-only] [--recover-shared]
node bin/dshgo-backup.mjs rollback <restoreId>
node bin/dshgo-backup.mjs status [jobId]
```

退出码：`0` 成功（部分成功也是 0，看任务状态里的 `partial`），`1` 用法错误，`3` 参数/校验失败，`4` 有任务在跑，`5` 空间不足。

## 已知限制

- 附件不备份：恢复后历史图片/文件可能不显示。
- 工作区只在 CLI 里导出（`--with workspace`），面板范围勾选在阶段 I；**工作区恢复在 0.1.20**。
- 工作区默认排除 `node_modules` 与缓存目录；需要时用 `--include-node-modules` 等参数重新导出。
- 工作区内容扫描只覆盖 ≤256 KiB 的常见文本文件（最多 2000 个），大文件或二进制里的密钥不会告警。
- 设置恢复后需要重启引擎（引擎侧）或重启 App（界面）；设置可以单独恢复（面板两行入口或 `--settings-only`）。
- 凭据不备份：换机后模型渠道要重填 Key。但如果 `AGENTS.md` 或设置文件里手写了 Key，
  备份会原样打包（导出时会给出告警，不会静默）。
- 跨 DSH 大版本不迁移：会话格式不是 v4 直接拒绝。
- 共享存储默认路径按平台选（见上表）；如果目标目录不可写，会退化为「只留私有目录 + 告警」，不会静默。
- 「挑会话」最多列 50 条，更多的用命令行 `--session` 指定。
- 归档不加密（阶段 2 才考虑）。

## 开发

```sh
node test/synthetic.mjs      # 合成环境端到端（用临时 DSH_HOME，不碰真实数据）
node test/panel-smoke.mjs    # 插件壳 + CLI 子进程烟测
```

需要 Node 24（用到内置 zstd）和 `tar`。

改了 `lib/` 里的代码要重启引擎；只改 `package.json` 清单会自动重读。
注意 `$DSH_HOME/dsh-go-backup/runtime/<版本>/` 的 CLI 副本只在**缺失**时复制，
所以改 `lib/` 或 `bin/` 必须同时 bump `package.json` 与 `lib/index.js` 的 `VERSION`。

## 隐私

- 备份**含聊天记录**，写在手机共享存储里，其它应用可能读到；介意就用 `--no-mirror`。
- 备份**不含**凭据、`.credentials.yaml`、skills、缓存。
- 归档不加密（阶段 2 才考虑）。

## 相关文档

- [SECURITY.md](./SECURITY.md)：安全边界、数据与隐私、漏洞报告
- [RELEASING.md](./RELEASING.md)：发布流程与版本号注意事项
- [CHANGELOG.md](./CHANGELOG.md)：变更记录

## 许可

[MIT](./LICENSE)