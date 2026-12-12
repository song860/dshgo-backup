# 发布流程

面向维护者。发版按顺序做，缺一步容易出现「版本号变了但面板还跑旧代码」这类问题。

## 0. 版本号只写一处

`$DSH_HOME/dsh-go-backup/runtime/<版本>/` 里的 CLI 副本按版本缓存。0.2.7 起，私有副本复制完成才写入 `.ready`；中断后下次启动任务会重试复制。标记不是文件校验和。
所以只要改了 `lib/` 或 `bin/`，就必须改 `package.json` 的 `version`。
`lib/index.js` 与命令行都从 `package.json` 读版本号，不再单独维护；改了版本号，
下一次运行就会用新的运行时副本。

## 1. 测试

```sh
npm test                     # 单元 + 合成环境端到端 + 面板烟测
```

要求 Node ≥ 22.15（内置 zstd）和 `tar`；CI 在 Node 22.15.0 与 24 上跑同一套测试。

## 2. 改版本号

```sh
npm version patch --no-git-tag-version   # 0.1.9 -> 0.1.10
```

## 3. 更新记录

在 `CHANGELOG.md` 顶部加一节：版本、日期、面向使用者的变更与影响。
不写内部编号、本机测试数据、账号或凭据细节。

## 4. 提交并打标签

```sh
git add -A
git commit -m "chore: release v0.1.10"
git tag -a v0.1.10 -m "v0.1.10"
git push origin main --tags
```

推送需要自己的 GitHub 凭据；这里不记录用哪种方式。

## 5. 检查将要公开的内容

```sh
npm pack --dry-run           # 只应有 package.json / lib / bin / cordis.patch.yml / README / SECURITY / CHANGELOG / LICENSE
git status --short           # 必须是干净的
```

`files` 是白名单：默认不进包，逐个放行。不要用 `.npmignore` 黑名单。

## 6. 发到 npm

```sh
npm publish --registry https://registry.npmjs.org --access public
```

包名是 `@song860/dshgo-backup`；scope 包默认私有，`--access public` 必须带。
国内镜像可能滞后，发布必须显式指定官方源。

发布返回 `202 Accepted`，registry 出现新版本有延迟（可能十几分钟）。
等待期间 `npm view` / `whoami` 可能仍显示旧版本，**不要重复发布**；确认直接查接口：

```sh
curl -s https://registry.npmjs.org/@song860%2Fdshgo-backup \
  | python3 -c "import json,sys;print(json.load(sys.stdin)['dist-tags'])"
```

发布后核对 npm 包与 Release 资产同源：

```sh
npm view @song860/dshgo-backup@<版本> dist.tarball --registry=https://registry.npmjs.org
# 下载后 sha256sum，应与 gh release 里的 .tgz 一致
```

## 7. 发 GitHub Release

```sh
npm pack --pack-destination /tmp/rel
gh release create v<版本> --title "v<版本>" --notes-file /tmp/rel/notes.md /tmp/rel/*.tgz
```

Release 附件必须是 `npm pack` 打出的 `.tgz`：App 的「从本地导入」只认这个格式，不收 zip。

## 8. 安装自测（可选）

```sh
dsh plugin --profile web add <仓库目录>
```

App「引擎」页重启引擎，确认面板显示新版本号。

手动跑 `export` 自测时，**必须**把共享存储指到临时目录，否则会对着真实的
`/sdcard/Download/DSH-Go/backups` 跑保留策略：

```sh
DSHGO_PERSISTENT_DIR=/tmp/rel-check node bin/dshgo-backup.mjs export --dsh-home /tmp/rel-home --no-mirror ...
```

## 9. 发布后自检

- 面板顶部「版本」显示新号；点一次「立即备份」成功。
- 共享存储里 `plugin/package.json` 的 `version` 与刚发布的版本一致。
- `恢复说明.txt` 的生成时间被刷新。

## 发布说明怎么写

- 面向使用者：改了什么、影响什么、要不要动手。
- 不写本机测试耗时、具体发布时间、账号/凭据、设备或路径细节。
- 已知限制直接写；不把推测写成结论。

## 回滚

如果新版本有问题：

```sh
git revert <commit>
npm version patch --no-git-tag-version
# 重新走第 1 步起
```

已经装到机器上的：

```sh
dsh plugin --profile web remove @song860/dshgo-backup
```

再装回上一个 tag 的目录。