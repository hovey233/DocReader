'use strict';
const { app, BrowserWindow, ipcMain, dialog, Tray, Menu, screen, nativeImage, globalShortcut, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const { Epub } = require('./lib/epub');
const { makeIcon } = require('./lib/icon');

const ROOT = __dirname;

/**
 * 便携版（DocReader/App/DocView.exe）下 app.isPackaged 为 true，
 * 此时 data / books 放在 exe 同级目录，方便整个文件夹搬走；
 * 开发态（electron .）则放在源码目录自己这里。
 */
const BASE = app.isPackaged ? path.dirname(app.getPath('exe')) : ROOT;
const DATA_DIR = path.join(BASE, 'data');
const BOOKS_DIR = path.join(BASE, 'books');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const META_FILE = path.join(DATA_DIR, 'books.json');

const SIZE_PRESETS = {
  small: { width: 380, height: 520 },
  mid: { width: 460, height: 660 },
  large: { width: 620, height: 820 }
};

// 窗口底色要跟主题一致，否则启动瞬间会闪一下白
const THEME_BG = { light: '#f6f7f9', sepia: '#efe6d3', dark: '#14181e' };

let win = null;
// 是否允许「鼠标停留 2 秒把自己唤回来」。用户手动藏（Esc / 托盘 / 关闭）时置 false
let autoWake = true;
let tray = null;
let book = null;
let bookPath = '';
let quitting = false;
let boundsTimer = null;

const DEFAULT_STATE = {
  theme: 'dark',        // 首次运行默认深色
  fontSize: 16,
  pin: false,           // 默认不置顶，需要时再手动开
  bounds: null,
  size: 'mid',
  immersive: false,     // 沉浸模式：鼠标移开自动收起工具栏
  hoverHide: false,     // 鼠标移出窗口 → 整个窗口隐藏，移回来再出现
  lastBook: '',
  pos: {},     // filePath -> { chapter, scroll }
  readTime: {} // filePath -> { total, last, days: { 'YYYY-MM-DD': seconds } }
};

let state = JSON.parse(JSON.stringify(DEFAULT_STATE));
let meta = {};

/* ---------------- 持久化 ---------------- */
function ensureDirs() {
  for (const d of [DATA_DIR, BOOKS_DIR]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (e) { /* 忽略 */ }
  }
}

function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && typeof s === 'object') state = Object.assign(JSON.parse(JSON.stringify(DEFAULT_STATE)), s);
  } catch (e) { /* 首次运行 */ }
  if (!state.pos || typeof state.pos !== 'object') state.pos = {};
  if (!state.readTime || typeof state.readTime !== 'object') state.readTime = {};
  for (const p of Object.keys(state.readTime)) ensureRt(p);
  try {
    meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8')) || {};
  } catch (e) { meta = {}; }
}

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) { /* 只读环境忽略 */ }
}

function saveMeta() {
  try {
    fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 2), 'utf8');
  } catch (e) { /* 忽略 */ }
}

/* ---------------- 阅读时长 ----------------
 * 结构：state.readTime[文件路径] = { total: 累计秒, last: 最后阅读时间戳, days: { 'YYYY-MM-DD': 当日秒 } }
 * 渲染层每 5 秒用 send 上报一次增量（不等待回包），主进程攒着延迟落盘，
 * 避免每秒写一次 state.json。
 */
const RT_KEEP_DAYS = 120;      // 按天明细只留 120 天
let rtSaveTimer = null;

function dayKey(ts) {
  const d = ts ? new Date(ts) : new Date();
  const z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}

function ensureRt(p) {
  let r = state.readTime[p];
  if (!r || typeof r !== 'object') r = state.readTime[p] = {};
  if (typeof r.total !== 'number' || !isFinite(r.total) || r.total < 0) r.total = 0;
  if (typeof r.last !== 'number') r.last = 0;
  if (!r.days || typeof r.days !== 'object') r.days = {};
  return r;
}

/** 清掉过老的按天明细，避免文件无限膨胀 */
function pruneDays(r) {
  const keys = Object.keys(r.days || {}).sort();
  if (keys.length <= RT_KEEP_DAYS) return;
  for (const k of keys.slice(0, keys.length - RT_KEEP_DAYS)) delete r.days[k];
}

