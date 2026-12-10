# 变更记录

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
- 未做：工作区**恢复**在 0.1.20；面板的范围勾选在阶段 I（当前面板的「立即备份」仍只备会话+设置）。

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
  `RELEASING.md` 补上 2FA 发布流程与 Release 附件要求。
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