#!/usr/bin/env node
// Mirasim Windows 更新器
//
// Mirasim 官方只发布 macOS arm64 的 .dmg 和一个跨平台的 payload .tgz，所以 Windows 版内置的
// 更新器会下载一个用不了的 .dmg。这个工具改为按情况选择真正可行的路线：
//
//   payload 路线  安装里的 shell ABI 落在 payload 要求的 [minShellAbi, maxShellAbi] 区间内
//                 —— 只下 ~17MB 的 payload 放进 ~\.mirasim\app\<版本>\，安装目录一个字节都不改。
//   shell 路线    ABI 区间变了（shell 本身要换）—— 从 .dmg 里取出新 shell（它的主进程是平台中立
//                 的 JS），与安装目录里现成的 Windows Electron 运行时和原生模块重新组合，
//                 且只覆盖内容真正变化的文件。
//
// 直接双击运行即为交互模式。也支持命令行：
//   --dir <path>   跳过选择，直接指定安装目录
//   --out <path>   不原地更新，另建一份到该目录
//   --check        只报告会做什么，不下载不改动
//   --yes          不询问，直接执行
//   --7z <path>    指定 7z.exe（内置一份，一般不用管）

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { execFileSync, spawn } = require('child_process');

const MANIFEST_URL = process.env.MIRASIM_UPDATE_MANIFEST_URL
  || 'https://cdn-assets.mirofish.ai/mirasim/releases/latest.json';

