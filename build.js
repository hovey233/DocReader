'use strict';
/*
 * 打包便携版：把 Electron 运行时 + 源码组装成 App/ 目录，
 * 双击 App/DocView.exe 即可运行，不需要 node/npm，也不需要安装。
 *
 * 用法： node build.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;                                    // DocReader-src
const OUT = path.join(ROOT, '..', 'DocReader');            // 成品目录，与源码平级
const DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');
const APP = path.join(OUT, 'App');                         // 产物落在 DocReader/App
const APP_RES = path.join(APP, 'resources', 'app');
const EXE_IN = path.join(APP, 'electron.exe');
const EXE_OUT = path.join(APP, 'DocView.exe');

const SRC_ITEMS = ['main.js', 'preload.js', 'package.json', 'lib', 'renderer'];

function log(m) { console.log(m); }

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
}

function copyDir(from, to, filter) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const s = path.join(from, name);
    const d = path.join(to, name);
    if (filter && !filter(s, name)) continue;
    const st = fs.lstatSync(s);
    if (st.isDirectory()) copyDir(s, d, filter);
    else if (st.isFile()) fs.copyFileSync(s, d);
  }
}

async function main() {
  if (!fs.existsSync(path.join(DIST, 'electron.exe'))) {
    console.error('找不到 Electron 运行时，请先执行 npm install');
    process.exit(1);
  }

  log('[1/6] 准备目录');
  // 保留用户数据：只清运行时与源码，不动 data/books
  if (fs.existsSync(APP)) {
    for (const name of fs.readdirSync(APP)) {
      if (name === 'data' || name === 'books') continue;
      rmrf(path.join(APP, name));
    }
  }
  fs.mkdirSync(APP, { recursive: true });

  log('[2/6] 复制 Electron 运行时（约 370MB，首次稍慢）');
  copyDir(DIST, APP, (src, name) => {
    // default_app.asar 是 Electron 的示例应用，用不上
    if (name === 'default_app.asar') return false;
    return true;
  });

  log('[3/6] 写入应用源码');
  rmrf(APP_RES);
  fs.mkdirSync(APP_RES, { recursive: true });
  for (const item of SRC_ITEMS) {
    const s = path.join(ROOT, item);
    if (!fs.existsSync(s)) continue;
    const d = path.join(APP_RES, item);
    const st = fs.statSync(s);
    if (st.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }

  log('[4/6] 生成可执行文件');
  if (fs.existsSync(EXE_IN)) {
    if (fs.existsSync(EXE_OUT)) fs.rmSync(EXE_OUT, { force: true });
    try {
      fs.renameSync(EXE_IN, EXE_OUT);
    } catch (e) {
      fs.copyFileSync(EXE_IN, EXE_OUT);
      fs.rmSync(EXE_IN, { force: true });
    }
  } else if (!fs.existsSync(EXE_OUT)) {
    console.error('运行时里没有 electron.exe，打包失败');
    process.exit(1);
  }

  log('[5/6] 检查');
  for (const d of ['data', 'books']) {
    const p = path.join(APP, d);
    if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
  }

  log('[6/6] 写入图标与版本信息');
  try {
    const { makeIcon } = require('./lib/icon');
    const png = makeIcon(256);
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4);
    const entry = Buffer.alloc(16);
    entry[0] = 0; entry[1] = 0; entry[2] = 0; entry[3] = 0;
    entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8); entry.writeUInt32LE(22, 12);
    const icoPath = path.join(ROOT, 'icon.ico');
    fs.writeFileSync(icoPath, Buffer.concat([header, entry, png]));

    const { rcedit } = require('rcedit');
    await rcedit(EXE_OUT, {
      icon: icoPath,
      'version-string': {
        FileDescription: '资料查阅器',
        ProductName: '资料查阅器',
        CompanyName: '',
        LegalCopyright: ''
      },
      'file-version': '1.0.0.0',
      'product-version': '1.0.0.0'
    });
    log('  图标与版本信息已写入');
  } catch (e) {
    log('  跳过（' + e.message + '）');
  }

  const size = (function du(p) {
    let t = 0;
    for (const n of fs.readdirSync(p)) {
      const f = path.join(p, n);
      const st = fs.lstatSync(f);
      t += st.isDirectory() ? du(f) : st.size;
    }
    return t;
  })(APP);

  log('');
  log('完成');
  log('  可执行文件： ' + EXE_OUT);
  log('  程序目录：   ' + APP + '  (' + (size / 1024 / 1024).toFixed(0) + ' MB)');
  log('  书库目录：   ' + path.join(APP, 'books'));
  log('  数据目录：   ' + path.join(APP, 'data'));
}

main().catch((e) => { console.error("打包失败:", e.message); process.exit(1); });
