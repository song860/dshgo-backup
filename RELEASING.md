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

## 5. 检查将要公开的内容

```sh
npm pack --dry-run           # 只应看到 package.json / lib / bin / cordis.patch.yml / README / SECURITY / CHANGELOG / LICENSE
git status --short           # 必须是干净的
```

`files` 是白名单：默认不进包，逐个放行。**不要**用 `.npmignore` 黑名单。

## 6. 发到 npm（可选）

```sh
npm publish --access public
```

包名是 `@song860/dshgo-backup`，scope 包默认私有，`--access public` 必须带。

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