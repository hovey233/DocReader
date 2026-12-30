'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  themeSync: () => ipcRenderer.sendSync('theme:get'),
  listBooks: () => ipcRenderer.invoke('books:list'),
  openBook: (file) => ipcRenderer.invoke('book:open', file),
  pickBook: () => ipcRenderer.invoke('book:pick'),
  chapter: (i) => ipcRenderer.invoke('book:chapter', i),
  current: () => ipcRenderer.invoke('book:current'),
  getState: () => ipcRenderer.invoke('state:get'),
  setState: (patch) => ipcRenderer.invoke('state:set', patch),
  savePos: (payload) => ipcRenderer.invoke('pos:save', payload),
  // 阅读时长：send 单向上报（关窗前也能发出去），统计查询用 invoke
  rtAdd: (payload) => ipcRenderer.send('rt:add', payload),
  rtAll: () => ipcRenderer.invoke('rt:all'),
  rtClear: () => ipcRenderer.invoke('rt:clear'),
  paths: () => ipcRenderer.invoke('app:paths'),
  openBooksDir: () => ipcRenderer.invoke('shell:openBooks'),
  winMin: () => ipcRenderer.invoke('win:min'),
  winHide: () => ipcRenderer.invoke('win:hide'),
  winClose: () => ipcRenderer.invoke('win:close'),
  winPin: () => ipcRenderer.invoke('win:pin'),
  winBounds: () => ipcRenderer.invoke('win:sizeGet'),
  onCmd: (fn) => ipcRenderer.on('cmd', (e, c, d) => fn(c, d))
});
