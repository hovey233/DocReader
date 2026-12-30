'use strict';
/* 首帧前把主题定下来：preload 已暴露 api.themeSync()，这里同步取一次，
   避免先渲染浅色再切深色造成的闪白。CSP 禁内联脚本，所以单独成文件。 */
(function () {
  try {
    var t = 'dark';
    if (window.api && typeof window.api.themeSync === 'function') {
      t = window.api.themeSync() || 'dark';
    }
    document.documentElement.setAttribute('data-theme', t);
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
})();
