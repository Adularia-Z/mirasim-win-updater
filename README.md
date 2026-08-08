# mirasim-win-updater

给 Windows 版 [Mirasim](https://mirasim.ai) 用的第三方更新工具。

Mirasim 官方只发布 macOS arm64 的 `.dmg` 和一个跨平台的 payload `.tgz`，没有 Windows 安装包。
Windows 版内置的更新器只认发布清单里的 `url` 字段，于是会下载一个在 Windows 上根本用不了的
`.dmg`。这个工具改为按情况选一条真正可行的路线来更新。

**与 Mirofish / Mirasim 官方无关，自用工具。**

## 下载

[**mirasim-update.exe**](https://github.com/Adularia-Z/mirasim-win-updater/releases/latest) —— 单文件，双击即用，无需安装 Node 或 7-Zip。

未签名（原因见「自己构建」一节），SmartScreen 首次运行可能提示；介意的话可以自己构建，
两条命令的事。

## 它做什么

```
> mirasim-update.exe

  Mirasim Windows 更新器
  ──────────────────────────────────────────────

▸ 查询最新版本
  最新发布 v0.0.147

▸ 选择安装目录

  找到这些安装：
    1) v0.0.147  ABI 23  H:\AI\Mirasim-0.0.147
    2) v0.0.146  ABI 22  H:\AI\Mirasim   (正在运行)
    B) 浏览…选择目录
    Q) 退出
```

1. 拉发布清单，显示最新版本和几条更新说明
2. 自动探测已安装的目录（正在运行的会标注），也能打开系统的文件夹选择对话框；上次选的会记住
3. 给出这次的更新计划：走哪条路线、下多少、改动多少文件，确认后才动手
4. 增量应用 —— 按 sha256 比对，只覆盖内容真正变化的文件；被改动和删除的文件先备份

### 两条路线

Mirasim 是「Electron shell + 可热更新 payload」的结构，两者用一个数字 ABI 对齐：
shell 里编译进了 `{abi: N}`，payload 的 `payload.json` 声明 `minShellAbi` / `maxShellAbi`。

| 路线 | 触发条件 | 行为 |
|---|---|---|
| **payload** | 安装里的 shell ABI 落在 payload 要求的区间内（多数小版本） | 只下 ~17MB payload，验 sha256 + ed25519 签名后装到 `~\.mirasim\app\<版本>\` 并标记 pending，**安装目录一个字节都不改** |
| **shell** | ABI 区间变了（例如 0.0.146→0.0.147 的 22→23） | 下 `.dmg`，取出里面的新 shell，与现有安装的 Windows Electron 运行时和原生模块重新组合，**只写有变化的文件** |

shell 路线之所以可行：`.dmg` 里那份 Electron 主进程（`app.asar` 内的 `dist/main.cjs`）以及
`server.cjs` / `web` / `pi-gui` 全是**平台中立的 JS**，平台相关的只有 Electron 二进制本身和
`native/node-pty` 的 `.node` —— 这两样继续用现有 Windows 安装里的。

0.0.146 → 0.0.147 的实测：

```
新增 175 · 更新 5 · 删除 79 · 未变 172
需写入 52.8 MB（全量重装约 350 MB）
```

### 命令行

| 参数 | 作用 |
|---|---|
| `--dir <安装目录>` | 跳过选择，直接指定 |
| `--check` | 只报告会做什么，不下载不改动 |
| `--yes` | 不询问，直接执行 |
| `--out <目录>` | 不原地更新，另建一份 |
| `--rollback` | 退回上一个版本 |
| `--7z <path>` | 指定 7z.exe（exe 里已内嵌，一般不用） |

### 安全检查

- `.dmg` 和 payload 都按清单里的 sha256 校验
- payload 额外做 **ed25519 签名验证**，用的是从 shell 里取出的同一把公钥
  （见 `extras/payload-pubkey.pem`），与应用自己的校验逻辑一致
- 更新前对比 `.dmg` 里的 **Electron 版本**与现有安装是否一致；不一致会明确警告并要求确认
  —— 只换 JS 不换 Electron 运行时是起不来的
- **node-pty 版本**变化会提示：`.dmg` 只带 `darwin-arm64` 的 prebuild，
  Windows 的 `.node` 只能沿用现有安装那份
- 目标目录里的 Mirasim 正在运行时直接拒绝操作（Windows 会锁住运行中的 exe，据此判断）

### 回退

```
mirasim-update.exe --dir "C:\path\to\Mirasim" --rollback
```

备份目录里带一份 `rollback.json`，记录本次新增 / 更新 / 删除了哪些文件，因此回退是**完整**的：
新增的会删掉，被改的会还原，空目录会清理。

## 自己构建

不需要预装 Node、npm 或 7-Zip —— 依赖脚本会自己拉，并且每个都校验 sha256。

```bat
node build\fetch-deps.js         :: 任何 Node 都行，只用到内置模块和 fetch
vendor\node.exe build\build.js   :: 产出 dist\mirasim-update.exe
dist\mirasim-update.exe --help
```

第一步如果手上完全没有 Node，可以先手动下一份：
<https://nodejs.org/dist/v24.19.0/node-v24.19.0-win-x64.zip>，解出 `node.exe` 放到 `vendor\`，
然后直接跑 `vendor\node.exe build\fetch-deps.js`。

拉取的东西（都进 `vendor\`，不入版本库）：

| 组件 | 用途 |
|---|---|
| Node 24.19.0 LTS `node.exe` | 打包用运行时，同时是产出 exe 的基底 |
| 7-Zip 24.08 `7z.exe` + `7z.dll` | `.dmg` 内是 **APFS** 卷，`tar` 和 WinRAR 都读不了；用 `msiexec /a` 纯解包，不装进系统 |
| postject 1.0.0-alpha.6 | 把 SEA blob 注入 PE 文件 |

打包方式是 [Node SEA](https://nodejs.org/api/single-executable-applications.html)。
7-Zip 作为 SEA 资源内嵌进 exe，运行时释放到临时目录，所以最终只有一个 91MB 的文件，别无依赖。

注入资源会让 `node.exe` 自带的 Authenticode 签名失效，构建脚本按 PE 规范把证书表整个移除，
而不是留一个坏签名。因此产物是**未签名**的可执行文件，SmartScreen 首次运行可能提示。
exe 也没有自定义图标，显示的是 Node 的图标。

SEA 的代码缓存与 `main` 的绝对路径绑定，所以在不同目录或不同机器上构建，产物的 sha256
会不一样 —— 功能一致，但不要拿哈希做跨机比对。

## 目录

```
mirasim-updater.js         工具本体（只用 Node 内置模块）
build/fetch-deps.js        拉取并校验第三方组件
build/build.js             生成 SEA blob 并注入成 exe
extras/payload-pubkey.pem  从 shell 中取出的 payload 签名公钥
extras/verify-install.js   把某个安装与官方 dmg + payload 逐文件比对
extras/assemble-win-147.js 首次手工移植 0.0.147 的脚本（留档）
extras/compare-builds.js   两个安装目录的逐文件比对
docs/porting-notes-zh.md   dmg → Windows 的完整分析与验证记录
```

验证一个安装是否与官方来源完全一致：

```bat
node extras\verify-install.js "C:\path\to\Mirasim" ^
  "%USERPROFILE%\.mirasim\updates\Mirasim-0.0.147-arm64.dmg" ^
  "%USERPROFILE%\.mirasim\updates\payload-0.0.147.tgz"
```

```
应有文件 352 个 · 一致 352 · 缺失 0 · 不一致 0 · 多余 0
结论: 完整且与官方来源逐字节一致
```

## 已知限制

- 只能更新**已有的** Windows 安装：Electron 运行时和 Windows 原生模块必须从现有安装取，
  没法从零装出一份
- 应用自带的更新器仍会去下 `.dmg`（那是应用内部逻辑，本工具不改动它）。
  好在下到的 `~\.mirasim\updates\*.dmg` 会被本工具直接复用，不会重复下载
- 只处理 win-x64
- ABI 跨度大的版本（shell 侧新增了 IPC，而 payload 又要求更高 ABI）只能走 shell 路线；
  如果哪天官方连 `.dmg` 都不发了，就没有可用的 shell 来源了

## 许可

本仓库的代码按 MIT 授权（见 `LICENSE`）。

产物 exe 里包含 Node.js（MIT）和 7-Zip（LGPL-2.1+，其中 unRAR 部分另有限制）的二进制，
各自版权归原作者。仓库本身不包含、也不分发任何 Mirasim 的代码或资源 ——
工具运行时才从官方 CDN 获取，并按官方清单的 sha256 与 ed25519 签名校验。
