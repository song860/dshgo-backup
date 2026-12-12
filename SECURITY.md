# 安全策略

## 支持范围

只维护最新的 `0.1.x` 版本。旧版本的问题会在最新版修复，不单独发补丁。

## 这个插件能碰到什么

先把边界说清楚，方便判断一个问题算不算安全问题：

- **备份只读写本地文件**。没有遥测或账号体系；显式安装插件或依赖会交给对应包管理器联网。
- **不碰凭据**：`.credentials.yaml` 永不读取、永不打包。
- **不碰引擎私有接口**：不调用 `sessionPersistence`、`dshGoDeletion` 等内部模块，只按已知磁盘格式读写。
- **不重启、不杀进程**：备份/恢复都是 CLI 子进程写文件。
- **恢复是增量的**：一律分配新会话 id，不覆盖、不删除已有会话，也不复用已删除会话的 id（墓碑）。
- **工作区恢复不覆盖内容目录**：只有原路径**不存在**才直接恢复；已存在且非空时落到同级
  `-restored-<时间>`，原目录一字不改；`--workspace-overwrite` 是显式选项，会先把原目录改名为
  `.bak-<时间>` 再写；权限只恢复 manifest 里的执行位（`0700`/`0600`），`setuid`/`setgid` 一律剥离。
- **profile 登记只经官方命令间接改**：插件自己从不直接写 `profiles/*/package.json`、lockfile、
  `node_modules`、`skills/`。唯一的例外是显式 `restore --plugins`：它先备份这些文件，再调用官方的
  `dsh plugin add`（改登记的是 `dsh` 自己），失败时按字节还原并清掉 pnpm 留下的链接（见下）。
- **读 profile 配置但不默认写**：默认导出会读 `profiles/<profile>/cordis.patch.yml`（渠道与预设）；
  只有显式 `--settings profile-patch --allow-engine` 才会写回。
- **标题只读投影缓存**：会话标题从 `storages/session_projcache` 只读取用，不修改、不进备份，读不到就退回 id 尾号。
- **工作区由用户显式选择**：只有 `export --with workspace` 才读工作区目录；默认不读。读取时不跟随符号链接、
  不进入 `$DSH_HOME` 与共享备份目录，文件按名/内容规则过滤（见下），源码目录不会被修改。
- **插件源码由用户显式选择**：只有 `export --with plugins` 才读 profile 登记的插件目录（`link:` 目标或
  `node_modules` 的 realpath）。只跟随包内符号链接，指向包外的链接跳过并在报告里标记；不改插件源码。

## 数据与隐私

- 依赖清单包含工具名称和固定版本，不保存包管理器原始输出、凭据或来源 URL。恢复默认只报告；依赖预览仅在独立临时目录校验归档，不写恢复目标或运行安装命令。
- 依赖安装需显式 `--install-deps` 或面板单独确认。包名与版本采用对应管理器的白名单规则，命令按 argv 数组且 `shell:false` 执行；路径、URL、可编辑或无法解析来源拒绝。探测失败时不推断缺失，已装包与基础包不替换，不自动更新 apt 索引。安装可能执行包脚本，成功安装的依赖不参与回滚。

- 备份**包含聊天记录**；勾选「附件」时还包含所选会话引用的图片和文件（可能是隐私图片/文档），
  默认写到共享存储（手机上是 `/sdcard/Download/DSH-Go`），**不加密**。
  同一设备上的其它应用可能读到。介意就用 `--no-mirror`，备份只留在 App 私有目录。
- 备份里的设置可能包含本机绝对路径（例如 `cordis.patch.yml` 里的模块路径）、`apiKeyEnv` 之类的
  **引用名**；不含 Key 本身。
- 恢复设置前会做只读审计（JSON 能解析、引用的绝对路径是否存在、疑似密钥提示），高风险设置必须显式加
  `--allow-engine`；YAML 不做语法解析，只做文本级提示。
- 插件备份只含 profile 登记的非官方原生插件源码；npm 安装的只记 `name@version`，不带文件。
- `restore --plugins` 会**安装代码**：只有显式指定才执行，装之前拒绝缺补丁/缺入口的包，
  同名默认跳过，失败回滚 profile 文件。`--allow-engine` 是显式风险接受，会写一条精确版本的豁免记录。
  npm 插件按 `name@version` 交给 `dsh plugin add` 联网安装，**不校验 integrity**（本版本不解析 lockfile）。
