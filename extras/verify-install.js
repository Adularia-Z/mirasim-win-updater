// Verify an installed Windows Mirasim against the official sources: every file the updater
// manages must match the dmg (shell + app code) or the payload (ts-lib) byte for byte.
//
//   node extras\verify-install.js <安装目录> <Mirasim-x.y.z-arm64.dmg> <payload-x.y.z.tgz>
//
// dmg 和 payload 通常已经在 ~\.mirasim\updates\ 里（更新器下载后会留着）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const INSTALL = process.argv[2];
const DMG = process.argv[3];
const PAYLOAD_TGZ = process.argv[4];
if (!INSTALL || !DMG || !PAYLOAD_TGZ) {
  console.error('用法: node extras\\verify-install.js <安装目录> <dmg> <payload.tgz>');
  process.exit(1);
}

const SEVENZIP = [
  path.join(__dirname, '..', 'vendor', '7z.exe'),
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
].find((p) => fs.existsSync(p));
if (!SEVENZIP) { console.error('找不到 7z.exe，先跑 node build\\fetch-deps.js'); process.exit(1); }

const MAC_RES = 'Mirasim.app/Contents/Resources';

const FROM_DMG = ['app.asar', 'askpass.cjs', 'server.cjs', 'web', 'pi-gui'];
const FROM_PAYLOAD = ['ts-lib'];

const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function walk(root, rel = '') {
  const acc = [];
  const d = path.join(root, rel);
  if (!fs.existsSync(d)) return acc;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const r = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) acc.push(...walk(root, r)); else acc.push(r);
  }
  return acc;
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mirasim-verify-'));
try {
  execFileSync(SEVENZIP, ['x', DMG, `-o${work}`, '-y', `${MAC_RES}/*`], { stdio: ['ignore', 'ignore', 'inherit'] });
  const dmgRes = path.join(work, MAC_RES);
  const payloadDir = path.join(work, 'payload');
  fs.mkdirSync(payloadDir, { recursive: true });
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'),
    ['-xzf', PAYLOAD_TGZ, '-C', payloadDir], { stdio: 'inherit' });

  const desired = new Map();
  for (const name of FROM_DMG) {
    const src = path.join(dmgRes, name);
    if (!fs.existsSync(src)) continue;
    if (fs.statSync(src).isDirectory()) {
      for (const r of walk(src)) desired.set(path.join('resources', name, r), path.join(src, r));
    } else desired.set(path.join('resources', name), src);
  }
  for (const name of FROM_PAYLOAD) {
    const src = path.join(payloadDir, name);
    for (const r of walk(src)) desired.set(path.join('resources', name, r), path.join(src, r));
  }

  const missing = [], differ = [];
  let ok = 0;
  for (const [rel, src] of desired) {
    const dst = path.join(INSTALL, rel);
    if (!fs.existsSync(dst)) { missing.push(rel); continue; }
    if (sha(dst) !== sha(src)) differ.push(rel); else ok++;
  }
  // 托管目录里是否残留了新版本不该有的文件
  const stale = [];
  for (const name of ['web', 'pi-gui', 'ts-lib']) {
    for (const r of walk(path.join(INSTALL, 'resources', name))) {
      if (!desired.has(path.join('resources', name, r))) stale.push(path.join('resources', name, r));
    }
  }

  console.log(`应有文件 ${desired.size} 个`);
  console.log(`  一致    ${ok}`);
  console.log(`  缺失    ${missing.length}${missing.length ? ' -> ' + missing.slice(0, 5).join(', ') : ''}`);
  console.log(`  不一致  ${differ.length}${differ.length ? ' -> ' + differ.slice(0, 5).join(', ') : ''}`);
  console.log(`  多余    ${stale.length}${stale.length ? ' -> ' + stale.slice(0, 5).join(', ') : ''}`);

  const pty = path.join(INSTALL, 'resources/native/node-pty/prebuilds/win32-x64/conpty.node');
  console.log(`win32-x64 原生模块: ${fs.existsSync(pty) ? '在位' : '缺失'}`);
  console.log(`Electron 运行时   : ${fs.readFileSync(path.join(INSTALL, 'version'), 'utf8').trim()}`);
  console.log(`ax-window(应无)   : ${fs.existsSync(path.join(INSTALL, 'resources/ax-window'))}`);
  console.log(`\n结论: ${missing.length + differ.length + stale.length === 0 ? '完整且与官方来源逐字节一致' : '存在差异，见上'}`);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
