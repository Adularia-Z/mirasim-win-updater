// Assemble a Windows Mirasim 0.0.147 by transplanting the macOS dmg's platform-neutral
// shell + app code onto the Windows Electron 33.4.11 runtime from the 0.0.146 install.
//
// 留档：这是第一次手工移植 0.0.147 时用的一次性脚本，路径写死在当时那台机器上。
// 日常更新请用 ../mirasim-updater.js —— 它把同一套逻辑做成了通用且增量的版本。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Electron's fs treats *.asar as a directory. Turn that off so app.asar copies as one file;
// re-enabled below when we want to read inside the archive.
process.noAsar = true;

const WIN146 = 'H:/AI/Mirasim';
const DMG = 'H:/AI/agent/mirasim/work/dmg-part/Mirasim.app/Contents/Resources';
const PAYLOAD = 'H:/AI/agent/mirasim/work/payload-147';
const OUT = 'H:/AI/Mirasim-0.0.147';

// Electron Windows runtime files carried over verbatim. Excludes resources/ (rebuilt below)
// and the user's own files (the 0.0.146 zip, key_refresh.py.txt).
const RUNTIME = [
  'Mirasim.exe', 'LICENSE', 'LICENSES.chromium.html',
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'resources.pak',
  'd3dcompiler_47.dll', 'ffmpeg.dll', 'libEGL.dll', 'libGLESv2.dll',
  'vk_swiftshader.dll', 'vulkan-1.dll', 'vk_swiftshader_icd.json',
  'icudtl.dat', 'snapshot_blob.bin', 'v8_context_snapshot.bin', 'version',
  'locales',
];

function sha256(f) {
  return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
}

function copy(src, dst, label) {
  const st = fs.statSync(src);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: st.isDirectory(), force: true });
  console.log(`  ${label.padEnd(34)} ${st.isDirectory() ? '(dir)' : st.size + ' B'}`);
}

if (fs.existsSync(OUT)) {
  console.log('目标已存在，先清空:', OUT);
  fs.rmSync(OUT, { recursive: true, force: true });
}
fs.mkdirSync(OUT, { recursive: true });

console.log('== 1. Windows Electron 33.4.11 运行时 (来自 0.0.146) ==');
for (const name of RUNTIME) copy(path.join(WIN146, name), path.join(OUT, name), name);

console.log('== 2. 0.0.147 shell + 应用代码 (来自 dmg，平台中立) ==');
for (const name of ['app.asar', 'askpass.cjs', 'server.cjs', 'web', 'pi-gui']) {
  copy(path.join(DMG, name), path.join(OUT, 'resources', name), 'resources/' + name);
}

console.log('== 3. Windows 原生模块 (来自 0.0.146，dmg 里只有 darwin-arm64 prebuild) ==');
copy(path.join(WIN146, 'resources/native'), path.join(OUT, 'resources/native'), 'resources/native');

console.log('== 4. ts-lib (来自 payload，dmg 未随包) ==');
copy(path.join(PAYLOAD, 'ts-lib'), path.join(OUT, 'resources/ts-lib'), 'resources/ts-lib');

console.log('\n== 校验 ==');
process.noAsar = false; // read inside app.asar again
const asarPkg = JSON.parse(fs.readFileSync(path.join(OUT, 'resources/app.asar/package.json'), 'utf8'));
console.log('  app.asar 版本            :', asarPkg.version);
const main = fs.readFileSync(path.join(OUT, 'resources/app.asar/dist/main.cjs'), 'utf8');
console.log('  shell abi                :', (main.match(/\{abi:(\d+),surface:"([0-9a-f]{8})/) || []).slice(1).join(' / '));
console.log('  Electron 运行时 version  :', fs.readFileSync(path.join(OUT, 'version'), 'utf8').trim());
console.log('  win32-x64 conpty.node    :', fs.existsSync(path.join(OUT, 'resources/native/node-pty/prebuilds/win32-x64/conpty.node')));
console.log('  server.cjs 与 payload 一致:',
  sha256(path.join(OUT, 'resources/server.cjs')) === sha256(path.join(PAYLOAD, 'server.cjs')));
console.log('  ax-window (应不存在)     :', fs.existsSync(path.join(OUT, 'resources/ax-window')));

let bytes = 0, files = 0;
process.noAsar = true; // count app.asar as a single file, not its contents
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const f = path.join(d, e.name);
    if (e.isDirectory()) walk(f); else { files++; bytes += fs.statSync(f).size; }
  }
})(OUT);
console.log(`\n输出: ${OUT}  (${files} 个文件, ${(bytes / 1048576).toFixed(1)} MiB)`);
