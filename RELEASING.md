# 发布流程

面向维护者。发版前按顺序做，缺一步都容易出「版本号变了但面板还跑旧代码」这类问题。

## 0. 先记住一个坑

`$DSH_HOME/dsh-go-backup/runtime/<版本>/` 里的 CLI 副本**只在缺失时复制**。
所以只要改了 `lib/` 或 `bin/`，就必须同时改：

- `package.json` 的 `version`
- `lib/index.js` 的 `const VERSION`

两处不一致或都没改，面板会继续用旧副本，而且不会报错。

## 1. 准备

```sh
cd dshgo-backup
node test/synthetic.mjs      # 合成环境端到端，不碰真实数据
node test/panel-smoke.mjs    # 面板壳 + CLI 子进程
```

要求 Node ≥ 22.15（内置 zstd）和 `tar`；CI 用 Node 24。

## 2. 改版本号

```sh
npm version patch --no-git-tag-version   # 0.1.9 -> 0.1.10
# 再把 lib/index.js 的 VERSION 改成同一个号
```

## 3. 更新记录

在 `CHANGELOG.md` 顶部加一节：版本、日期、变更点（面向使用者，不写内部会议细节）。

## 4. 提交并打标签

```sh
git add -A
git commit -m "chore: release v0.1.10"
git tag -a v0.1.10 -m "v0.1.10"
git push origin main --tags
```

本机没有全局 `credential.helper`（HTTPS remote），推送用已登录的 `gh` 当代理解：

```sh
git -c credential.helper='!gh auth git-credential' push origin main
git -c credential.helper='!gh auth git-credential' push origin v0.1.10
```

## 5. 检查将要公开的内容

```sh
npm pack --dry-run           # 只应看到 package.json / lib / bin / cordis.patch.yml / README / SECURITY / CHANGELOG / LICENSE
git status --short           # 必须是干净的
```

`files` 是白名单：默认不进包，逐个放行。**不要**用 `.npmignore` 黑名单。

## 6. 发到 npm

```sh
npm publish --registry https://registry.npmjs.org --access public
```

包名是 `@song860/dshgo-backup`，scope 包默认私有，`--access public` 必须带。
本机默认 registry 是 npmmirror（只读镜像），发布必须显式指定官方源，否则会发错地方。

账号开了 2FA，两种方式：

- `npm publish` 时会要 OTP：`--otp <6 位码>`，码 30 秒过期。
- 用开了 **Bypass 2FA** 的 Granular Access Token（写进临时 `.npmrc`，`600` 权限，用完删除）。
  这类 token 只能发布，不能 `unpublish`、不能建/删 token、不能改 trusted publishing——
  npm 2026-07-31 起收紧这些操作，2027 年 1 月还会收回它的直接发布能力。

发布会返回 `202 Accepted`（**已存在的包也一样**，0.1.24 / 0.1.25 实测），registry 要过一会儿才出现新版本。
本机实测约 **15–20 分钟**：0.1.24 发布 20:22 → 20:40 可见；0.1.25 20:26 → 20:43 可见。
等待期间 `npm view` / `whoami` 可能仍显示旧版本，**不要重复发布**；要确认就直接查接口：

```sh
curl -s https://registry.npmjs.org/@song860%2Fdshgo-backup \
  | python3 -c "import json,sys;print(json.load(sys.stdin)['dist-tags'])"
```

发布后核对 npm 包与 Release 资产是否同源：

```sh
npm view @song860/dshgo-backup@<版本> dist.tarball --registry=https://registry.npmjs.org
# 下载后 sha256sum，应与 gh release 里的 .tgz 一致（0.1.25 实测一致）
```

0.1.24 起还要注意：`--dsh-home` 与 `--plugins` 同时用时的子进程 `DSH_HOME` 已修（0.1.25），
回归在 `test/synthetic.mjs` 的 stub 里断言。

## 6b. 发 GitHub Release

```sh
npm pack --pack-destination /tmp/rel
gh release create v<版本> --title "v<版本>" --notes-file /tmp/rel/notes.md /tmp/rel/*.tgz
```

Release 附件必须是 `npm pack` 打出的 `.tgz`：App 的「从本地导入」只认这个格式，不收 zip。

## 7. 发到本机（可选，但推荐自测）

```sh
dsh plugin --profile web add /path/to/dshgo-backup
# App「引擎」页重启引擎，确认面板显示新版本号
```

## 8. 发布后自检

- 面板顶部「版本」显示新号；点一次「立即备份」成功。
- 共享存储里 `plugin/package.json` 的 `version` 与刚发布的版本一致。
- `恢复说明.txt` 的生成时间被刷新。

## 回滚

如果新版本有问题：

```sh
git revert <commit>
npm version patch --no-git-tag-version
# 同步 lib/index.js 的 VERSION，重新走第 1 步起
```

已经装到机器上的：`dsh plugin --profile web remove @song860/dshgo-backup` 再装回上一个 tag 的目录。