'use strict';
/* 渲染层：书架 / 正文 / 目录 / 设置 */
(function () {
  const $ = (id) => document.getElementById(id);
  const api = window.api;

  const elStage = $('stage');
  const elShelf = $('shelf');
  const elReader = $('reader');
  const elContent = $('content');
  const elMsg = $('msg');
  const elMsgText = $('msgText');
  const elBookList = $('bookList');
  const elChName = $('chName');
  const elPct = $('pct');
  const elProgFill = $('progFill');
  const elBkName = $('bkName');
  const elToc = $('tocPane');
  const elTocList = $('tocList');
  const elSet = $('setPane');
  const elStat = $('statPane');
  const elShade = $('shade');
  const elToast = $('toast');
  const elRt = $('rtTime');

  let info = null;        // 当前书 info
  let curChapter = 0;
  let curPath = '';
  let fontSize = 16;
  let currentTheme = 'dark';
  let immersive = false;   // 沉浸模式：鼠标移开自动收起工具栏
  let hoverHide = false;   // 隐身模式：鼠标移出窗口就把整个窗口藏起来
  let immTimer = null;
  let saveTimer = null;
  let toastTimer = null;

  /* 阅读计时状态 */
  let rtBase = 0;          // 打开这本书时已有的累计秒数
  let rtSession = 0;       // 本次打开后累计的秒数
  let rtPending = 0;       // 还没上报给主进程的秒数
  let rtPath = '';         // 正在计时的书
  let rtTickAt = 0;        // 上一次 tick 的时间戳
  let rtTimer = null;
  let lastAct = Date.now();// 最后一次操作时间（判断人还在不在）
  let winVisible = true;   // 由主进程推送：窗口是否真的显示着
  let winFocused = false;  // 由主进程推送：窗口是否有焦点
  let cursorIn = false;    // 鼠标是否在窗口里（无焦点也能算在读）
  const RT_TICK_MS = 1000;
  const RT_FLUSH_SEC = 5;  // 每攒够 5 秒上报一次
  const RT_IDLE_MS = 5 * 60 * 1000;  // 5 分钟没任何操作就算离开了，不计时

  /* ---------- 小工具 ---------- */
  function toast(msg) {
    elToast.textContent = msg;
    elToast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast.classList.remove('show'), 2200);
  }

  function showPage(which) {
    elShelf.classList.toggle('hide', which !== 'shelf');
    elReader.classList.toggle('hide', which !== 'reader');
    elMsg.classList.toggle('hide', which !== 'msg');
    // 非阅读状态不显示百分比、进度条和阅读时长
    const reading = which === 'reader';
    elPct.style.visibility = reading ? 'visible' : 'hidden';
    elProgFill.style.width = reading ? elProgFill.style.width : '0%';
    elRt.style.visibility = reading ? 'visible' : 'hidden';
    if (which === 'shelf') elChName.textContent = '书库';
    if (which === 'msg') elChName.textContent = '';
    // 离开正文页就停表（顺手把零头落下去）
    if (!reading && rtPath) rtStop();
  }

  function showMsg(text, btnText, act) {
    elMsgText.textContent = text;
    const b = $('msgBtn');
    b.textContent = btnText || '打开一本 epub';
    b.dataset.act = act || 'pick';   // pick = 选文件；shelf = 回书库
    showPage('msg');
  }

  /* ---------- 阅读时长 ---------- */
  // 状态栏用短格式：45s / 12m / 1h05
  function fmtShort(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    if (sec < 60) return sec + 's';
    const m = Math.floor(sec / 60);
    if (m < 60) return m + 'm';
    const h = Math.floor(m / 60);
    return h + 'h' + String(m % 60).padStart(2, '0');
  }

  // 统计面板用长格式：45 秒 / 12 分钟 / 1 小时 05 分
  function fmtDur(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    if (sec < 60) return sec + ' 秒';
    const m = Math.round(sec / 60);
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return h + ' 小时' + (mm ? ' ' + mm + ' 分' : '');
  }

  function fmtAgo(t) {
    if (!t) return '';
    const d = Date.now() - t;
    if (d < 60 * 1000) return '刚刚';
    if (d < 3600 * 1000) return Math.floor(d / 60000) + ' 分钟前';
    if (d < 86400 * 1000) return Math.floor(d / 3600000) + ' 小时前';
    const n = Math.floor(d / 86400000);
    if (n === 1) return '昨天';
    if (n < 30) return n + ' 天前';
    const dt = new Date(t);
    return (dt.getMonth() + 1) + '月' + dt.getDate() + '日';
  }

  /** 什么情况下算「在读」：书开着、正文页在显示、窗口真的可见、人还在（窗口有焦点或鼠标在里面）、
   *  且 5 分钟内有操作。窗口的可见/焦点由主进程推送，页面自己的 visibilityState 在
   *  win.hide() 之后不会变，不能用来判断。 */
  function rtActive(now) {
    if (!rtPath || !info) return false;
    if (elReader.classList.contains('hide')) return false;
    if (!winVisible) return false;
    if (!winFocused && !cursorIn) return false;
    if (now - lastAct > RT_IDLE_MS) return false;
    return true;
  }

  function rtPaint() {
    if (!rtPath) { elRt.textContent = '⏱ —'; elRt.classList.remove('live'); return; }
    const sec = rtBase + rtSession;
    elRt.textContent = '⏱ ' + fmtShort(sec);
    elRt.classList.toggle('live', rtTickAt > 0 && rtActive(Date.now()));
  }

  function rtTick() {
    const now = Date.now();
    const dt = rtTickAt ? Math.min((now - rtTickAt) / 1000, 5) : 0;
    rtTickAt = now;
    if (!rtActive(now) || dt <= 0) { rtPaint(); return; }
    rtSession += dt;
    rtPending += dt;
    if (rtPending >= RT_FLUSH_SEC) rtFlush();
    rtPaint();
  }

  /** 把攒下的秒数发给主进程（send 单向，不等回包，关窗前也能发出去） */
  function rtFlush() {
    if (!rtPath || rtPending < 1) return;
    const sec = rtPending;
    rtPending = 0;
    api.rtAdd({ path: rtPath, seconds: sec });
  }

  /** 换书 / 开始计时：先把上一本的零头冲掉 */
  function rtStart(path, baseTotal) {
    rtFlush();          // 上一本没上报的秒数先发出去，别丢
    rtPath = path || '';
    rtBase = Math.max(0, Number(baseTotal) || 0);
    rtSession = 0;
    rtPending = 0;
    rtTickAt = Date.now();
    lastAct = Date.now();
    if (rtTimer) clearInterval(rtTimer);
    rtTimer = setInterval(rtTick, RT_TICK_MS);
    rtPaint();
  }

  function rtStop() {
    rtFlush();
    rtPath = '';
    rtSession = 0;
    rtBase = 0;
    rtTickAt = 0;
    if (rtTimer) { clearInterval(rtTimer); rtTimer = null; }
    rtPaint();
  }

  // 有任何操作就认为人还在（滚轮、键盘、鼠标移动、点击）
  for (const ev of ['mousemove', 'mousedown', 'wheel', 'keydown', 'touchstart']) {
    document.addEventListener(ev, () => { lastAct = Date.now(); }, { passive: true });
  }

  // 窗口藏起来 / 切到别的程序时把零头落下来，避免丢最后几秒
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { rtFlush(); rtPaint(); }
    else { lastAct = Date.now(); rtTickAt = Date.now(); }
  });
  window.addEventListener('blur', () => { rtFlush(); rtPaint(); });
  window.addEventListener('focus', () => { lastAct = Date.now(); rtTickAt = Date.now(); });
  window.addEventListener('beforeunload', rtFlush);
  // 鼠标在窗口里也算在读（悬浮唤回时窗口没有焦点，不能只认焦点）
  document.addEventListener('mouseenter', () => { cursorIn = true; lastAct = Date.now(); });
  document.addEventListener('mouseleave', () => { cursorIn = false; });

  /* ---------- 阅读统计面板 ---------- */
  async function renderStat() {
    const r = (await api.rtAll()) || { items: [], totalAll: 0, todayAll: 0 };
    const items = r.items || [];
    $('statAll').textContent = fmtShort(r.totalAll);
    $('statToday').textContent = fmtShort(r.todayAll);
    $('statBooks').textContent = String(items.length);

    const box = $('statList');
    box.innerHTML = '';
    if (!items.length) {
      box.innerHTML = '<div class="st-empty">还没有阅读记录。<br>读一会儿再回来看。</div>';
      return;
    }
    const max = items.reduce((a, b) => Math.max(a, b.total), 1);
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const sub = [];
      if (it.today >= 1) sub.push('今天 ' + fmtDur(it.today));
      if (it.last) sub.push(fmtAgo(it.last));
      if (it.exists === false) sub.push('文件已不在');

      const d = document.createElement('div');
      d.className = 'st-row' + (it.path === curPath ? ' cur' : '');
      d.innerHTML =
        '<div class="st-top">' +
          '<span class="st-t" title="' + esc(it.title) + '">' + esc(it.title) + '</span>' +
          '<span class="st-v">' + fmtDur(it.total) + '</span>' +
        '</div>' +
        '<div class="st-bar"><i style="width:' +
          Math.max(2, Math.round((it.total / max) * 100)) + '%"></i></div>' +
        (sub.length ? '<div class="st-s">' + esc(sub.join(' · ')) + '</div>' : '');
      frag.appendChild(d);
    }
    box.appendChild(frag);
  }

  async function openStat() {
    elStat.classList.add('open');
    elToc.classList.remove('open');
    elSet.classList.remove('open');
    elShade.classList.remove('hide');
    await renderStat();
  }

  /* ---------- 主题 / 字号 ---------- */
  function applyTheme(t) {
    if (t !== 'light' && t !== 'sepia' && t !== 'dark') t = 'dark';
    document.documentElement.setAttribute('data-theme', t);
    for (const b of document.querySelectorAll('#segTheme button')) {
      b.classList.toggle('on', b.dataset.theme === t);
    }
    // 标题栏按钮：深色时显示太阳（点了回浅色），否则显示月亮
    const btn = $('btnTheme');
    btn.textContent = t === 'dark' ? '☀' : '🌙';
    btn.title = t === 'dark' ? '切换到浅色（D）' : '切换到深色（D）';
    btn.classList.toggle('on', t === 'dark');
    currentTheme = t;
  }

  async function toggleTheme() {
    const next = currentTheme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    await api.setState({ theme: next });
  }

  function applyFont(n) {
    fontSize = Math.max(12, Math.min(28, n | 0));
    elContent.style.fontSize = fontSize + 'px';
    $('fVal').textContent = fontSize;
  }

  function applyPin(pin) {
    $('btnPin').classList.toggle('on', !!pin);
    $('pinOn').classList.toggle('on', !!pin);
    $('pinOff').classList.toggle('on', !pin);
  }

  /* ---------- 沉浸模式 ---------- */
  function drawerOpen() {
    return elToc.classList.contains('open') || elSet.classList.contains('open') ||
           elStat.classList.contains('open');
  }

  function chromeHide() {
    immTimer = null;
    if (!immersive || drawerOpen()) return;
    document.body.classList.add('chrome-off');
  }

  function chromeShow() {
    if (immTimer) { clearTimeout(immTimer); immTimer = null; }
    document.body.classList.remove('chrome-off');
  }

  function applyImmersive(on) {
    immersive = !!on;
    $('btnImm').classList.toggle('on', immersive);
    $('immOn').classList.toggle('on', immersive);
    $('immOff').classList.toggle('on', !immersive);
    if (!immersive) chromeShow();
  }

  async function toggleImmersive() {
    applyImmersive(!immersive);
    toast(immersive ? '收工具栏：已开' : '收工具栏：已关');
    await api.setState({ immersive });
  }

  /* ---------- 隐身模式：移开就整窗隐藏 ---------- */
  function applyHoverHide(on) {
    hoverHide = !!on;
    $('btnHover').classList.toggle('on', hoverHide);
    $('hbOn').classList.toggle('on', hoverHide);
    $('hbOff').classList.toggle('on', !hoverHide);
  }

  async function toggleHoverHide() {
    applyHoverHide(!hoverHide);
    toast(hoverHide ? '整窗隐藏：已开' : '整窗隐藏：已关');
    await api.setState({ hoverHide });
  }

  // 鼠标移出窗口 → 稍等再收工具栏；移回来立刻展开（留一点延迟，避免擦边就闪）
  // 整窗隐藏由主进程轮询光标判断，这里不用管
  document.addEventListener('mouseleave', () => {
    if (!immersive || hoverHide) return;
    if (immTimer) clearTimeout(immTimer);
    immTimer = setTimeout(chromeHide, 450);
  });

  document.addEventListener('mouseenter', chromeShow);
  window.addEventListener('blur', () => {
    if (immersive && !hoverHide) { if (immTimer) clearTimeout(immTimer); chromeHide(); }
  });

  /* ---------- 书架 ---------- */
  async function loadShelf() {
    const r = await api.listBooks();
    const books = r.books || [];
    elBookList.innerHTML = '';
    if (!books.length) {
      $('shelfSum').textContent = '';
      showMsg('书库是空的 —— 点下面的按钮选一个 epub，或把文件丢进 books 文件夹。', '打开一本 epub');
      return;
    }
    let sum = 0;
    for (const b of books) {
      sum += b.readSec || 0;
      const d = document.createElement('div');
      d.className = 'bk';
      const first = (b.title || b.file || '?').trim().charAt(0) || '书';
      d.innerHTML =
        '<div class="bk-cover">' + esc(first) + '</div>' +
        '<div class="bk-main">' +
          '<div class="bk-t">' + esc(b.title || b.file) + '</div>' +
          '<div class="bk-s">' + esc(b.author || '未知作者') +
            (b.count ? ' · ' + b.count + ' 章' : '') +
            ' · ' + (b.size / 1024 / 1024).toFixed(1) + ' MB' +
            (b.readSec >= 60 ? ' · 已读 ' + fmtShort(b.readSec) : '') + '</div>' +
        '</div>' +
        (b.progress ? '<span class="bk-badge">在读</span>' : '');
      d.addEventListener('click', () => openByPath(b.path));
      elBookList.appendChild(d);
    }
    $('shelfSum').textContent = sum >= 60 ? '累计 ' + fmtShort(sum) : '';
    showPage('shelf');
    elChName.textContent = '书库 · ' + books.length + ' 本';
  }

 function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  /* ---------- 打开 ---------- */
  async function openByPath(p) {
    const r = await api.openBook(p);
    if (!r.ok) {
      toast('打开失败：' + (r.error || '未知错误'));
      showMsg('这本打不开：' + (r.error || '未知错误'), '换一本试试');
      return;
    }
    enterBook(r.info, r.pos, r.rt);
  }

  async function openByPick() {
    const r = await api.pickBook();
    if (r && r.ok) enterBook(r.info, r.pos, r.rt);
    else if (r && r.canceled) { /* 用户取消 */ }
    else if (r && r.error) toast('打开失败：' + r.error);
  }

  async function enterBook(i, pos, rt) {
    info = i;
    curPath = i.file;
    elBkName.textContent = i.title || i.name || '资料查阅器';
    buildToc();

    let ch = pos && typeof pos.chapter === 'number' ? pos.chapter : 0;
    let sc = pos && typeof pos.scroll === 'number' ? pos.scroll : 0;
    if (ch < 0 || ch >= i.count) ch = 0;

    const ok = await loadChapter(ch, sc);
    if (!ok) return;
    closeDrawers();
    showPage('reader');
    rtStart(curPath, rt && rt.total);   // 开始给这本书计时

    if (pos && (pos.chapter > 0 || pos.scroll > 0)) {
      toast('已回到上次位置 · 第 ' + (ch + 1) + ' 章');
    }
  }

  /* ---------- 章节渲染 ---------- */
  async function loadChapter(i, scroll) {
    const r = await api.chapter(i);
    if (!r.ok) {
      showMsg('章节读取失败：' + (r.error || ''), '返回书架', 'shelf');
      return false;
    }
    curChapter = i;
    const c = r.chapter;
    elContent.innerHTML = cleanHtml(c.html);
    elChName.textContent = (i + 1) + '/' + r.total + '  ' + (c.title || '');
    elReader.scrollTop = 0;

    // 更新目录高亮
    for (const n of elTocList.children) {
      n.classList.toggle('cur', Number(n.dataset.i) === i);
    }
    const cur = elTocList.querySelector('.toc-i.cur');
    if (cur && cur.scrollIntoView) {
      try { cur.scrollIntoView({ block: 'nearest' }); } catch (e) { /* 忽略 */ }
    }

    if (scroll > 0) {
      restoreScroll(scroll);
    } else {
      // 刚插入内容时布局未完成，scrollHeight 还等于 clientHeight，直接算会误判 100%
      requestAnimationFrame(() => requestAnimationFrame(updateProgress));
    }
    return true;
  }

  /**
   * 恢复滚动位置。章节刚插入时布局还没稳定（字体、图片未就位），
   * 直接赋值会被 scrollHeight 截断，所以要在若干帧内反复校正。
   */
  function restoreScroll(target) {
    let tries = 0;
    const apply = () => {
      const max = Math.max(0, elReader.scrollHeight - elReader.clientHeight);
      elReader.scrollTop = Math.min(target, max);
      updateProgress();
      if (tries++ < 10 && Math.abs(elReader.scrollTop - target) > 6) {
        setTimeout(apply, 70);
      }
    };
    requestAnimationFrame(() => requestAnimationFrame(apply));
  }

  /** 清洗 epub 章节 HTML：去脚本、去内联样式、图片限宽 */
  function cleanHtml(raw) {
    let doc;
    try {
      doc = new DOMParser().parseFromString(raw, 'text/html');
    } catch (e) {
      return '<p>本章内容无法解析。</p>';
    }
    doc.querySelectorAll('script,style,link,base,meta,iframe,object,embed,noscript').forEach((n) => n.remove());
    const body = doc.body;
    if (!body) return '<p>本章没有正文。</p>';

    const all = body.querySelectorAll('*');
    // 除了内联样式，还要去掉 color/text 这类老式标签属性，
    // 否则书里写死的黑字在深色背景上会看不见
    const DROP = /^(style|class|id|bgcolor|background|color|text|link|vlink|alink|width|height|border|cellpadding|cellspacing|face|size)$/i;
    for (const el of all) {
      for (const a of Array.from(el.attributes)) {
        const n = a.name.toLowerCase();
        if (n.startsWith('on') || DROP.test(n)) {
          el.removeAttribute(a.name);
        }
      }
      const tag = el.tagName.toLowerCase();
      if (tag === 'img') {
        el.setAttribute('alt', el.getAttribute('alt') || '');
      }
      if (tag === 'a') {
        el.removeAttribute('href');
      }
    }
    // 纯空白段落转成一个空格占位，避免行高塌陷
    for (const p of body.querySelectorAll('p,div')) {
      if (!p.children.length && !p.textContent.trim()) {
        p.textContent = '\u00a0';
      }
    }
    return body.innerHTML || '<p>本章没有正文。</p>';
  }

  /* ---------- 目录 ---------- */
  function buildToc() {
    elTocList.innerHTML = '';
    if (!info) return;
    const frag = document.createDocumentFragment();
    info.chapters.forEach((c) => {
      const d = document.createElement('div');
      d.className = 'toc-i' + (c.i === curChapter ? ' cur' : '');
      d.dataset.i = c.i;
      d.textContent = c.title;
      d.title = c.title;
      d.addEventListener('click', () => {
        savePosNow();
        loadChapter(c.i, 0);
        closeDrawers();
      });
      frag.appendChild(d);
    });
    elTocList.appendChild(frag);
  }

  /* ---------- 进度 ---------- */
  function calcPct() {
    const max = elReader.scrollHeight - elReader.clientHeight;
    if (max <= 0) return 100;
    return Math.max(0, Math.min(100, Math.round((elReader.scrollTop / max) * 100)));
  }

  function updateProgress() {
    const p = calcPct();
    elPct.textContent = p + '%';
    elProgFill.style.width = p + '%';
  }

  function savePosNow() {
    if (!curPath || !info) return;
    api.savePos({ path: curPath, chapter: curChapter, scroll: elReader.scrollTop });
  }

  function savePosDebounced() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(savePosNow, 500);
  }

  elReader.addEventListener('scroll', () => {
    updateProgress();
    savePosDebounced();
  }, { passive: true });

  /* ---------- 抽屉 ---------- */
  function openToc() {
    if (!info) return;
    elToc.classList.add('open');
    elSet.classList.remove('open');
    elStat.classList.remove('open');
    elShade.classList.remove('hide');
  }

  function openSet() {
    elSet.classList.add('open');
    elToc.classList.remove('open');
    elStat.classList.remove('open');
    elShade.classList.remove('hide');
  }

  function closeDrawers() {
    elToc.classList.remove('open');
    elSet.classList.remove('open');
    elStat.classList.remove('open');
    elShade.classList.add('hide');
  }

  /* ---------- 导航 ---------- */
  function nextChapter() {
    if (!info) return;
    if (curChapter + 1 >= info.count) { toast('已经是最后一章了'); return; }
    savePosNow();
    loadChapter(curChapter + 1, 0);
  }

  function prevChapter() {
    if (!info) return;
    if (curChapter <= 0) { toast('已经是第一章了'); return; }
    savePosNow();
    loadChapter(curChapter - 1, 0);
  }

  function pageDown() {
    const h = elReader.clientHeight;
    elReader.scrollTop = Math.min(
      elReader.scrollTop + h * 0.86,
      elReader.scrollHeight - elReader.clientHeight
    );
  }

  /* ---------- 事件绑定 ---------- */
  $('btnToc').addEventListener('click', openToc);
  $('btnTheme').addEventListener('click', toggleTheme);
  $('btnSet').addEventListener('click', openSet);
  $('tocClose').addEventListener('click', closeDrawers);
  $('setClose').addEventListener('click', closeDrawers);
  $('statClose').addEventListener('click', closeDrawers);
  elShade.addEventListener('click', closeDrawers);

  // 阅读统计：状态栏时长、设置里的按钮都能打开
  elRt.addEventListener('click', openStat);
  $('btnStat').addEventListener('click', openStat);

  // 清空统计要点两下，防手滑
  let clearArmAt = 0;
  $('statClear').addEventListener('click', async () => {
    const b = $('statClear');
    const now = Date.now();
    if (!clearArmAt || now - clearArmAt > 3000) {
      clearArmAt = now;
      b.textContent = '再点一次，确认清空';
      b.classList.add('warn');
      setTimeout(() => {
        if (Date.now() - clearArmAt >= 2800) {
          clearArmAt = 0;
          b.textContent = '清空全部统计';
          b.classList.remove('warn');
        }
      }, 3100);
      return;
    }
    clearArmAt = 0;
    b.textContent = '清空全部统计';
    b.classList.remove('warn');
    await api.rtClear();
    rtBase = 0;
    rtSession = 0;
    rtPaint();
    await renderStat();
    toast('阅读统计已清空');
  });

  $('btnPin').addEventListener('click', async () => {
    const pin = await api.winPin();
    applyPin(pin);
    toast(pin ? '已置顶' : '已取消置顶');
  });
  $('pinOn').addEventListener('click', async () => {
    const st = await api.setState({ pin: true });
    applyPin(st.pin);
  });
  $('pinOff').addEventListener('click', async () => {
    const st = await api.setState({ pin: false });
    applyPin(st.pin);
  });

  $('btnImm').addEventListener('click', toggleImmersive);
  $('btnHover').addEventListener('click', toggleHoverHide);
  $('immOn').addEventListener('click', async () => {
    applyImmersive(true);
    await api.setState({ immersive: true });
  });
  $('immOff').addEventListener('click', async () => {
    applyImmersive(false);
    await api.setState({ immersive: false });
  });
  $('hbOn').addEventListener('click', async () => {
    applyHoverHide(true);
    await api.setState({ hoverHide: true });
  });
  $('hbOff').addEventListener('click', async () => {
    applyHoverHide(false);
    await api.setState({ hoverHide: false });
  });

  $('btnMin').addEventListener('click', () => api.winMin());
  $('btnHide').addEventListener('click', () => api.winHide());

  $('btnOpen').addEventListener('click', openByPick);
  $('btnOpen2').addEventListener('click', openByPick);
  $('btnShelf').addEventListener('click', () => { closeDrawers(); loadShelf(); });
  $('msgBtn').addEventListener('click', () => {
    if ($('msgBtn').dataset.act === 'shelf') loadShelf();
    else openByPick();
  });
  $('lnkDir').addEventListener('click', (e) => { e.preventDefault(); api.openBooksDir(); });

  $('segTheme').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    applyTheme(b.dataset.theme);
    await api.setState({ theme: b.dataset.theme });
  });

  $('segSize').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    for (const x of document.querySelectorAll('#segSize button')) x.classList.remove('on');
    b.classList.add('on');
    await api.setState({ size: b.dataset.size });
  });

  $('fMinus').addEventListener('click', async () => {
    applyFont(fontSize - 1);
    await api.setState({ fontSize });
  });
  $('fPlus').addEventListener('click', async () => {
    applyFont(fontSize + 1);
    await api.setState({ fontSize });
  });

  document.addEventListener('keydown', (e) => {
    const k = e.key;
    const inDrawer = drawerOpen();

    if (k === 'Escape') {
      e.preventDefault();
      if (inDrawer) closeDrawers();
      else api.winHide();
      return;
    }
    if (k === 'c' || k === 'C') {
      if (!info) return;
      e.preventDefault();
      if (elToc.classList.contains('open')) closeDrawers(); else openToc();
      return;
    }
    if (k === 'd' || k === 'D') {
      e.preventDefault();
      toggleTheme();
      return;
    }
    if (k === 'h' || k === 'H') {
      e.preventDefault();
      toggleImmersive();
      return;
    }
    if (k === 't' || k === 'T') {
      e.preventDefault();
      if (elStat.classList.contains('open')) closeDrawers(); else openStat();
      return;
    }
    if (inDrawer) return;

    if (k === 'ArrowRight') { e.preventDefault(); nextChapter(); return; }
    if (k === 'ArrowLeft') { e.preventDefault(); prevChapter(); return; }
    if (k === 'ArrowDown') { e.preventDefault(); elReader.scrollTop += 60; return; }
    if (k === 'ArrowUp') { e.preventDefault(); elReader.scrollTop -= 60; return; }
    if (k === ' ' || k === 'PageDown') { e.preventDefault(); pageDown(); return; }
    if (k === 'PageUp') { e.preventDefault(); elReader.scrollTop -= elReader.clientHeight * 0.86; return; }
    if (k === 'Home') { e.preventDefault(); elReader.scrollTop = 0; return; }
    if (k === 'End') { e.preventDefault(); elReader.scrollTop = elReader.scrollHeight; return; }
  });

  // 主进程指令（托盘菜单）
  api.onCmd(async (c, d) => {
    if (c === 'prev') { if (info) prevChapter(); }
    else if (c === 'next') { if (info) nextChapter(); }
    else if (c === 'toc') { if (info) openToc(); }
    else if (c === 'themeSync') {
      const st = await api.getState();
      applyTheme(st.theme);
    }
    else if (c === 'pinSync') {
      const st = await api.getState();
      applyPin(st.pin);
      toast(st.pin ? '已置顶' : '已取消置顶');
    }
    else if (c === 'immSync') {
      const st = await api.getState();
      applyImmersive(st.immersive);
    }
    else if (c === 'hoverSync') {
      const st = await api.getState();
      applyHoverHide(st.hoverHide);
    }
    else if (c === 'winState') {
      const s = d || {};
      const wasVisible = winVisible;
      winVisible = s.visible !== false;
      winFocused = !!s.focused;
      if (!winVisible) { rtFlush(); }          // 窗口被藏起来：把零头落下，停止计时
      else if (!wasVisible) { lastAct = Date.now(); rtTickAt = Date.now(); }
      rtPaint();
    }
    else if (c === 'hoverShow') {
      chromeShow();          // 被鼠标唤回来时，把手动收起的工具栏一并还原
    }
    else if (c === 'reload') {
      const r = await api.current();
      if (r && r.ok) enterBook(r.info, r.pos, r.rt);
      else loadShelf();
    }
  });

  // 拖拽文件进来
  document.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    if (!/\.epub$/i.test(f.name)) { toast('只支持 epub 格式'); return; }
    if (f.path) openByPath(f.path);
  });

  // 滚动到底部提示
  elReader.addEventListener('scroll', () => {
    const max = elReader.scrollHeight - elReader.clientHeight;
    if (max > 0 && max - elReader.scrollTop < 2 && info && curChapter + 1 < info.count) {
      elChName.textContent = (curChapter + 1) + '/' + info.count + '  ' +
        info.chapters[curChapter].title + '  · 章末，按 → 继续';
    }
  }, { passive: true });

  /* ---------- 启动 ---------- */
  (async function boot() {
    const st = await api.getState();
    applyTheme(st.theme || 'light');
    applyFont(st.fontSize || 16);
    applyPin(st.pin);
    applyImmersive(st.immersive);
    applyHoverHide(st.hoverHide);
    for (const b of document.querySelectorAll('#segSize button')) {
      b.classList.toggle('on', b.dataset.size === (st.size || 'mid'));
    }

    const cur = await api.current();
    if (cur && cur.ok) {
      enterBook(cur.info, cur.pos, cur.rt);
    } else {
      await loadShelf();
    }
  })();
})();
