# Mirasim 0.0.147 Windows 版（由 macOS dmg 移植）

## 当前状态

`H:\AI\Mirasim` 已经是 **0.0.147**，用本仓库的更新器原地增量升级完成，正在运行。

校验结果（对照官方 dmg + payload 逐文件比对）：

```
应有文件 352 个 · 一致 352 · 缺失 0 · 不一致 0 · 多余 0
win32-x64 原生模块: 在位   Electron 运行时: 33.4.11   ax-window(应无): false
结论: 完整且与官方来源逐字节一致
```

升级前的 0.0.146 文件保留在 `H:\AI\Mirasim\.mirasim-backup-0.0.146-*\`，
随时可以用 `mirasim-update.exe --dir "H:\AI\Mirasim" --rollback` 完整退回。
确认不需要了可以直接删掉那个目录（约 50MB）。

> 最初手工移植出的 `H:\AI\Mirasim-0.0.147\` 目录在原地升级后已成为多余，已被删除。
> 干净的 0.0.146 仍可从 `H:\AI\Mirasim\Mirasim-0.0.146-win-x64-portable.zip` 解出。

## 为什么不能直接"转换 dmg"

dmg 里 115MB 的内容绝大部分是 **macOS arm64 原生二进制**（Electron Framework、Squirrel、Mantle、各 Helper.app），
这些没有任何办法转成 Windows 可执行文件。真正有价值的只有里面那份 **平台中立的 JS**。

查发布源 `https://cdn-assets.mirofish.ai/mirasim/releases/latest.json` 可知，官方只发布三种产物：

| 产物 | 平台 |
|---|---|
| `Mirasim-0.0.147-arm64.dmg` | 仅 macOS arm64 |
| `payload-0.0.147.tgz` | **跨平台**（应用代码，带 ed25519 签名） |
| `mirasim-0.0.147.apk` | Android |

0.0.147 没有任何 Windows 产物（GitHub 仓库是私有的，CDN 上也不存在 win 包）。
你现有的 `Mirasim-0.0.146-win-x64-portable.zip` 也不在 CDN 上。

而 Windows 版的更新器只认清单里的 `url` 字段，所以它下了个 dmg 到：

```
~\.mirasim\updates\Mirasim-0.0.147.dmg
```

## 卡点：shell ABI

应用是"**Electron shell + 可热更新 payload**"的结构，两者用一个数字 ABI 对齐：

- 0.0.146 的 Windows shell 里写死 `{abi: 22}`
- 0.0.147 的 payload 要求 `minShellAbi: 23, maxShellAbi: 23`

所以**光把 payload 塞进去没用**，shell 也必须换成 ABI 23 的。
（把 22 硬改成 23 能骗过检查，但 0.0.147 新增的"浏览器登录 Claude/Codex"等功能依赖新的 shell IPC，
会变成运行时报 "No handler registered"，所以没有采用这条路。）

## 实际做法

ABI 23 的 shell 只存在于 dmg 里，而它是平台中立的 JS。移植前先确认了三件事都对得上：

| 检查项 | 结果 |
|---|---|
| dmg 内 Electron 版本 | 33.4.11 — **与 Windows 侧完全一致**，运行时可原样复用 |
| Windows exe 内嵌 asar 完整性校验 | **无** — 可安全替换 app.asar |
| node-pty 版本 | 两边都是 1.2.0-beta.14 |

然后按来源拼装：