function scheduleSave(delay) {
  if (rtSaveTimer) clearTimeout(rtSaveTimer);
  rtSaveTimer = setTimeout(() => { rtSaveTimer = null; saveState(); }, delay || 8000);
}

function flushSave() {
  if (rtSaveTimer) { clearTimeout(rtSaveTimer); rtSaveTimer = null; }
  saveState();
}

/** 累加一次阅读秒数，返回该书的累计值 */
function addReadTime(p, seconds) {
  if (typeof p !== 'string' || !p) return null;
  let sec = Number(seconds);
  if (!isFinite(sec) || sec <= 0) return null;
  sec = Math.min(sec, 3600);   // 单次最多记 1 小时，防异常大数
  const r = ensureRt(p);
  const day = dayKey();
  r.total += sec;
  r.last = Date.now();
  r.days[day] = (r.days[day] || 0) + sec;
  pruneDays(r);
  scheduleSave();
  return { path: p, total: r.total, today: r.days[day] || 0 };
}

function readTimeOf(p) {
  const r = state.readTime[p];
  if (!r) return { total: 0, today: 0, last: 0 };
  return {
    total: r.total || 0,
    today: (r.days && r.days[dayKey()]) || 0,
    last: r.last || 0
  };
}

/* ---------------- 书库 ---------------- */
function listBooks() {
  let files = [];
  try {
    files = fs.readdirSync(BOOKS_DIR).filter(f => /\.epub$/i.test(f));
  } catch (e) { files = []; }

  let metaDirty = false;
  const out = files.map(f => {
    const p = path.join(BOOKS_DIR, f);
    let st = null;
    try { st = fs.statSync(p); } catch (e) { /* 忽略 */ }
    let m = meta[p];
    if (!m) {
      // 首次见到这本书：读一次 epub 元数据（只读 OPF，不解析正文）
      const r = Epub.readMeta(p);
      if (r) { m = meta[p] = r; metaDirty = true; }
      else m = {};
    }
    return {
      path: p,
      file: f,
      size: st ? st.size : 0,
      mtime: st ? st.mtimeMs : 0,
      title: m.title || f.replace(/\.epub$/i, ''),
      author: m.author || '',
      count: m.count || 0,
      progress: state.pos[p] ? 1 : 0,
      readSec: (state.readTime[p] && state.readTime[p].total) || 0
    };
  });
  if (metaDirty) saveMeta();
  // 最近打开过的排前面
  out.sort((a, b) => {
    if (a.path === state.lastBook) return -1;
    if (b.path === state.lastBook) return 1;
    return b.mtime - a.mtime;
  });
  return out;
}

