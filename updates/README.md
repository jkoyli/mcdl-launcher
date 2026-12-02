# updates/ —— 每次更新的工作区备份

这里保存每一次「覆盖式更新」的**改动文件快照 + 记录**，用于：

- 发版前核对这次到底改了哪些文件；
- 出问题时可回滚 / 对比（不依赖 git 是否提交、是否 push）；
- 记录测试结果与最终 zip 的 SHA-256。

**发版前先读：[覆盖式更新规则.md](覆盖式更新规则.md)**（版本号要改哪些地方、更新包该放什么、
怎么构建 / 验证 / 发布，以及发版检查清单）。这份规则会被 `backup.js` 自动复制进每个快照目录。

## 目录约定

```
updates/
  README.md               本说明
  覆盖式更新规则.md        当前遵守的覆盖式更新规则（发版必读，入库）
  backup.js               生成快照的脚本
  <name>/
    CHANGELOG.md          这次更新改了什么、为什么改（人写）
    manifest.json         基线 tag/commit、每个文件的 SHA-256 与大小、测试与产物记录
    files/                改动文件的完整副本（保留相对路径）
    覆盖式更新规则.md       生成快照时自动复制进来的规则副本
```

`<name>` 建议用「日期-主题」（如 `2026-11-03-music-java`）或「版本号」（如 `0.3.3`），
只用字母 / 数字 / `.` `_` `-`。

## 每次更新怎么用

```powershell
# 默认基线 = 当前 HEAD 能追到的最近 tag（也就是上一个已发布版本）
node updates/backup.js 2026-11-03-music-java

# 指定基线 / 备注
node updates/backup.js 0.3.3 --base v0.3.2 --note "音乐播放器 + Java 国内镜像"
```

脚本会：

1. 用 `git diff <base>`（含工作区未提交改动）+ `git ls-files --others` 列出改动文件；
2. 把它们原样复制到 `<name>/files/`；
3. 写 `manifest.json`：基线/HEAD commit、文件 SHA-256、大小、测试与产物占位；
4. 没有 `CHANGELOG.md` 时生成模板（已有则不覆盖）。

快照生成后，手动补三件事：

- 把 `CHANGELOG.md` 写完整（新功能 / 动效 UI / 修复 / 设置 / 验证）；
- 打包出 zip 后，把 `manifest.json` 的 `artifact` 填上：
  `{ "name": "MCDL-Launcher-0.3.3-x64.zip", "size": 154000000, "sha256": "..." }`；
- 如果同时出了「小版本更新包」，再填 `updatePackage`：
  `{ "name": "MCDL-Launcher-0.3.3-update.zip", "size": 109000000, "sha256": "...",
     "folder": "MCDL-Launcher-0.3.3-update", "contents": ["..."] }`。

改完跑一次 `node updates/verify-manifests.js <name>`（见下节），字段 / 哈希 / 计数任何一项
不符合口径它都会指出来。

## 注意

- **zip / 安装包本身不进这个目录**（每个 150 MB 左右），只记录文件名、大小、SHA-256。
- `updates/*/` 默认被 `.gitignore` 排除，属于本机备份；`README.md`、`backup.js`、
  `verify-manifests.js` 与 `覆盖式更新规则.md` 会入库。**换句话说快照只存在于本机**：
  换机器 / 清目录就没了，能长期回查的只有 git 标签。
- 快照里的文件是「当时工作区的样子」，后续再改源码不会影响它——这正是备份的意义。

## manifest 字段（统一 schema v1）

`backup.js` 生成、`verify-manifests.js` 校验，**所有快照必须同一套字段、同一套口径**。
字段顺序固定（`schemaVersion` 起头），缺的值写空串 / `0` / `[]` / `null`，不要省略键。

| 字段 | 类型 | 口径 |
| --- | --- | --- |
| `schemaVersion` | number | 固定 `1`；结构变了才 +1 |
| `name` | string | 等于目录名 |
| `createdAt` | string | ISO 8601（`new Date().toISOString()`） |
| `note` | string | 一句话主题；空就写 `""` |
| `packageVersion` | string | `electron/package.json` 的 `version`，`X.Y.Z` |
| `base.ref` / `base.commit` | string | 上一个发布点：tag 名 / **完整 40 位**小写 hex |
| `headCommit` | string | 快照时的 `HEAD`，完整 40 位小写 hex |
| `workingTreeDirty` | boolean | 快照时工作区是否有未提交改动 |
| `commits` | string[] | `git log --oneline base..HEAD` |
| `releaseTag` / `releaseCommit` | string | 发版后补；未发版写 `""`（`releaseCommit` 非空时须 40 位 hex） |
| `files[]` | `{ path, size, sha256 }` | `path` 相对仓库根、用 `/`、不重复；`size` 单位字节；`sha256` **64 位小写 hex** |
| `deleted` | string[] | 相对基线被删掉的文件；没有就写 `[]` |
| `tests` | object | 见下表 |
| `artifact` | `{ name, size, sha256, note }` | 完整包；没有产物时 `name`/`sha256` 为 `""`、`size` 为 `0` |
| `updatePackage` | `{ name, size, sha256, folder, contents[], note }` | 小版本更新包；没出更新包时 `name`/`sha256`/`folder` 为 `""`、`size` 为 `0`、`contents` 为 `[]` |

`tests` 的四个计数**必须来自同一次真实全量运行**，且自洽（`passed + failed + skipped === total`）：

| 字段 | 口径 |
| --- | --- |
| `command` | 跑的那条命令，默认 `node --test --test-isolation=none tests/*.test.js` |
| `total` / `passed` / `failed` / `skipped` | 要么四个都填整数，要么**都留 `null`**（还没跑） |
| `environment` | 跑在哪：系统 / 架构 / 是否沙箱；填了计数就必须填这项 |
| `note` | 本次新增用例、已知环境性失败等说明 |

> 口径提醒：`game-window.test.js` 需要 spawn PowerShell 子进程。在受限沙箱（禁止带管道
> spawn）里它会失败、计数变成 `385/383/1/1`；这不是回归，写进 `note` 即可，别为了让数字
> 好看去删用例或改记录。
>
> SHA-256 一律小写：`Get-FileHash` / `crypto.createHash().digest('hex')` / `certutil` 输出的
> 大小写各不相同，写进 manifest 前统一转小写，比对时才不会「同一个文件两种写法」。

校验：

```powershell
node updates/verify-manifests.js            # 全部快照
node updates/verify-manifests.js 0.3.4      # 只校验一个
```

它检查字段集合与顺序、sha256 是否小写 64 位、commit 是否完整 40 位、`files/` 里每个文件
是否真的存在且大小 / 哈希一致、`tests` 四个计数是否自洽。不依赖 git、不联网。

