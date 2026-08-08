// 拉取并校验构建所需的第三方组件，放到 vendor/。
// 全部有固定的 sha256，其中 node.exe 的哈希与 nodejs.org 官方 SHASUMS256.txt 一致。
//
//   vendor\node.exe              打包用的 Node 运行时，也是产出 exe 的基底
//   vendor\7z.exe + 7z.dll       解 .dmg 里的 APFS 卷（内嵌进 exe 作为 SEA 资源）
//   vendor\postject\dist\api.js  把 SEA blob 注入 PE 文件
//
// 用法: node build\fetch-deps.js

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor');
const CACHE = path.join(ROOT, 'build', '.cache');

const NODE_VERSION = 'v24.19.0'; // LTS，SEA 与内嵌资源都已稳定
const DEPS = {
  node: {
    file: `node-${NODE_VERSION}-win-x64.zip`,
    url: `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`,
    sha256: '57f71ab3652e797d84acddc79c81cc9ff1c6ddb2a1974cdb83f00fee9bff4c73',
  },
  sevenZip: {
    file: '7z2408-x64.msi',
    url: 'https://www.7-zip.org/a/7z2408-x64.msi',
    sha256: '98330e7e6db3507b444d576dc437a9ac4d82333a88a6bb6ef36a91fe3d85fa92',
  },
  postject: {
    file: 'postject-1.0.0-alpha.6.tgz',
    url: 'https://registry.npmjs.org/postject/-/postject-1.0.0-alpha.6.tgz',
    sha256: 'd1447b53e87d49ddaf7fb3350c870afafa72760eca47f6d5cce4cefd537e7d92',
  },
};

const SYS32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const TAR = path.join(SYS32, 'tar.exe');       // Windows 自带的 bsdtar，zip 和 tar.gz 都能解
const MSIEXEC = path.join(SYS32, 'msiexec.exe');

const log = (s) => console.log(s);
const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').toLowerCase();

async function get(dep, label) {
  const dest = path.join(CACHE, dep.file);
  fs.mkdirSync(CACHE, { recursive: true });
  if (fs.existsSync(dest) && sha256(dest) === dep.sha256) {
    log(`  ${label}: 缓存命中，校验通过`);
    return dest;
  }
  log(`  ${label}: 下载 ${dep.url}`);
  const r = await fetch(dep.url); // 7-zip.org 会 302 到 GitHub，fetch 默认跟随
  if (!r.ok) throw new Error(`${label} 下载返回 ${r.status}`);
  fs.writeFileSync(dest, Buffer.from(await r.arrayBuffer()));
  const got = sha256(dest);
  if (got !== dep.sha256) {
    fs.rmSync(dest, { force: true });
    throw new Error(`${label} sha256 不匹配\n  实际 ${got}\n  预期 ${dep.sha256}`);
  }
  log(`  ${label}: sha256 校验通过 (${(fs.statSync(dest).size / 1048576).toFixed(1)} MiB)`);
  return dest;
}

// msiexec 有时会提前返回，轮询等目标文件落地。
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function waitFor(file, ms = 60000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (fs.existsSync(file)) return true;
    sleepSync(200);
  }
  return fs.existsSync(file);
}

(async () => {
  log('拉取构建依赖');
  const force = process.argv.includes('--force');
  fs.mkdirSync(VENDOR, { recursive: true });

  // node.exe —— 已经是对的版本就不动它。这一步也可能正是由 vendor\node.exe 自己执行的，
  // 而 Windows 不允许覆盖正在运行的可执行文件。
  const nodeExe = path.join(VENDOR, 'node.exe');
  let nodeOk = false;
  if (!force && fs.existsSync(nodeExe)) {
    try { nodeOk = execFileSync(nodeExe, ['-v'], { encoding: 'utf8' }).trim() === NODE_VERSION; } catch { /* 坏文件，重下 */ }
  }
  if (nodeOk) {
    log(`  Node ${NODE_VERSION}: vendor\\node.exe 已就位，跳过`);
  } else {
    const nodeZip = await get(DEPS.node, 'Node ' + NODE_VERSION);
    execFileSync(TAR, ['-xf', nodeZip, '-C', VENDOR, '--strip-components=1',
      `node-${NODE_VERSION}-win-x64/node.exe`], { stdio: 'inherit' });
    log(`  -> vendor\\node.exe (${(fs.statSync(nodeExe).size / 1048576).toFixed(1)} MiB)`);
  }

  // 7-Zip：用 msiexec /a 做纯解包（管理式安装），不写注册表、不装进系统
  const have7z = ['7z.exe', '7z.dll'].every((n) => fs.existsSync(path.join(VENDOR, n)));
  if (!force && have7z) {
    log('  7-Zip 24.08: vendor\\7z.exe 已就位，跳过');
  } else {
    const msi = await get(DEPS.sevenZip, '7-Zip 24.08');
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'mirasim-7z-'));
    execFileSync(MSIEXEC, ['/a', path.resolve(msi).replace(/\//g, '\\'), '/qn',
      `TARGETDIR=${stage.replace(/\//g, '\\')}`], { stdio: 'inherit' });
    const from = path.join(stage, 'Files', '7-Zip');
    if (!waitFor(path.join(from, '7z.exe'))) throw new Error('msiexec 解包 7-Zip 超时');
    for (const n of ['7z.exe', '7z.dll']) fs.copyFileSync(path.join(from, n), path.join(VENDOR, n));
    fs.rmSync(stage, { recursive: true, force: true });
    log('  -> vendor\\7z.exe, vendor\\7z.dll');
  }

  // postject（只要 dist/api.js，它的 CLI 依赖 commander，这里直接调 API）
  const pdir = path.join(VENDOR, 'postject');
  if (!force && fs.existsSync(path.join(pdir, 'dist', 'api.js'))) {
    log('  postject: vendor\\postject 已就位，跳过');
  } else {
    const tgz = await get(DEPS.postject, 'postject 1.0.0-alpha.6');
    fs.rmSync(pdir, { recursive: true, force: true });
    fs.mkdirSync(pdir, { recursive: true });
    execFileSync(TAR, ['-xzf', tgz, '-C', pdir, '--strip-components=1'], { stdio: 'inherit' });
    if (!fs.existsSync(path.join(pdir, 'dist', 'api.js'))) throw new Error('postject 里没有 dist/api.js');
    log('  -> vendor\\postject\\dist\\api.js');
  }

  log('\n依赖就绪。接着执行:  vendor\\node.exe build\\build.js');
  log('（想强制重新拉取: node build\\fetch-deps.js --force）');
})().catch((e) => { console.error(`\n失败: ${e.message}`); process.exit(1); });