function openBookFile(file) {
  try {
    const b = new Epub(file);
    const info = b.info();
    book = b;
    bookPath = file;
    state.lastBook = file;
    meta[file] = { title: info.title, author: info.author, count: info.count, chars: info.chars };
    saveMeta();
    saveState();
    return { ok: true, info, pos: state.pos[file] || null, rt: readTimeOf(file) };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

/* ---------------- 窗口 ---------------- */
function createWindow() {
  const preset = SIZE_PRESETS[state.size] || SIZE_PRESETS.mid;
  const b = state.bounds || {};
  let x = b.x, y = b.y;
  if (typeof x !== 'number' || typeof y !== 'number') {
    // 默认贴屏幕右侧中部
    const area = screen.getPrimaryDisplay().workAreaSize;
    x = Math.max(40, area.width - preset.width - 60);
    y = Math.max(40, Math.round((area.height - preset.height) / 2));
  }

  win = new BrowserWindow({
    width: b.width || preset.width,
    height: b.height || preset.height,
    x: Math.round(x),
    y: Math.round(y),
    minWidth: 300,
    minHeight: 320,
    frame: false,
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: !!state.pin,
    skipTaskbar: false,
    title: '资料查阅器',
    backgroundColor: THEME_BG[state.theme] || THEME_BG.dark,
    icon: nativeImage.createFromBuffer(makeIcon(64)),
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      // 窗口被别的程序遮挡时，Chromium 默认会暂停动画/计时器，
      // 会导致抽屉滑入卡住、进度条不刷新，这里关掉节流。
      backgroundThrottling: false
    }
  });

  if (state.pin) win.setAlwaysOnTop(true, 'floating');
  win.loadFile(path.join(ROOT, 'renderer', 'index.html'));

  // 窗口的可见 / 焦点状态得由主进程告诉渲染层：
  // win.hide() 之后页面的 visibilityState 和 document.hasFocus() 都还是 true，
  // 光靠渲染层判断会把「藏起来的窗口」也算成正在阅读。
  const pushWinState = () => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('cmd', 'winState', {
      visible: win.isVisible() && !win.isMinimized(),
      focused: win.isFocused()
    });
  };
  for (const ev of ['show', 'hide', 'focus', 'blur', 'minimize', 'restore']) {
    win.on(ev, pushWinState);
  }
  win.webContents.on('did-finish-load', pushWinState);

  win.once('ready-to-show', () => {
    win.show();
    if (process.argv.includes('--devtools')) win.webContents.openDevTools({ mode: 'detach' });
  });

  // 窗口还没真正显示时 getBounds() 给的是默认尺寸，这时算"上膛"会误判，
  // 所以等真正显示出来再按真实位置重算一次。
  win.on('show', () => { armed = cursorInside(); });

  const rememberBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!win || win.isDestroyed() || win.isMinimized()) return;
      const r = win.getBounds();
      state.bounds = r;
      state.size = 'custom';
      saveState();
    }, 600);
  };
  win.on('moved', rememberBounds);
  win.on('resized', rememberBounds);

  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    autoWake = false;   // 用户主动关掉：不要被鼠标碰一下就弹回来
    win.hide();
    if (tray) {
      try { tray.displayBalloon && tray.displayBalloon({ title: '资料查阅器', content: '已收起到托盘，点图标可重新打开。' }); } catch (err) { /* 忽略 */ }
    }
  });

  win.on('closed', () => { win = null; });
}

function showWindow(focus) {
  if (!win) { createWindow(); return; }
  autoWake = true;
  // 重新显示时：光标本来就不在窗口上的话，先别因为"鼠标在外"又立刻藏回去
  armed = cursorInside();
  if (win.isMinimized()) win.restore();
  // 鼠标唤回时不抢焦点，免得打断你正在打字的地方
  if (focus === false) win.showInactive();
  else { win.show(); win.focus(); }
}

function cursorInside() {
  if (!win || win.isDestroyed()) return false;
  try {
    const b = win.getBounds();
    const p = screen.getCursorScreenPoint();
    return p.x >= b.x && p.x <= b.x + b.width &&
           p.y >= b.y && p.y <= b.y + b.height;
  } catch (e) { return false; }
}

function toggleWindow() {
  if (!win) { createWindow(); return; }
  if (win.isVisible() && win.isFocused()) { autoWake = false; win.hide(); }
  else showWindow();
}

/* 快捷键 Alt+D：纯手动显隐，判定只看「窗口现在是不是开着」，跟鼠标在哪无关。
 * 藏起来时顺手关掉 autoWake —— 否则鼠标挪到那块区域停 2 秒又会自己弹出来。
 */
function hotkeyToggle() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isVisible() && !win.isMinimized()) {
    autoWake = false;      // 手动藏：鼠标晃过去也不弹
    insideSince = 0;
    win.hide();
  } else {
    showWindow();          // 会重置 autoWake / armed，恢复正常的移开即藏
  }
}

/* ---------------- 移开隐藏整窗 ----------------
 * 窗口藏起来之后就没界面能感知鼠标了，所以这里在主进程常驻轮询全局光标：
 *   光标一离开窗口矩形（60ms 内）→ 立刻藏
 *   光标回到窗口矩形内、并连续停留 2s → 显（不抢焦点）
 * 用 autoWake 区分「自己藏的」和「用户手动藏的」：手动藏（Esc / 托盘 / 关闭按钮）
 * 会把 autoWake 关掉，鼠标怎么晃都不会弹出来，直到你从托盘或快捷键把窗口叫回来。
 * 另有 armed：鼠标还从没进过窗口时不上膛，窗口就正常显示着，不会被"你在别处"藏掉。
 */
