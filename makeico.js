'use strict';
/* 生成 icon.ico（256×256，PNG 压缩格式）并写入 exe 图标与版本信息 */
const fs = require('fs');
const path = require('path');
const { makeIcon } = require('./lib/icon');

const ROOT = __dirname;
const ICO = path.join(ROOT, 'icon.ico');
const EXE = path.join(ROOT, 'App', 'DocView.exe');

function buildIco() {
  const png = makeIcon(256);
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = 0;              // 宽 256 用 0 表示
  entry[1] = 0;              // 高 256
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);   // planes
  entry.writeUInt16LE(32, 6);  // bpp
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12); // 数据偏移
  fs.writeFileSync(ICO, Buffer.concat([header, entry, png]));
  console.log('已生成 icon.ico (' + (fs.statSync(ICO).size / 1024).toFixed(1) + ' KB)');
}

(async () => {
  buildIco();
  if (!fs.existsSync(EXE)) {
    console.log('未找到 App/DocView.exe，跳过写入（先运行 node build.js）');
    return;
  }
  const { rcedit } = require('rcedit');
  await rcedit(EXE, {
    icon: ICO,
    'version-string': {
      FileDescription: '资料查阅器',
      ProductName: '资料查阅器',
      CompanyName: '',
      LegalCopyright: ''
    },
    'file-version': '1.0.0.0',
    'product-version': '1.0.0.0'
  });
  console.log('已写入 exe 图标与版本信息');
})().catch((e) => {
  console.error('失败:', e.message);
  process.exit(1);
});
