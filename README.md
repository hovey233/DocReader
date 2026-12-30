# DocReader · 资料查阅器

一个常驻桌面的 EPUB 电子书阅读器：无边框悬浮小窗、随手唤出、读到哪里记到哪里。
用 Electron 写成，EPUB 解析完全手写，除 Electron 本体外没有第三方运行时依赖。

## 功能

- **EPUB 阅读**：纯 JS 解析 ZIP / OPF / 章节，不依赖任何解析库
- **书架**：自动扫描 `books/` 目录，列出书名、作者、章节数
- **进度记忆**：每本书自动记住读到的章节与滚动位置，下次打开接着读
- **阅读时长统计**：按书累计、按天记录，可查看统计面板
- **三种配色**：浅色 / 护眼 / 深色，一键切换
- **排版调节**：字号可调；窗口提供小（380×520）、中（460×660）、大（620×820）三档尺寸，也可自由拖拽
- **悬浮小窗**：可置顶；沉浸模式（鼠标移开自动收起工具栏）；移开自动隐藏整个窗口，移回再现
- **托盘常驻**：关闭即收进托盘，双击托盘图标显示 / 隐藏
- **全局快捷键**：系统任意位置一键呼出 / 收起

## 快捷键

| 按键 | 作用 |
|---|---|
| `Alt+D`（被占用时自动降级为 `Ctrl+Alt+D`） | 全局：显示 / 隐藏窗口 |
| `Ctrl+Alt+B` | 全局：切换显示（备用） |
| `Esc` | 关闭当前抽屉；没有抽屉时隐藏窗口 |
| `C` | 打开 / 关闭目录 |
| `D` | 切换深色 / 浅色 |
| `H` | 开 / 关沉浸模式 |
| `T` | 打开 / 关闭阅读统计 |
| `←` / `→` | 上一章 / 下一章 |
| `↑` / `↓` | 向上 / 向下滚动 |
| `空格` / `PageDown` | 向下翻页 |
| `PageUp` | 向上翻页 |
| `Home` / `End` | 跳到本章开头 / 结尾 |

## 目录结构

```
DocReader-src/
├─ main.js            主进程：窗口、托盘、全局快捷键、状态持久化
├─ preload.js         预加载桥（contextBridge 暴露 API）
├─ renderer/          界面层
│  ├─ index.html
│  ├─ app.js
│  ├─ boot.js
│  └─ style.css
├─ lib/
│  ├─ epub.js         EPUB 解析器（ZIP + OPF + 章节提取）
│  └─ icon.js         程序图标生成（纯 JS 画 256×256）
├─ build.js           打包便携版脚本
├─ makeico.js         生成 icon.ico 并写入 exe 图标与版本信息
├─ icon.ico           应用图标
├─ books/             书库，epub 放这里（不存在时首次运行自动创建）
└─ data/              运行数据（state.json 阅读进度与设置、books.json 书籍元数据）
```

## 运行（开发态）

需要 Node.js 和 npm：

```bash
npm install
npm start
```

## 打包便携版（Windows）

```bash
node build.js
```

产物输出到上级目录的 `DocReader/App/DocView.exe`，整个 `DocReader` 文件夹可直接拷走，双击运行，目标机器不需要装 Node.js 或 Electron。

- 打包过程会保留 `App/data` 和 `App/books` 里已有的用户数据
- 需先执行 `npm install`（脚本要用到 electron 运行时和 rcedit）

## 数据存储

- 开发态：`data/`、`books/` 位于源码目录内
- 便携版：位于 `DocView.exe` 同级目录
- `data/state.json`：主题、字号、窗口位置、每本书的阅读进度、阅读时长；删除即重置全部设置与进度
- `data/books.json`：书籍元数据缓存（书名、作者、章节数）

## 说明
`books/` 与 `data/` 是本地运行目录（书库与阅读数据），已加入 `.gitignore`，不纳入版本控制。

`books/` 目录中的电子书仅供个人阅读测试，版权归原作者及出版方所有，不在代码许可范围内。
