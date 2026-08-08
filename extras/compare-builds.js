// Compare two assembled Mirasim install trees file-by-file.
process.noAsar = true;
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [, , A, B] = process.argv;

function list(root) {
  const out = new Map();
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out.set(path.relative(root, f).split(path.sep).join('/'), fs.statSync(f).size);
    }
  })(root);
  return out;
}

const a = list(A), b = list(B);
const onlyA = [...a.keys()].filter((k) => !b.has(k));
const onlyB = [...b.keys()].filter((k) => !a.has(k));
const sizeDiff = [...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k));

console.log(`手工构建: ${a.size} 个文件    脚本构建: ${b.size} 个文件`);
console.log('仅手工有 :', onlyA.length ? onlyA.slice(0, 10) : '无');
console.log('仅脚本有 :', onlyB.length ? onlyB.slice(0, 10) : '无');
console.log('大小不同 :', sizeDiff.length ? sizeDiff.slice(0, 10) : '无');

const h = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
for (const k of ['resources/app.asar', 'resources/server.cjs', 'Mirasim.exe', 'resources/native/node-pty/prebuilds/win32-x64/conpty.node']) {
  const ha = h(path.join(A, k)), hb = h(path.join(B, k));
  console.log(`  ${k.padEnd(58)} ${ha === hb ? '一致' : '不同 ' + ha.slice(0, 12) + ' / ' + hb.slice(0, 12)}`);
}
