// 把 mirasim-updater.js 打成单文件 exe。
//
// 两步：
//   1. 生成 SEA 准备 blob（必须由目标 node.exe 自己生成，代码缓存与它绑定）
//   2. 复制 node.exe，去掉它的 Authenticode 证书表，再把 blob 作为 PE 资源注入
//
// 用法: vendor\node.exe build\build.js
// 依赖: 先跑 node build\fetch-deps.js

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor');
const NODE = path.join(VENDOR, 'node.exe');
const OUT = path.join(ROOT, 'dist', 'mirasim-update.exe');
const BLOB = path.join(ROOT, 'build', 'sea-prep.blob');
const CONFIG = path.join(ROOT, 'build', 'sea-config.generated.json');

const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

for (const f of [NODE, path.join(VENDOR, '7z.exe'), path.join(VENDOR, '7z.dll'),
  path.join(VENDOR, 'postject', 'dist', 'api.js')]) {
  if (!fs.existsSync(f)) {
    console.error(`缺少 ${path.relative(ROOT, f)}\n先执行:  node build\\fetch-deps.js`);
    process.exit(1);
  }
}

// node.exe 是签过名的，注入资源会让签名失效 —— 这里按 PE 规范把证书表整个去掉，
// 而不是留下一个损坏的签名。
function stripSignature(file) {
  const buf = fs.readFileSync(file);
  const peOff = buf.readUInt32LE(0x3c);
  if (buf.toString('ascii', peOff, peOff + 4) !== 'PE\0\0') throw new Error('不是 PE 文件');
  const magic = buf.readUInt16LE(peOff + 24);
  const dirStart = peOff + 24 + (magic === 0x20b ? 112 : 96); // PE32+ / PE32 的可选头长度不同
  const secOff = dirStart + 4 * 8;                            // 第 4 项 = IMAGE_DIRECTORY_ENTRY_SECURITY
  const certOffset = buf.readUInt32LE(secOff);
  const certSize = buf.readUInt32LE(secOff + 4);
  if (!certSize) { console.log('  node.exe 没有证书表，跳过'); return; }
  buf.writeUInt32LE(0, secOff);
  buf.writeUInt32LE(0, secOff + 4);
  fs.writeFileSync(file, buf.subarray(0, Math.min(certOffset, buf.length)));
  console.log(`  移除了 ${(certSize / 1024).toFixed(0)} KB 的签名证书表`);
}

(async () => {
  // SEA 配置里的路径按绝对路径写死，避免受工作目录影响。
  fs.writeFileSync(CONFIG, JSON.stringify({
    main: path.join(ROOT, 'mirasim-updater.js'),
    output: BLOB,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: true,
    // 7-Zip 随 exe 一起带走，运行时释放到临时目录 —— 用户不必自己装。
    assets: {
      '7z.exe': path.join(VENDOR, '7z.exe'),
      '7z.dll': path.join(VENDOR, '7z.dll'),
    },
  }, null, 2) + '\n');

  console.log('1/2  生成 SEA blob');
  execFileSync(NODE, ['--experimental-sea-config', CONFIG], { stdio: 'inherit' });
  console.log(`  blob ${(fs.statSync(BLOB).size / 1048576).toFixed(1)} MiB`);

  console.log('2/2  注入到 exe');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.copyFileSync(NODE, OUT);
  stripSignature(OUT);
  const { inject } = require(path.join(VENDOR, 'postject', 'dist', 'api.js'));
  await inject(OUT, 'NODE_SEA_BLOB', fs.readFileSync(BLOB), { sentinelFuse: SENTINEL, overwrite: true });

  fs.rmSync(BLOB, { force: true });
  console.log(`\n完成: ${OUT} (${(fs.statSync(OUT).size / 1048576).toFixed(1)} MiB)`);
  console.log('自检:  dist\\mirasim-update.exe --help');
})().catch((e) => { console.error(`\n失败: ${e.message}`); process.exit(1); });