let hoverWatch = null;
let insideSince = 0;
let armed = false;

const HOVER_POLL_MS = 60;     // 轮询间隔，越小越"即时"
const HOVER_DWELL_MS = 2000;  // 移回来后要停留多久才重新出现

function startHoverWatch() {
  stopHoverWatch();
  if (!state.hoverHide) return;
  // 窗口已经显示着才按光标位置判断；还没显示就先不上膛，等 'show' 时再算
  armed = (win && win.isVisible()) ? cursorInside() : false;
  hoverWatch = setInterval(tickHoverWatch, HOVER_POLL_MS);
}

function tickHoverWatch() {
  if (!state.hoverHide || !win || win.isDestroyed()) { stopHoverWatch(); return; }

  let b, p;
  try {
    b = win.getBounds();
    p = screen.getCursorScreenPoint();
  } catch (e) { return; }

  const inside = p.x >= b.x && p.x <= b.x + b.width &&
                 p.y >= b.y && p.y <= b.y + b.height;

  if (win.isMinimized()) { insideSince = 0; return; }

  if (win.isVisible()) {
    insideSince = 0;
    if (inside) { armed = true; return; }
    if (!armed) return;      // 鼠标还没进过窗口：保持显示，别凭空藏掉
    // 一移开就藏，不留缓冲
    win.hide();
    return;
  }

  // 窗口已隐藏：只有「可自动唤回」且光标停够 2 秒才出现
  if (!autoWake || !inside) { insideSince = 0; return; }
  const now = Date.now();
  if (!insideSince) { insideSince = now; return; }
  if (now - insideSince < HOVER_DWELL_MS) return;

  insideSince = 0;
  showWindow(false);
  if (win) win.webContents.send('cmd', 'hoverShow');
}

function stopHoverWatch() {
  if (hoverWatch) { clearInterval(hoverWatch); hoverWatch = null; }
  insideSince = 0;
}

/* ---------------- 全局快捷键 ---------------- */
// 手动显隐：Alt+D（被占用时退回 Ctrl+Alt+D）。判定只看窗口开没开，不看鼠标。
let hideAccel = 'Alt+D';

function accelLabel() {
  return String(hideAccel || '').replace('Control+', 'Ctrl+') || '快捷键被占用';
}

function registerHotkeys() {
  hideAccel = '';
  // Alt+D 优先；被别的软件占用时退回 Ctrl+Alt+D
  for (const acc of ['Alt+D', 'Control+Alt+D']) {
    try {
      if (globalShortcut.register(acc, hotkeyToggle)) { hideAccel = acc; break; }
    } catch (e) { /* 试下一个 */ }
  }
  try { globalShortcut.register('Control+Alt+B', () => toggleWindow()); } catch (e) { /* 忽略 */ }
  refreshTray();
}

/* ---------------- 托盘 ---------------- */
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: '显示 / 隐藏（' + accelLabel() + '）', click: hotkeyToggle },
    { type: 'separator' },
    { label: '上一章', click: () => win && win.webContents.send('cmd', 'prev') },
    { label: '下一章', click: () => win && win.webContents.send('cmd', 'next') },
    { label: '目录', click: () => { showWindow(); win && win.webContents.send('cmd', 'toc'); } },
    { type: 'separator' },
    {
      label: '始终置顶',
      type: 'checkbox',
      checked: !!state.pin,
      click: (mi) => { state.pin = !!mi.checked; applyPin(); saveState(); refreshTray(); }
    },
    {
      label: '深色模式',
      type: 'checkbox',
      checked: state.theme === 'dark',
      click: (mi) => { setTheme(mi.checked ? 'dark' : 'light'); }
    },
    {
      label: '移开自动隐藏工具栏',
      type: 'checkbox',
      checked: !!state.immersive,
      click: (mi) => {
        state.immersive = !!mi.checked;
        saveState();
        refreshTray();
        if (win) win.webContents.send('cmd', 'immSync');
      }
    },
    {
      label: '移开自动隐藏窗口',
      type: 'checkbox',
      checked: !!state.hoverHide,
      click: (mi) => {
        state.hoverHide = !!mi.checked;
        if (state.hoverHide) startHoverWatch(); else stopHoverWatch();
        saveState();
        refreshTray();
        if (win) win.webContents.send('cmd', 'hoverSync');
      }
    },
    { type: 'separator' },
    { label: '打开书籍…', click: pickAndOpen },
    { label: '打开书库文件夹', click: () => shell.openPath(BOOKS_DIR) },
    { label: '打开数据文件夹', click: () => shell.openPath(DATA_DIR) },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } }
  ]);
}