| 内容 | 来源 | 原因 |
|---|---|---|
| `Mirasim.exe`、各 `.dll`/`.pak`/`.bin`、`locales\` | 0.0.146 Windows | Electron 33.4.11 运行时 |
| `resources\app.asar`（shell，ABI 23） | **dmg** | 主进程是平台中立 JS |
| `resources\server.cjs`、`web\`、`pi-gui\`、`askpass.cjs` | **dmg** | 同上 |
| `resources\native\`（node-pty） | 0.0.146 Windows | dmg 只保留了 darwin-arm64 prebuild |
| `resources\ts-lib\` | payload | dmg 未随包，放到 server.cjs 同级即被识别 |
| `ax-window` | **不要** | macOS 辅助功能助手，代码里 `platform !== 'darwin'` 就跳过 |

## 验证结果

- dmg / payload 的 sha256 均与清单一致；payload 的 **ed25519 签名**用 shell 内置公钥验证通过
- 组装后：版本 `0.0.147`、shell ABI `23`、Electron `33.4.11`、`win32-x64/conpty.node` 在位
- **实际启动过**（隔离 user-data-dir，不干扰运行中的 0.0.146）：
  - Electron 成功加载 0.0.147 shell 并 spawn `server.cjs`
  - `mirasim server v0.0.147` 启动，boot ~130ms，端口被占时自动回退到 4971
  - renderer 通过 WebSocket 连上 server（`ws-client-1 connected`），窗口正常打开

### 已知问题（0.0.146 同样存在，非移植引入）

启动日志里会有：

```
[remote-ssh] failed to start: listen EACCES ...\ssh-askpass\a-xxxx.sock
Error: No handler registered for 'mirasim:remote-ssh:list'
```

原因是 remote-ssh 的 askpass 走文件系统 AF_UNIX socket，还要写 `.sh` 包装器并 `chmod`——
Windows 上 Node 只支持命名管道，必然失败，于是相关 IPC handler 不注册。
0.0.146 的代码结构逐字相同，行为一致。

## 回退

```
H:\AI\mirasim-update.exe --dir "H:\AI\Mirasim" --rollback
```

会删掉本次新增的文件、还原被改动的文件、清理空目录 —— 完整退回 0.0.146。
之后再启动 `H:\AI\Mirasim\Mirasim.exe` 即可。

用户数据另有一份升级前的完整备份：

```
H:\AI\agent\mirasim\backup\dot-mirasim      <- ~\.mirasim        (111M)
H:\AI\agent\mirasim\backup\appdata-mirasim  <- %APPDATA%\@mirasim (9.6M)
```

`%APPDATA%\@mirasim` 和 `~\.mirasim` 是两个版本共用的，所以升级前后账号和会话都在。

## 以后的版本怎么更新

整套流程已经打成一个自包含的 exe，双击就能用:

```
H:\AI\mirasim-update.exe
```

不需要装 Node、不需要装 7-Zip、不需要联网找工具 —— 91MB 里已经带了 Node 24.19.0 LTS 运行时和
7-Zip（作为 SEA 资源内嵌，运行时释放到临时目录）。

双击后它会:

1. 拉 `latest.json` 看最新版本，顺带列出前几条更新说明
2. **自动探测安装目录**并列出来（正在运行的会标注），也可以选 `B` 打开系统的文件夹选择对话框；
   上次选过的目录会记住
3. 给出这次的更新计划：走哪条路线、要下多少、会改动多少文件，确认后才动手
4. **增量应用**，只覆盖内容真正变化的文件，被改动/删除的文件先备份

也支持命令行:

| 参数 | 作用 |
|---|---|
| `--dir <安装目录>` | 跳过选择，直接指定 |
| `--check` | 只报告会做什么，不下载不改动 |
| `--yes` | 不询问，直接执行（适合脚本） |
| `--out <目录>` | 不原地更新，另建一份 |
| `--rollback` | 退回上一个版本 |

### 两条路线

| 路线 | 触发条件 | 行为 |
|---|---|---|
| **payload** | shell ABI 落在 payload 要求的区间内（多数小版本） | 只下 ~17MB payload，验 sha256 + ed25519 签名后装到 `~\.mirasim\app\<版本>\` 并标记 pending，**安装目录一个字节都不改** |
| **shell** | ABI 区间变了（像这次 22→23） | 下 dmg，取出新 shell，与现有 Windows 运行时/原生模块重组，**只写有变化的文件** |

这次 0.0.146 → 0.0.147 走 shell 路线的实测:

```
新增 175 · 更新 5 · 删除 79 · 未变 172
需写入 52.8 MB（全量重装约 350 MB）
```

### 安全检查

- dmg 和 payload 都按清单里的 sha256 校验
- payload 额外用**从 shell 里取出的 ed25519 公钥**验签，与应用自己的校验完全一致
- 更新前对比 dmg 里的 **Electron 版本**与现有安装是否一致，不一致会明确警告并要求确认
  （只换 JS 不换 Electron 运行时会起不来）
- **node-pty 版本**变化会提示 —— dmg 只带 darwin-arm64 prebuild，Windows 的 `.node` 只能沿用现有那份
- 目标目录里的 Mirasim 正在运行时直接拒绝操作（靠 exe 被写锁判断）

### 回退

```
H:\AI\mirasim-update.exe --dir "H:\AI\Mirasim-0.0.147" --rollback
```

备份目录里带一份 `rollback.json`，记录了这次新增/更新/删除了哪些文件，所以回退是**完整**的:
新增的文件会删掉，被改的会还原。实测回退后与原始 0.0.146 逐文件一致，无残留空目录。

### 已验证的路径

- 已是最新时的提示
- 自动探测 + 手动浏览选择目录
- 0.0.146 → 0.0.147 原地增量更新，结果与已验证构建**逐文件一致**（456 个文件零差异）
- 回退到 0.0.146，与原始安装**逐文件一致**
- 下载进度、sha256、ed25519 验签
- 内嵌 7-Zip 的释放与对 APFS 卷的解包

### 已知限制

- 只能更新**已有的** Windows 安装 —— Electron 运行时和 Windows 原生模块必须从现有安装取，
  没法从零装一份
- 应用自带的更新器仍然会去下 dmg（那是应用内部逻辑，本工具不改动它），下到的
  `~\.mirasim\updates\*.dmg` 正好会被本工具复用，不会重复下载
- exe 没有自定义图标，显示的是 Node 的图标；Node 原本的数字签名在注入资源时按 PE 规范移除了，
  所以是未签名的可执行文件，SmartScreen 首次运行可能提示

## 配套文件

| 路径 | 说明 |
|---|---|
| `H:\AI\mirasim-update.exe` | **要用的就是这个**（`dist\` 下是同一份构建输出） |
| `tools\mirasim-updater.js` | 更新器源码 |
| `build\build.js` | 重新打包 exe：`tools\node.exe build\build.js` |
| `build\sea-config.json` | SEA 配置（内嵌 7z.exe / 7z.dll 为资源） |
| `build\inject.js` | 用 postject 注入 blob，并先按 PE 规范移除 node.exe 的证书表 |
| `tools\node.exe` | Node 24.19.0 LTS，打包用的运行时 |
| `tools\7zip\Files\7-Zip\` | dmg 内是 **APFS** 卷，WinRAR/tar 都读不了；这份用 `msiexec /a` 纯解包，没装进系统 |
| `tools\assemble-win-147.js` | 本次手工组装脚本（留档） |
| `tools\compare-builds.js` | 两个安装目录的逐文件比对 |
| `work\payload-pubkey.pem` | 从 shell 里取出的 payload 签名公钥 |