- 面板的「备份范围」视图会先估算大小：只遍历工作区**元数据**（文件名、大小），不读文件内容
  （`scanSecrets: false`），也不建目录；估算结果不写盘。上次的勾选存在
  `$DSH_HOME/dsh-go-backup/panel.json`，只存范围选择（kind 名与含已归档开关），不进归档、不共享。
- 工作区备份是**选择性**的：文件名命中 `.env`、`*.pem`、`*.key`、`id_rsa*`、`*.p12`、`*credential*`、`*token*`
  的文件默认不打包（`.env.example/.sample/.template` 例外），要显式 `--include-sensitive` 才包含；
  内容命中（`sk-`、`Bearer`、`token=`、高熵串）只告警、不排除，而且内容扫描**默认关闭**：不加 `--scan`
  时只按文件名判定，不读任何文件内容。`--scan` 只读 64 KiB 以下的文本文件（整篇读，不抽样；超过的跳过
  并计数；每工作区最多 2000 个文件、读取总量 64 MiB），没覆盖到的文件会在导出报告里计数，不静默省略。
  工作区里的 `.git/` 默认打包，如果历史里曾有密钥，它是随源码一起进去的。

## 已知的加固点

如果你在评估安全性，可以直接看这几处实现：

| 关注点 | 位置 | 做法 |
|---|---|---|
| 归档路径穿越 | `lib/core/paths.mjs` `isSafeArchivePath` | 拒绝绝对路径、`..`、反斜杠、NUL、换行 |
| 共享存储权限 | `bin/dshgo-backup.mjs` | 启动时 `umask 077`，归档/sidecar 尝试 `chmod 0600`（共享存储可能忽略） |
| 归档类型 | `lib/core/archive.mjs` | 只接受普通文件/目录，拒绝符号链接、硬链接、设备、FIFO |
| 包内白名单 | `lib/core/manifest.mjs` `PREFIXES_BY_VERSION` | 按归档版本取表：v1 只允许 `manifest.json`、`sessions/`、`settings/`、`plugins/`，v2 另加 `workspace/`，v3 另加 `attachments/` 与精确根文件 `environment.json`（只做整名匹配，同名目录/子路径拒绝）；读取用包自己的版本，v1 包夹带 `workspace/` 会被拒。导出、manifest 校验、条目校验三处都从同一组版本表派生 |
| 归档成员集合 | `lib/core/archive.mjs` `verifyArchiveShape` | 解包前要求 tar 成员与 `manifest.files` 精确一致：未登记的文件、缺失的文件、白名单外的条目都拒绝 |
| 附件目标（不可信归档） | `lib/core/attachments.mjs` `restoreAttachments` | 只写 `$DSH_HOME/attachments/v1`；根目录和各级父目录拒绝符号链接；每个条目先校验 id/名称/大小/sha256，归档文件与目标目录都用 `isInside` 约束；本机已有不同内容的文件保留并报告，不覆盖 |
| 恢复来源 | `bin/dshgo-backup.mjs` `resolveRestoreArchive` | 只读私有目录；共享存储/下载目录里的归档必须先 `import`（`--recover-shared` 自动导入），共享盘的 sidecar 只作提示、不作可信锚点 |
| 完整性 | 校验和 | 每个文件逐项比对 sha256；sidecar 存在时还校验整包 sha256（手工删掉 sidecar 会跳过整包校验） |
| 恢复目标 | `lib/core/paths.mjs` `isInside` | 设置只写 `$DSH_HOME` 内，且拒绝符号链接路径 |
| 面板预览 | `lib/core/workspace.mjs` `planWorkspaceTarget({dryRun: true})` | 面板只算落点、不 `mkdir`、不写盘；真正的目录操作只在 CLI 子进程里 |
| 工作区恢复目标 | `lib/core/workspace.mjs` `planWorkspaceTarget` / `placeWorkspace` | 原路径不存在才原地恢复；非空目录默认落同级 `-restored-<时间>`；覆盖需 `--workspace-overwrite`，先改名 `.bak` 再写、失败整体还原；先在同级隐藏目录按 sha256 校验再 `rename()`；只恢复 `x` 标记，剥离 setuid/setgid |
| 工作区回滚 | `lib/core/workspace.mjs` `rollbackWorkspaces` | 恢复出的目录改名成 `.rollback-<时间>` 而不是删除，不销毁用户数据 |
| 工作区恢复路径（不可信归档） | `lib/core/workspace.mjs` `restorableWorkspaceTarget` | manifest 的 `originalPath` 与 `--workspace-map` / `--workspace-dir` 落点都按导出边界拒绝系统根、`$DSH_HOME` 子目录与共享备份目录；拒绝后不写盘，其余工作区继续 |
| 工作区边界 | `lib/core/workspace.mjs` | 拒绝 `/`、`/proc`、`/sys`、`/dev`、`/data`、`/sdcard`、`$DSH_HOME` 与共享备份目录；符号链接不跟随；不越过 `$DSH_HOME`/共享目录（即使工作区把它们包在里面） |
| 工作区敏感文件 | `lib/core/workspace.mjs` `matchesSensitiveName` | 文件名命中默认排除，`--include-sensitive` 才包含；内容命中只告警 |
| 插件包边界 | `lib/core/plugins.mjs` | 只备 profile 登记且带 `dshGo` 的非官方插件；包外符号链接不跟随；`safeName` 是单段路径名；`dsh.bundle.patch` / `main` 缺失的包标 `restorable: false` |
| 插件安装目标（不可信归档） | `lib/core/plugin-restore.mjs` `pluginTargetPath` | 落点只由 manifest 的 `safeName` 决定（必须是不含 `/` 的安全路径段）；`sourcePath`/`source`/`originalPath` 只用于展示，不参与拼路径 |
| 参数注入 | `bin/dshgo-backup.mjs` `parseArgs` | 子进程用 argv 数组（不经 shell）；`--x` 的取值不允许以 `--` 开头，被篡改的 sidecar 把包名写成 `--force` 只会得到「需要一个值」的错误，注入不了旗标 |
| 插件安装前预检 | `lib/core/plugin-restore.mjs` `checkStagedPlugin` | 在**解出来的副本**里重新检查 `package.json`、`dsh.bundle.patch` 与 `main` 入口：`dsh plugin add` 对缺补丁的包会装成普通依赖并退出 0，装之前就要拒绝 |
| 插件同名冲突 | `lib/core/plugin-restore.mjs` `planPluginTarget` | 目标目录已存在或 profile 已登记该包时默认跳过；`--force` 先把旧目录改名为 `<名>.bak-<时间>` 再装，不原地覆盖；`--allow-oversize` 不能代替 `--force` |
| 插件安装回滚 | `lib/core/plugin-restore.mjs` `saveProfileState` / `rollbackPluginInstall` | 安装前把 `package.json`、`pnpm-lock.yaml` 复制到 `rollback/<restoreId>/`；失败时删半装目录、`.bak` 改回原位、按字节还原这两个文件、删 `node_modules/<包名>` 链接 |
| 插件版本豁免 | `bin/dshgo-backup.mjs` `restorePluginSelection` | `engines.dsh` 不匹配默认拒绝；只有显式 `--allow-engine` 才调用 `dsh plugin allow-version <包>@<版本> --dsh-version <当前> --accept-risk`，豁免只对这一个精确版本生效 |
| 插件安装是显式动作 | `bin/dshgo-backup.mjs` + 面板 | `--plugins` 默认 `none`，`--all` 也不含插件；面板「全部恢复」不装插件，装回必须逐项点两次 |
| 导出规模 | `bin/dshgo-backup.mjs` + `lib/core/workspace.mjs` | 单文件 1 GB、整包 20 万文件 / 20 GB，开跑前按整包合计预检；`--allow-oversize` 才放行 |
| 执行归档内容 | — | 从不 `source` / `require` / `eval` 归档里的内容 |

## 报告漏洞

请不要开公开 issue。优先用 GitHub 的 **Private vulnerability reporting / Security advisory**；
如果不可用，发邮件到 `song860@users.noreply.github.com`，标题带 `[dshgo-backup security]`。

请包含：版本、复现步骤、影响（读/写/执行？）、以及是否涉及真实数据。**不要附真实备份文件或聊天记录**，
用合成数据复现即可（`test/synthetic.mjs` 就是现成的脚手架）。

我会在确认后 7 天内回复初步结论；修复发布后在 advisory 里说明。