function refreshTray() {
  if (tray) { try { tray.setContextMenu(buildTrayMenu()); } catch (e) { /* 忽略 */ } }
}

/** 主题切换：改状态 → 改窗口底色 → 通知渲染层 → 刷托盘勾选 */
function setTheme(t) {
  state.theme = (t === 'sepia' || t === 'light' || t === 'dark') ? t : 'dark';
  if (win) {
    win.setBackgroundColor(THEME_BG[state.theme] || THEME_BG.dark);
    win.webContents.send('cmd', 'themeSync');
  }
  saveState();
  refreshTray();
}

function applyPin() {
  if (win) win.setAlwaysOnTop(!!state.pin, 'floating');
}

function createTray() {
  const img = nativeImage.createFromBuffer(makeIcon(32));
  tray = new Tray(img);
  tray.setToolTip('资料查阅器 — 双击显示/隐藏');
  tray.setContextMenu(buildTrayMenu());
  tray.on('double-click', showWindow);
  tray.on('click', toggleWindow);
}

async function pickAndOpen() {
  const r = await dialog.showOpenDialog(win || undefined, {
    title: '选择 epub 文件',
    properties: ['openFile'],
    filters: [{ name: '电子书', extensions: ['epub'] }]
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
  const res = openBookFile(r.filePaths[0]);
  if (res.ok && win) { showWindow(); win.webContents.send('cmd', 'reload'); }
  return res;
}

/* ---------------- IPC ---------------- */
function registerIpc() {
  // 渲染层第一帧前同步取主题，避免闪白（用 sendSync 是刻意的）
  ipcMain.on('theme:get', (e) => { e.returnValue = state.theme; });

  ipcMain.handle('books:list', () => ({ books: listBooks(), dir: BOOKS_DIR }));

  ipcMain.handle('book:open', (e, file) => {
    if (typeof file !== 'string' || !fs.existsSync(file)) return { ok: false, error: '文件不存在' };
    return openBookFile(file);
  });

  ipcMain.handle('book:pick', () => pickAndOpen());

  ipcMain.handle('book:chapter', (e, i) => {
    if (!book) return { ok: false, error: '尚未打开书籍' };
    const idx = Math.max(0, Math.min(book.chapters.length - 1, i | 0));
    const c = book.chapter(idx);
    if (!c) return { ok: false, error: '章节读取失败' };
    return { ok: true, chapter: c, total: book.chapters.length };
  });

  ipcMain.handle('book:current', () => {
    if (!book) return { ok: false };
    return { ok: true, info: book.info(), pos: state.pos[bookPath] || null, rt: readTimeOf(bookPath) };
  });

  // 阅读时长：渲染层用 send 上报增量（不等回包），每秒最多一次、实际 5 秒一批
  ipcMain.on('rt:add', (e, payload) => {
    if (!payload || typeof payload !== 'object') return;
    addReadTime(payload.path, payload.seconds);
  });

  ipcMain.handle('rt:all', () => {
    const today = dayKey();
    const items = Object.keys(state.readTime).map((p) => {
      const r = state.readTime[p] || {};
      const m = meta[p] || {};
      let exists = true;
      try { exists = fs.existsSync(p); } catch (e) { exists = false; }
      return {
        path: p,
        title: m.title || path.basename(p).replace(/\.epub$/i, ''),
        author: m.author || '',
        total: r.total || 0,
        today: (r.days && r.days[today]) || 0,
        last: r.last || 0,
        exists
      };
    }).filter((x) => x.total >= 1);
    items.sort((a, b) => b.total - a.total);
    return {
      items,
      today,
      totalAll: items.reduce((s, x) => s + x.total, 0),
      todayAll: items.reduce((s, x) => s + x.today, 0)
    };
  });

  ipcMain.handle('rt:clear', () => {
    state.readTime = {};
    flushSave();
    return true;
  });

  ipcMain.handle('state:get', () => ({
    theme: state.theme,
    fontSize: state.fontSize,
    pin: state.pin,
    size: state.size,
    immersive: !!state.immersive,
    hoverHide: !!state.hoverHide,
    lastBook: state.lastBook
  }));

  ipcMain.handle('state:set', (e, patch) => {
    if (!patch || typeof patch !== 'object') return state;
    if (typeof patch.theme === 'string') setTheme(patch.theme);
    if (typeof patch.fontSize === 'number') state.fontSize = Math.max(12, Math.min(28, patch.fontSize));
    if (typeof patch.pin === 'boolean') {
      state.pin = patch.pin;
      applyPin();
      refreshTray();
    }
    if (typeof patch.immersive === 'boolean') state.immersive = patch.immersive;
    if (typeof patch.hoverHide === 'boolean') {
      state.hoverHide = patch.hoverHide;
      if (state.hoverHide) startHoverWatch(); else stopHoverWatch();
    }
    if (typeof patch.size === 'string') {
      state.size = patch.size;
      if (win && SIZE_PRESETS[patch.size]) {
        const p = SIZE_PRESETS[patch.size];
        const cur = win.getBounds();
        win.setBounds({ x: cur.x, y: cur.y, width: p.width, height: p.height }, true);
      }
    }
    saveState();
    return { theme: state.theme, fontSize: state.fontSize, pin: state.pin, size: state.size, immersive: !!state.immersive, hoverHide: !!state.hoverHide };
  });

  // 阅读进度：按书存 {chapter, scroll}
  ipcMain.handle('pos:save', (e, payload) => {
    if (!payload || !payload.path) return false;
    state.pos[payload.path] = {
      chapter: payload.chapter | 0,
      scroll: Math.max(0, payload.scroll | 0),
      t: Date.now()
    };
    saveState();
    return true;
  });

  ipcMain.handle('win:min', () => { if (win) win.minimize(); });
  ipcMain.handle('win:hide', () => { autoWake = false; if (win) win.hide(); });
  ipcMain.handle('win:close', () => { quitting = true; app.quit(); });
  ipcMain.handle('win:pin', () => {
    state.pin = !state.pin;
    applyPin();
    saveState();
    refreshTray();
    return state.pin;
  });
  ipcMain.handle('win:sizeGet', () => {
    if (!win) return null;
    return win.getBounds();
  });
  ipcMain.handle('app:paths', () => ({ books: BOOKS_DIR, data: DATA_DIR }));

  ipcMain.handle('shell:openBooks', () => shell.openPath(BOOKS_DIR));
}

/* ---------------- 启动 ---------------- */
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());

  app.whenReady().then(() => {
    ensureDirs();
    loadState();
    registerIpc();
    createWindow();
    createTray();
    if (state.hoverHide) startHoverWatch();

    // 全局快捷键：Alt+D 手动显隐（被占用时退回 Ctrl+Alt+D）、Ctrl+Alt+B 唤起
    registerHotkeys();

    // 自动打开上次的书
    if (state.lastBook && fs.existsSync(state.lastBook)) {
      setTimeout(() => {
        const res = openBookFile(state.lastBook);
        if (res.ok && win) win.webContents.send('cmd', 'reload');
      }, 300);
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => { quitting = true; stopHoverWatch(); flushSave(); });
  app.on('will-quit', () => { try { globalShortcut.unregisterAll(); } catch (e) { /* 忽略 */ } });
  app.on('window-all-closed', () => { /* 驻留托盘，不退出 */ });
}