// 与 shell 内置的同一把 ed25519 公钥，用来验 payload 签名。
const PAYLOAD_PUBKEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAa+yfMjJABjT3zstnlVKmm8mRSLVBrStpBW2R1zomjDs=
-----END PUBLIC KEY-----`;

// 安装目录下由本工具管理的部分；native/ 有意排除 —— 里面是 Windows 原生模块，
// dmg 里只带了 darwin-arm64 的 prebuild，只能沿用现有安装那一份。
const FROM_DMG = ['app.asar', 'askpass.cjs', 'server.cjs', 'web', 'pi-gui'];
const FROM_PAYLOAD = ['ts-lib'];
const TREE_MANAGED = ['web', 'pi-gui', 'ts-lib']; // 整棵目录托管，会清理新版里已删除的文件

const ELECTRON_PLIST = 'Mirasim.app/Contents/Frameworks/Electron Framework.framework/Versions/A/Resources/Info.plist';
const MAC_RES = 'Mirasim.app/Contents/Resources';

// ---------- 终端 ----------

// cmd.exe 默认是 GBK 代码页，不切到 UTF-8 中文会变乱码。
function useUtf8Console() {
  if (process.platform !== 'win32') return;
  try {
    execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'chcp.com'),
      ['65001'], { stdio: 'ignore' });
  } catch { /* 切不了就算了，最多是中文显示不正常 */ }
}

const out = (s = '') => process.stdout.write(s + '\n');
const step = (s) => out(`\n▸ ${s}`);
const info = (s) => out(`  ${s}`);
const warn = (s) => out(`  ! ${s}`);

let rl = null;
function prompt(question) {
  rl ??= readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => resolve(a.trim())));
}
async function confirm(question, def = true) {
  const a = (await prompt(`${question} ${def ? '[Y/n]' : '[y/N]'} `)).toLowerCase();
  if (!a) return def;
  return a === 'y' || a === 'yes';
}
function closePrompt() { rl?.close(); rl = null; }

function fmtBytes(n) {
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
  return n + ' B';
}

// ---------- 内置的 7-Zip ----------

// .dmg 里是 APFS 卷，tar / WinRAR 都读不了，只有 7-Zip 能解。打成 exe 时它作为
// SEA 资源内嵌，运行时释放到临时目录。
function resolveSevenZip(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`--7z 指定的文件不存在: ${explicit}`);
    return explicit;
  }
  let sea = null;
  try { sea = require('node:sea'); } catch { /* 不是 SEA，走本地文件 */ }
  if (sea?.isSea?.()) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirasim-7z-'));
    for (const name of ['7z.exe', '7z.dll']) {
      fs.writeFileSync(path.join(dir, name), Buffer.from(sea.getAsset(name)));
    }
    return path.join(dir, '7z.exe');
  }
  const local = [
    path.join(__dirname, 'vendor', '7z.exe'),
    path.join(__dirname, '..', 'vendor', '7z.exe'),
    path.join(__dirname, '7zip', 'Files', '7-Zip', '7z.exe'),
    'C:\\Program Files\\7-Zip\\7z.exe',
    'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  ];
  for (const c of local) if (fs.existsSync(c)) return c;
  throw new Error('找不到 7z.exe（解 dmg 必需）。用 --7z <path> 指定。');
}

// ---------- 基础工具 ----------

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toLowerCase();
}

function mirasimHome() {
  return process.env.MIRASIM_HOME?.trim() || path.join(os.homedir(), '.mirasim');
}

// 与 shell 自己的比较器一致
function cmpVersion(a, b) {
  const parse = (v) => v.trim().replace(/^v/i, '').split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

function walkFiles(root, rel = '') {
  const acc = [];
  const dir = path.join(root, rel);
  if (!fs.existsSync(dir)) return acc;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) acc.push(...walkFiles(root, r));
    else acc.push(r);
  }
  return acc;
}

// 删文件后自底向上清掉空壳目录
function pruneEmptyDirs(root) {
  if (!fs.existsSync(root)) return;
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmptyDirs(path.join(root, e.name));
  }
  if (!fs.readdirSync(root).length) fs.rmdirSync(root);
}

// asar 是单个文件，但 Electron 的 fs 会把它当目录 —— 这里用的是普通 node，不受影响。
function readInstall(dir) {
  const asar = path.join(dir, 'resources', 'app.asar');
  if (!fs.existsSync(asar)) return null;
  try {
    const buf = fs.readFileSync(asar);
    // asar 头部是嵌套的 pickle：u32[0]=4, u32[4]=头部大小, u32[8]=pickle 负载大小,
    // u32[12]=JSON 字符串长度，JSON 从偏移 16 开始；文件内容从 8+头部大小 开始。
    const headerSize = buf.readUInt32LE(4);
    const jsonLen = buf.readUInt32LE(12);
    const header = JSON.parse(buf.slice(16, 16 + jsonLen).toString('utf8'));
    const base = 8 + headerSize;
    const readEntry = (...segs) => {
      let node = header;
      for (const s of segs) node = node.files[s];
      return buf.slice(base + Number(node.offset), base + Number(node.offset) + Number(node.size));
    };
    const version = JSON.parse(readEntry('package.json').toString('utf8')).version;
    const m = readEntry('dist', 'main.cjs').toString('utf8').match(/\{abi:\s*(\d+)\s*,\s*surface:/);
    if (!m) return null;
    const electron = fs.existsSync(path.join(dir, 'version'))
      ? fs.readFileSync(path.join(dir, 'version'), 'utf8').trim() : null;
    return { dir, version, abi: Number(m[1]), electron };
  } catch {
    return null;
  }
}

// 运行中的 exe 在 Windows 上会被锁写，据此判断是否需要先关掉应用。
function isRunning(dir) {
  try {
    fs.closeSync(fs.openSync(path.join(dir, 'Mirasim.exe'), 'r+'));
    return false;
  } catch (e) {
    return e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'EACCES';
  }
}

// ---------- 安装目录：探测与选择 ----------

function discoverInstalls() {
  const parents = new Set();
  // 正在运行的实例是最强的线索
  try {
    const ps = execFileSync('powershell', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='Mirasim.exe'\" | Select-Object -ExpandProperty ExecutablePath"],
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of ps.split(/\r?\n/)) {
      if (line.trim()) parents.add(path.dirname(line.trim()));
    }
  } catch { /* PowerShell 不可用就跳过 */ }

  const found = new Map();
  const consider = (d) => {
    const i = readInstall(d);
    if (i) found.set(path.resolve(d).toLowerCase(), i);
  };
  for (const d of parents) consider(d);

  // 上次用过的目录
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(mirasimHome(), 'win-updater.json'), 'utf8'));
    if (cfg.lastDir) consider(cfg.lastDir);
  } catch { /* 还没有配置 */ }

  // 常见位置下扫一层 Mirasim*
  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'Programs'),
    process.env.ProgramFiles || '',
    process.env['ProgramFiles(x86)'] || '',
    ...['C', 'D', 'E', 'F', 'G', 'H'].map((d) => `${d}:\\AI`),
    ...['C', 'D', 'E', 'F', 'G', 'H'].map((d) => `${d}:\\`),
  ].filter(Boolean);
  for (const root of roots) {
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory() && /mirasim/i.test(e.name)) consider(path.join(root, e.name));
    }
  }
  return [...found.values()].sort((a, b) => cmpVersion(b.version, a.version));
}

function browseForFolder() {
  try {
    const script = 'Add-Type -AssemblyName System.Windows.Forms;'
      + '$d = New-Object System.Windows.Forms.FolderBrowserDialog;'
      + '$d.Description = "选择 Mirasim 安装目录（含 Mirasim.exe）";'
      + '$d.ShowNewFolderButton = $false;'
      + 'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $d.SelectedPath }';
    const r = execFileSync('powershell', ['-NoProfile', '-STA', '-Command', script],
      { encoding: 'utf8', timeout: 300000, stdio: ['ignore', 'pipe', 'ignore'] });
    return r.trim() || null;
  } catch {
    return null;
  }
}

async function chooseInstall() {
  const installs = discoverInstalls();
  out();
  if (installs.length) {
    out('  找到这些安装：');
    installs.forEach((i, n) => {
      out(`    ${n + 1}) v${i.version}  ABI ${i.abi}  ${i.dir}${isRunning(i.dir) ? '   (正在运行)' : ''}`);
    });
  } else {
    out('  没自动找到安装目录。');
  }
  out('    B) 浏览…选择目录');
  out('    Q) 退出');

  for (;;) {
    const a = (await prompt('\n  请选择: ')).toLowerCase();
    if (a === 'q') return null;
    if (a === 'b' || (!a && !installs.length)) {
      const picked = browseForFolder();
      if (!picked) { warn('没有选择目录。'); continue; }
      const i = readInstall(picked);
      if (!i) { warn(`这个目录里没有 resources\\app.asar，不是 Mirasim 安装：${picked}`); continue; }
      return i;
    }
    const n = Number(a || '1');
    if (Number.isInteger(n) && n >= 1 && n <= installs.length) return installs[n - 1];
    warn('输入无效，再试一次。');
  }
}

function rememberDir(dir) {
  try {
    const p = path.join(mirasimHome(), 'win-updater.json');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ lastDir: dir }, null, 2) + '\n');
  } catch { /* 记不住也不影响 */ }
}

// ---------- 下载 ----------

async function fetchManifest() {
  const r = await fetch(MANIFEST_URL, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`更新清单返回 ${r.status}`);
  return r.json();
}

async function download(url, dest, expectedSha256, label) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && expectedSha256 && sha256File(dest) === expectedSha256.toLowerCase()) {
    info(`${label}：已下载过且校验通过，跳过`);
    return dest;
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`下载 ${label} 返回 ${r.status}`);
  const total = Number(r.headers.get('content-length') || 0);
  const chunks = [];
  let got = 0, lastShown = 0;
  for await (const chunk of r.body) {
    chunks.push(chunk);
    got += chunk.length;
    if (Date.now() - lastShown > 200) {
      lastShown = Date.now();
      const pct = total ? ` ${((got / total) * 100).toFixed(0)}%` : '';
      process.stdout.write(`\r  ${label}：${fmtBytes(got)}${total ? ' / ' + fmtBytes(total) : ''}${pct}   `);
    }
  }
  process.stdout.write(`\r  ${label}：${fmtBytes(got)} 下载完成            \n`);
  fs.writeFileSync(dest, Buffer.concat(chunks));
  if (expectedSha256) {
    const got2 = sha256File(dest);
    if (got2 !== expectedSha256.toLowerCase()) {
      fs.rmSync(dest, { force: true });
      throw new Error(`${label} sha256 不匹配（下载损坏或被篡改）`);
    }
    info('sha256 校验通过');
  }
  return dest;
}

// shell 装 payload 前做的同一项检查
function verifySignature(file, signatureB64, label) {
  if (!signatureB64) throw new Error(`${label} 没有签名，拒绝安装`);
  const ok = crypto.verify(null, fs.readFileSync(file),
    crypto.createPublicKey(PAYLOAD_PUBKEY), Buffer.from(signatureB64, 'base64'));
  if (!ok) throw new Error(`${label} ed25519 签名校验失败，拒绝安装`);
  info('ed25519 签名校验通过');
}

function tarExtract(tgz, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const tar = process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xzf', tgz, '-C', destDir], { stdio: ['ignore', 'ignore', 'pipe'] });
}

// ---------- payload 路线 ----------

async function payloadRoute(manifest, install, opts) {
  const p = manifest.payload;
  const target = path.join(mirasimHome(), 'app', p.version);

  step(`payload 路线（安装目录不改动）`);
  info(`shell ABI ${install.abi} 在 payload 要求的 ${p.minShellAbi}..${p.maxShellAbi ?? '∞'} 之内`);
  info(`下载量约 ${fmtBytes(p.size)}，装到 ${target}`);
  if (opts.check) { info('（--check：到此为止）'); return; }
  if (!opts.yes && !(await confirm('\n  继续？'))) { out('  已取消。'); return; }

  const tgz = await download(p.url, path.join(mirasimHome(), 'updates', `payload-${p.version}.tgz`),
    p.sha256, `payload ${p.version}`);
  verifySignature(tgz, p.signature, 'payload');

  const tmp = target + '.new';
  fs.rmSync(tmp, { recursive: true, force: true });
  tarExtract(tgz, tmp);
  if (!fs.existsSync(path.join(tmp, 'payload.json'))) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw new Error('解出来的 payload 里没有 payload.json');
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(tmp, target);

  // 与 shell 自己的安装流程一致：标记为 pending，下次启动试运行，成功后自动转 good。
  const statePath = path.join(mirasimHome(), 'app', 'state.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* 首次 */ }
  state.pending = p.version;
  state.quarantined = (state.quarantined ?? []).filter((v) => v !== p.version);
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');

  step(`完成：v${install.version} → v${p.version}`);
  info('重启 Mirasim 即生效（首次启动为试运行）。');
  return install.dir;
}

// ---------- shell 路线（增量） ----------

async function shellRoute(manifest, install, opts) {
  const p = manifest.payload;
  const target = opts.out || install.dir;
  const inPlace = !opts.out;

  step('shell 路线（需要更换 shell 本身）');
  info(`payload 要求 shell ABI ${p.minShellAbi}..${p.maxShellAbi ?? '∞'}，当前是 ${install.abi}`);
  info(`shell 只存在于 macOS 的 .dmg 里（约 ${fmtBytes(manifest.size)}），其主进程是平台中立的 JS`);
  info(inPlace ? `原地增量更新 ${target}` : `另建一份到 ${target}`);
  if (opts.check) { info('（--check：到此为止）'); return; }

  if (inPlace && isRunning(target)) {
    throw new Error(`${target} 里的 Mirasim 正在运行，请先完全退出再更新。`);
  }
  if (!opts.yes && !(await confirm('\n  继续？'))) { out('  已取消。'); return; }

  const sevenZip = resolveSevenZip(opts.sevenZip);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mirasim-upd-'));
  try {
    const dmg = await download(manifest.url,
      path.join(mirasimHome(), 'updates', path.basename(manifest.url)),
      manifest.sha256, `安装包 ${manifest.version}`);

    step('从 .dmg 中取出所需部分');
    execFileSync(sevenZip, ['x', dmg, `-o${work}`, '-y', `${MAC_RES}/*`, ELECTRON_PLIST],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    const dmgRes = path.join(work, MAC_RES);
    if (!fs.existsSync(path.join(dmgRes, 'app.asar'))) throw new Error('dmg 里没找到 Resources/app.asar');
    info(`取出 ${walkFiles(dmgRes).length} 个文件`);

    // 新 shell 必须跑在与它配套的 Electron 上，而 Windows 的 Electron 运行时只能沿用现有安装那份。
    const plist = fs.readFileSync(path.join(work, ELECTRON_PLIST), 'utf8');
    const wantElectron = plist.match(/<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/)?.[1];
    if (wantElectron && install.electron && wantElectron !== install.electron) {
      warn(`新版基于 Electron ${wantElectron}，而现有安装是 ${install.electron}`);
      warn('两者不一致时不能只换 JS —— 需要对应版本的 Windows Electron 运行时，本工具无法自动完成。');
      if (!opts.yes && !(await confirm('  仍要继续（很可能起不来）？', false))) { out('  已取消。'); return; }
    } else if (wantElectron) {
      info(`Electron ${wantElectron} 与现有安装一致，运行时可直接沿用`);
    }

    // 原生模块换版本时，Windows 的 .node 二进制没有来源，只能提醒。
    const dmgPty = path.join(dmgRes, 'native', 'node-pty', 'package.json');
    const oldPty = path.join(install.dir, 'resources', 'native', 'node-pty', 'package.json');
    if (fs.existsSync(dmgPty) && fs.existsSync(oldPty)) {
      const a = JSON.parse(fs.readFileSync(dmgPty, 'utf8')).version;
      const b = JSON.parse(fs.readFileSync(oldPty, 'utf8')).version;
      if (a !== b) warn(`node-pty 从 ${b} 变为 ${a}，但 dmg 只带 darwin-arm64 —— 继续沿用现有 Windows 版 ${b}`);
      else info(`node-pty ${b} 一致，沿用现有 Windows prebuild`);
    }

    // ts-lib 只在 payload 里，dmg 未随包；顺便验签。
    const tgz = await download(p.url, path.join(mirasimHome(), 'updates', `payload-${p.version}.tgz`),
      p.sha256, `payload ${p.version}`);
    verifySignature(tgz, p.signature, 'payload');
    const payloadDir = path.join(work, 'payload');
    tarExtract(tgz, payloadDir);

    // --out 模式先整体复制一份，之后两种模式走同一套增量逻辑。
    if (!inPlace) {
      step(`复制现有安装到 ${target}`);
      fs.rmSync(target, { recursive: true, force: true });
      fs.cpSync(install.dir, target, { recursive: true });
    }

    // 列出这次期望的文件：相对路径 -> 源文件
    const desired = new Map();
    for (const name of FROM_DMG) {
      const src = path.join(dmgRes, name);
      if (!fs.existsSync(src)) continue;
      if (fs.statSync(src).isDirectory()) {
        for (const rel of walkFiles(src)) desired.set(path.join('resources', name, rel), path.join(src, rel));
      } else {
        desired.set(path.join('resources', name), src);
      }
    }
    for (const name of FROM_PAYLOAD) {
      const src = path.join(payloadDir, name);
      if (!fs.existsSync(src)) continue;
      for (const rel of walkFiles(src)) desired.set(path.join('resources', name, rel), path.join(src, rel));
    }

    step('比对差异');
    const added = [], updated = [], unchanged = [];
    for (const [rel, src] of desired) {
      const dst = path.join(target, rel);
      if (!fs.existsSync(dst)) { added.push(rel); continue; }
      if (fs.statSync(dst).size !== fs.statSync(src).size || sha256File(dst) !== sha256File(src)) {
        updated.push(rel);
      } else {
        unchanged.push(rel);
      }
    }
    // 整棵托管的目录里，新版已经删掉的文件要清掉
    const removed = [];
    for (const name of TREE_MANAGED) {
      const root = path.join(target, 'resources', name);
      for (const rel of walkFiles(root)) {
        const key = path.join('resources', name, rel);
        if (!desired.has(key)) removed.push(key);
      }
    }
    const writeBytes = [...added, ...updated].reduce((n, rel) => n + fs.statSync(desired.get(rel)).size, 0);
    info(`新增 ${added.length} · 更新 ${updated.length} · 删除 ${removed.length} · 未变 ${unchanged.length}`);
    info(`需写入 ${fmtBytes(writeBytes)}（全量重装约 350 MB）`);

    if (!added.length && !updated.length && !removed.length) {
      step('文件内容已经是新版，无需改动。');
      return;
    }

    // 被替换/删除的文件先备份，并记下这次改了什么，以便 --rollback 完整还原
    const backup = path.join(target, `.mirasim-backup-${install.version}-${Date.now()}`);
    step(`备份将被改动的文件到 ${path.basename(backup)}`);
    for (const rel of [...updated, ...removed]) {
      const from = path.join(target, rel), to = path.join(backup, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    fs.writeFileSync(path.join(backup, 'rollback.json'), JSON.stringify({
      fromVersion: install.version, toVersion: manifest.version,
      at: new Date().toISOString(), added, updated, removed,
    }, null, 2) + '\n');

    step('应用更新');
    for (const rel of [...added, ...updated]) {
      const dst = path.join(target, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(desired.get(rel), dst);
    }
    for (const rel of removed) fs.rmSync(path.join(target, rel), { force: true });
    for (const name of TREE_MANAGED) pruneEmptyDirs(path.join(target, 'resources', name));

    step('校验结果');
    const built = readInstall(target);
    if (!built) throw new Error('更新后读不出版本信息');
    info(`版本 ${built.version} · shell ABI ${built.abi} · Electron ${built.electron}`);
    if (built.version !== manifest.version) throw new Error(`版本是 ${built.version}，预期 ${manifest.version}`);
    if (built.abi < p.minShellAbi || built.abi > (p.maxShellAbi ?? Infinity)) {
      throw new Error(`shell ABI ${built.abi} 仍不满足 payload 要求`);
    }
    const pty = path.join(target, 'resources/native/node-pty/prebuilds/win32-x64/conpty.node');
    if (!fs.existsSync(pty)) throw new Error('缺少 win32-x64 的 node-pty prebuild');
    info('win32-x64 原生模块在位');

    step(`完成：v${install.version} → v${built.version}`);
    info(`启动 ${path.join(target, 'Mirasim.exe')}`);
    info(`要退回 v${install.version}：本工具加 --rollback 参数，或手动还原 ${path.basename(backup)}`);
    return target;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// ---------- 回退 ----------

async function rollback(dir, opts) {
  const backups = fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith('.mirasim-backup-'))
    .map((e) => {
      const p = path.join(dir, e.name);
      try { return { dir: p, name: e.name, meta: JSON.parse(fs.readFileSync(path.join(p, 'rollback.json'), 'utf8')) }; }
      catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.meta.at.localeCompare(a.meta.at));

  if (!backups.length) throw new Error(`${dir} 里没有可用的备份（找不到带 rollback.json 的 .mirasim-backup-* 目录）`);

  let pick = backups[0];
  if (backups.length > 1 && !opts.yes) {
    out();
    backups.forEach((b, n) => out(`    ${n + 1}) v${b.meta.toVersion} → v${b.meta.fromVersion}   ${b.meta.at}`));
    const a = await prompt('\n  回退到哪一个? ');
    const n = Number(a || '1');
    if (!Number.isInteger(n) || n < 1 || n > backups.length) throw new Error('选择无效');
    pick = backups[n - 1];
  }

  const { added, updated, removed, fromVersion, toVersion } = pick.meta;
  step(`回退 v${toVersion} → v${fromVersion}`);
  info(`删除 ${added.length} 个新增文件 · 还原 ${updated.length + removed.length} 个文件`);
  if (opts.check) { info('（--check：到此为止）'); return; }
  if (isRunning(dir)) throw new Error(`${dir} 里的 Mirasim 正在运行，请先完全退出。`);
  if (!opts.yes && !(await confirm('\n  继续？'))) { out('  已取消。'); return; }

  for (const rel of added) fs.rmSync(path.join(dir, rel), { force: true });
  for (const rel of [...updated, ...removed]) {
    const from = path.join(pick.dir, rel), to = path.join(dir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  for (const name of TREE_MANAGED) pruneEmptyDirs(path.join(dir, 'resources', name));

  const now = readInstall(dir);
  if (!now) throw new Error('回退后读不出版本信息');
  info(`现在是 v${now.version} · shell ABI ${now.abi}`);
  if (now.version !== fromVersion) throw new Error(`回退后版本是 ${now.version}，预期 ${fromVersion}`);
  fs.rmSync(pick.dir, { recursive: true, force: true });
  step(`已回退到 v${fromVersion}，备份目录已清理。`);
  return dir;
}

// ---------- 主流程 ----------

function parseArgs(argv) {
  const o = { check: false, yes: false, interactive: argv.length === 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--check') o.check = true;
    else if (a === '--yes' || a === '-y') o.yes = true;
    else if (a === '--rollback') o.rollback = true;
    else if (a === '--dir') o.dir = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--7z') o.sevenZip = argv[++i];
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`未知参数: ${a}`);
  }
  return o;
}

async function main() {
  useUtf8Console();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    out('用法: mirasim-update.exe [选项]');
    out('  --dir <安装目录>   跳过选择，直接指定');
    out('  --out <目录>       不原地更新，另建一份');
    out('  --check            只报告会做什么，不下载不改动');
    out('  --yes              不询问，直接执行');
    out('  --rollback         退回上一个版本');
    return;
  }

  out('');
  out('  Mirasim Windows 更新器');
  out('  ' + '─'.repeat(46));

  // 先确定安装目录 —— 回退用不着联网。
  let install;
  const pickDir = async () => {
    if (opts.dir) {
      const i = readInstall(opts.dir);
      if (!i) throw new Error(`不是 Mirasim 安装目录（缺 resources\\app.asar）: ${opts.dir}`);
      return i;
    }
    step('选择安装目录');
    return chooseInstall();
  };

  if (opts.rollback) {
    install = await pickDir();
    if (!install) { out('\n  已退出。'); return; }
    info(`目标：v${install.version}  ${install.dir}`);
    const r = await rollback(install.dir, opts);
    return offerLaunch(opts, r);
  }

  step('查询最新版本');
  const manifest = await fetchManifest();
  info(`最新发布 v${manifest.version}`);
  if (!manifest.payload) throw new Error('清单里没有 payload 通道，Windows 上无法更新');
  const notes = (manifest.notes || '').split('\n').filter((l) => l.trim().startsWith('-')).slice(0, 4);
  if (notes.length) { out(); for (const l of notes) info(l.trim()); }

  install = await pickDir();
  if (!install) { out('\n  已退出。'); return; }
  info(`目标：v${install.version}  ABI ${install.abi}  ${install.dir}`);
  rememberDir(install.dir);

  if (cmpVersion(manifest.version, install.version) <= 0) {
    step(`已经是最新（v${install.version}），无需更新。`);
    return;
  }

  const p = manifest.payload;
  const abiOk = install.abi >= p.minShellAbi && install.abi <= (p.maxShellAbi ?? Infinity);
  const result = await (abiOk ? payloadRoute : shellRoute)(manifest, install, opts);
  return offerLaunch(opts, result);
}

async function offerLaunch(opts, dir) {
  if (!opts.interactive || opts.check || !dir) return;
  if (await confirm('\n  现在启动 Mirasim？', false)) {
    spawn(path.join(dir, 'Mirasim.exe'), [], { detached: true, stdio: 'ignore' }).unref();
  }
}

main()
  .catch((e) => {
    out(`\n  ✗ 失败：${e.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (process.argv.length === 2) {
      // 双击运行时别让窗口一闪而过
      await prompt('\n  按回车退出…');
    }
    closePrompt();
  });
