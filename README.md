# Claude Theme

仿照 [antigravity-theme](https://github.com/krantjohn/antigravity-theme) 制作的 **Claude 桌面端（Electron / MSIX 安装版）** 美化与汉化工具，本身是一个独立的 Windows 桌面软件：

- 🖼 **Wallpaper Engine 动态壁纸**：自动扫描 Steam 创意工坊（AppID 431960），视频壁纸（含 `scene.pkg` 动态场景，自动调用 Wallpaper Engine 录制为 MP4）与图片壁纸一键应用；也支持本地图片/视频文件
- 🪟 **液态玻璃输入框**：高透渐变、微磨砂、镜面高光描边（与 antigravity-theme 同款质感）
- ✨ **边缘细节美化**：透明侧边栏 / 顶栏、1px 分割线、细窄半透明滚动条、窗口内发光描边
- 🌐 **中文汉化**：注入 zh-CN 语言包（渲染层 ion-dist.asar + 桌面壳 app.asar 的 `resources/i18n/zh-CN.json`、语言列表/映射/显示名），并同步写入 `config.json` 与 custom-3p 账号设置（`cowork_account_settings.json` 的 `__account_profile.locale`）为 `zh-CN`，可随时开关，且不影响主题补丁
- 🖥 **独立桌面窗口**：双击 exe 即可打开完整界面，不依赖浏览器，也没有黑色命令行窗口；自定义标题栏，最小化 / 最大化 / 关闭按钮齐全
- 🛠 **三个功能页**：动态壁纸、外观细节（含中文汉化开关）、状态与还原；左侧栏底部实时显示 Claude 桌面端的运行状态与补丁状态，并可一键重启 Claude
- 🔄 **安全可还原**：所有修改前自动备份官方原版文件与安装前快照，支持「还原主题」与「彻底还原官方原版」

> 仅针对 **Claude 桌面端**（Windows MSIX 安装版，当前适配 19.39161.1 / Electron 45.7.0）。

## 功能简介与截图位

Claude Theme 针对 **Claude 桌面端（Windows MSIX 安装版）** 提供无损可还原的外观注入与界面汉化，核心功能包括：

1. **动态壁纸与 Wallpaper Engine 联动**：扫描 Steam Wallpaper Engine 创意工坊壁纸（视频 / 场景 / 图片 / 网页类型）并一键应用，也支持直接选取本地图片或视频作为桌面客户端背景。
2. **液态玻璃与外观细节**：自定义输入框液态玻璃质感、侧边栏/顶栏透明度、深色遮罩浓度、壁纸显示焦点（九宫格定位）与账户头像开关。
3. **简体中文界面注入**：内置 `zh-CN` 语言资源（`assets/zh-CN/`），同步修改渲染层与桌面壳语言设置，可随时独立开关。
4. **状态监控与安全还原**：实时显示 Claude 运行状态与补丁状态，支持「还原主题」与「彻底还原官方原版」，修改前自动备份原文件。

### 效果截图

> 📌 **截图位（待补）**：当前仓库暂未包含界面截图图片文件。欢迎提交包含以下画面的 PR 或 Issue 截图后补充到此处：
> - 主窗口「动态壁纸」页（创意工坊壁纸网格与预览）
> - 「外观细节」页（液态玻璃与遮罩调节 + Claude 客户端实际效果对比）
> - 开启「中文汉化」后的 Claude 设置页

<!-- 建议后续将截图文件存放于 docs/screenshots/ 目录，再在此处以相对路径引用 -->

---

## 快速开始

### 方式一：下载打包好的桌面应用（推荐，无需安装 Node.js）

从 [Releases](https://github.com/krantjohn/claude-theme/releases) 页面下载 `Claude-Theme-win32-x64.zip`，解压到任意文件夹，双击 **Claude Theme.exe** 即可。会弹出一次管理员确认（修改 Claude 的程序文件需要权限），选择“是”后进入主界面。

- 所有操作都在独立的桌面窗口里完成，不依赖浏览器；关闭窗口即退出
- 窗口大小和位置会被记住，下次打开时直接恢复
- 重复双击不会再打开第二个窗口，只会把已打开的窗口显示到最前
- 解压出来的整个文件夹要放在一起（exe 与旁边的 `resources` 文件夹、dll 缺一不可），移动时整体拷走

> 首次运行 Windows SmartScreen 可能提示“未知发布者”，点“更多信息 → 仍要运行”即可（应用未做代码签名）。

### 方式二：用源码运行

需要 Node.js 20+（从 https://nodejs.org/ 安装）。

```powershell
npm install
```

```powershell
npm start
```

也可以双击 `dev/bin/start-studio.bat`。

### 使用步骤

1. 在「动态壁纸」页选一张喜欢的壁纸
2. 到「外观细节」页按需勾选「中文汉化」等选项，点「应用到 Claude 桌面端」——工具会自动关闭 Claude、注入壁纸与中文语言包（若勾选）并重新启动 Claude
3. 之后更换壁纸、调整遮罩等外观会实时生效（每 1.5 秒热更新，无需重启）

命令行（可选）：

```powershell
node cli.js status
```

```powershell
node cli.js list
```

```powershell
node cli.js apply-we <工坊ID|序号>
```

```powershell
node cli.js apply-local <文件路径>
```

```powershell
node cli.js install
```

```powershell
node cli.js i18n on
```

```powershell
node cli.js i18n off
```

```powershell
node cli.js reset
```

```powershell
node cli.js restore
```

```powershell
node cli.js restore-pristine
```

| 命令 | 说明 |
| --- | --- |
| `status` | 查看补丁与配置状态 |
| `list [关键词] [--type video]` | 列出创意工坊壁纸 |
| `apply-we <工坊ID\|序号>` | 应用创意工坊壁纸 |
| `apply-local <文件路径>` | 应用本地图片/视频 |
| `install` | 应用主题补丁（fuse + app.asar） |
| `i18n on` / `i18n off` | 开启 / 关闭汉化 |
| `reset` | 恢复原版外观（实时） |
| `restore` | 还原主题（回到安装前） |
| `restore-pristine` | 彻底还原官方原版 |

---

## 工作原理

Claude 桌面端（19.39161.1）的窗口结构：

| 文件 | 作用 | claude-theme 的改动 |
| --- | --- | --- |
| `app/claude.exe` | Electron 主程序 | 关闭 `EnableEmbeddedAsarIntegrityValidation` fuse（1 → 0） |
| `app/resources/app.asar` | 主进程 + 渲染层 preload | 见下方三项 |
| `app/resources/ion-dist.asar` | 渲染包（`app://localhost` 页面、i18n、资源） | 注入 zh-CN 语言包（可选） |

对 `app.asar` 的三处注入：

1. **`.vite/build/index.pre.js`（主进程）**：在末尾追加一段 hook，启动本地媒体服务 `http://127.0.0.1:8321`
   - `GET /api/slots` → 返回 `~/.claude-theme/slots_config.json`（壁纸与外观配置）
   - `GET /<文件名>` → 提供 `~/.claude-theme/wallpapers/` 下的壁纸文件（支持 Range 206 流式播放视频）
2. **`.vite/build/mainView.js`（主窗口沙盒 preload）**：在末尾追加一段 hook
   - 每 1.5 秒轮询 `/api/slots`，配置 `revision` 变化时热更新
   - 生成 `<style id="claude-theme-style">`：透明化应用外壳 + 液态玻璃输入框 + 边缘细节
   - 视频壁纸创建 `<video id="claude-theme-bg-video">` 与遮罩层 `<div id="claude-theme-mask">`
3. **`.vite/build/index.chunk-*.js`**：把 CSP 的 `connect-src` / `img-src` / `media-src` 放行 `http://127.0.0.1:8321`

对 `ion-dist.asar` 的汉化注入：

- 新增 `i18n/zh-CN.json`、`i18n/dynamic/zh-CN.json`、`i18n/frame-shell/zh-CN.json`
- `index.html` 的 `data-i18n-catalogs` 与 `frame-shell.html` 的 `data-shipped` / `data-catalogs` 追加 zh-CN 哈希
- 渲染层 JS 的语言列表、语言映射（`"zh-CN":"zh"`）与显示名表追加简体中文
- 配置文件 `%LOCALAPPDATA%\Claude-3p\config.json` 等写入 `locale: "zh-CN"`（桌面壳 / 主进程菜单用）
- custom-3p 模式的账号设置 `%LOCALAPPDATA%\Claude-3p\local-agent-mode-sessions\<账号>\<组织>\cowork_account_settings.json` 中 `__account_profile.locale` 写入 `zh-CN`：主进程 `/api/bootstrap` 桩会把它作为 `locale` 返回给渲染层，渲染层据此决定界面语言；不改这里的话，启动后会被自动切回英文（`claudeai.language.auto_switched`，reason `account_locale`）

对 `app.asar` 的桌面壳（主进程）汉化注入（可开关，不触碰主题 hook）：

- 新增 `resources/i18n/zh-CN.json`（菜单、对话框、托盘等主进程文案）
- 主进程 locale 映射表追加 `"zh":"zh-CN"`（`var JMe={...}`）

所有对 asar 的修改都采用 **追加 + 重写 header** 的方式（`core/asar_io.js`），原数据段字节不变；内容相同的条目不会重复追加，重复运行保持幂等。

> 写入类操作（应用补丁 / 开关汉化 / 还原）前会检查 `claude.exe` 是否在运行，若在运行会先询问是否自动关闭，并在完成后重新启动 Claude。

---

## 目录结构

```
claude-theme/
├── cli.js                    命令行入口
├── index.js                  不带参数运行时的说明文字
├── desktop-main.js           桌面应用主进程（窗口、标题栏按钮、文件选择框、单实例）
├── desktop/
│   └── preload.js            桌面应用预加载脚本（把窗口操作安全地提供给界面）
├── core/
│   ├── paths.js              定位 Claude 安装目录 / 主题数据目录 / 备份目录
│   ├── raw_fs.js             不受 Electron asar 拦截影响的文件读写
│   ├── asar_io.js            纯 JS ASAR 读写（读取、追加、重写 header）
│   ├── patcher.js            补丁器：fuse、备份、主进程/preload/CSP 注入、汉化注入、还原、状态
│   ├── apply.js              应用/还原编排、汉化开关、启动/结束 Claude
│   ├── config.js             slots_config.json 配置读写（revision 热更新）
│   ├── theme_engine.js       壁纸应用引擎（本地文件 / 创意工坊条目、poster 提取）
│   ├── media_server.js       独立媒体服务（开发用，正式版由主进程 hook 提供）
│   ├── wallpaper_engine_bridge.js  Steam 库与创意工坊扫描
│   ├── we_pkg_extractor.js   scene.pkg / 内嵌 MP4 解包、D3D11 场景录制（来自 antigravity-theme）
│   └── asar_utils.js
├── studio/
│   ├── server.js             界面后端（HTTP :8322 + REST API，由桌面应用在内部启动）
│   └── public/               界面（index.html / style.css / app.js）
├── assets/zh-CN/             内置 zh-CN 语言包（ion-dist / frame-shell / desktop-shell）
├── build.js                  打包脚本（npm run build → dist/Claude Theme-win32-x64/）
├── build-res/                图标及其生成脚本（node build-res/make-icon.js）
├── dist/                     打包产物（npm run build 生成，可整体拷走使用）
│   └── Claude Theme-win32-x64/
│       ├── Claude Theme.exe  桌面应用
│       └── resources/app/    应用源码（core / studio / assets / desktop）
├── dev/
│   ├── bin/start-studio.bat  双击启动桌面应用（需要已安装 Node.js）
│   ├── prepare_test_resources.js  从官方原版备份生成测试副本 dev/_test_resources
│   ├── test_patch.js         补丁器端到端测试（针对 dev/_test_resources 副本）
│   ├── test_i18n.js          汉化注入 / 幂等 / 开关测试
│   └── test_hooks.js         preload hook（DOM mock）与主进程媒体服务测试
└── ~/.claude-theme/          运行时数据（不在项目内）
    ├── slots_config.json     当前壁纸与外观配置
    ├── wallpapers/           left_wallpaper.* / left_poster.*
    ├── we_cache/             pkg 壁纸解包缓存
    └── backups/<version>/    pristine/（官方原版）与 pre-theme/（安装前快照）
```

---

## 界面布局

窗口左侧是固定侧栏，右侧是当前功能页的内容区。

**侧栏**

- 自定义标题栏：左侧为应用图标与名称，右侧为最小化、最大化/还原、关闭三个按钮
- 三个导航项（从上到下）：动态壁纸、外观细节、状态与还原
- 底部状态卡片：Claude 桌面端是否在运行、主题补丁是否已应用、汉化是否已开启，以及「重启 Claude」按钮

**动态壁纸**

- 顶部为搜索框和类型筛选（全部 / 视频 / 场景 / 图片 / 网页）
- 当前壁纸条：显示正在使用的壁纸缩略图和名称，可一键跳到「外观细节」调整遮罩和显示位置
- 下方为壁纸网格，悬停可预览，点击即应用
- 补丁已安装时点击壁纸直接生效；未安装时会提示先去安装主题补丁

**外观细节**

- 左侧为实时预览图，随右侧设置即时变化
- 右侧为各项开关：液态玻璃输入框、透明侧边栏、透明顶栏、中文汉化、深色遮罩浓度、账户头像、壁纸焦点位置（九宫格）
- 「中文汉化」开关旁显示当前状态（已生效 / 待注入 / 未开启）；勾选后点「应用到 Claude 桌面端」，与壁纸一起注入
- 底部为操作栏：「应用到 Claude 桌面端」「恢复原版外观」，以及生效方式说明

**状态与还原**

- 状态网格：安装版本、主题补丁、Electron Fuse、两份语言包、界面语言、Claude 进程、安装前快照、官方原版备份
- 还原卡片：「还原主题」（回到安装前）与「彻底还原官方原版」，都会先弹出应用内确认框

所有确认操作都使用应用内的对话框，不再调用浏览器自带的弹窗。

---

## 界面 API（studio/server.js，127.0.0.1:8322）

桌面应用在内部启动一个只监听本机的 HTTP 服务，界面通过它调用各项功能。应用运行时，也可以在浏览器里打开 `http://127.0.0.1:8322/` 使用同样的界面（可选，一般不需要）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/status` | 补丁状态、fuse、进程状态、当前配置、当前壁纸预览图 |
| GET | `/api/we?type=all\|video\|scene\|image\|web&search=` | 扫描 Wallpaper Engine 壁纸列表 |
| GET | `/api/preview?p=<路径>` | 壁纸预览图 |
| POST | `/api/apply-wallpaper` | `{ weId }` 应用创意工坊壁纸 |
| POST | `/api/apply-local-wallpaper` | `{ path }` 应用本地壁纸 |
| POST | `/api/pick-file` | 弹出系统文件选择框（仅浏览器方式打开时使用） |
| POST | `/api/options` | 更新 `liquidGlass` / `transparentSidebar` / `transparentHeader` / `wallpaper` |
| POST | `/api/reset` | 恢复原版外观（实时） |
| POST | `/api/apply-theme` | 安装主题补丁（fuse + app.asar） |
| POST | `/api/apply-all` | `{ zh?: boolean }` 一键注入壁纸（及汉化，按开关）并自动重启 Claude |
| POST | `/api/i18n` | `{ enable: true\|false }` 开关汉化 |
| POST | `/api/restore-theme` | 还原到安装前快照 |
| POST | `/api/restore-pristine` | 彻底还原官方原版 |
| POST | `/api/kill` | 结束 Claude 进程（重启前调用） |
| POST | `/api/launch` | 启动 Claude 桌面端 |

---

## 备份与还原

首次安装补丁时，会在 `~/.claude-theme/backups/<Claude 内部版本>/` 下创建两套备份：

- `pristine/`：官方原版 `claude.exe` / `app.asar` / `ion-dist.asar`（优先取自已有的原版备份，否则取当前文件）
- `pre-theme/`：claude-theme 首次修改前的现场快照

- **还原主题**：从 `pre-theme/` 恢复三个文件，并清理 Claude 运行缓存
- **彻底还原官方原版**：从 `pristine/` 恢复三个文件

> 注意：Claude 自动更新到新版本后，安装目录会变成新的 `Claude_<新版本>_*` 文件夹，需要重新运行一次「应用到 Claude 桌面端」（会针对新版本重新备份与注入）。

---

## 注意事项

- 修改 `C:\Program Files\WindowsApps\...` 下的文件需要管理员权限：打包版启动时会自动弹出系统确认（选择“是”即可）；源码方式运行（`npm start`）不会自动申请，请以管理员身份启动，否则应用时会提示“没有写入权限”
- 修改 `app.asar` / `ion-dist.asar` / `claude.exe` 前请先完全退出 Claude
- 壁纸实时切换依赖主进程 hook 的本地媒体服务（端口 8321）；首次安装补丁后需重启 Claude 一次
- `scene.pkg` 类动态壁纸首次应用时需要调用 Wallpaper Engine 录制为 MP4，耗时较长（取决于壁纸复杂度）
- 汉化资源来自 [claude-desktop-zh-cn](https://github.com/ICERainbow666/claude-desktop-zh-cn) 的 zh-CN 翻译文件

## 打包

```powershell
npm install
```

```powershell
npm run build
```

产物在 `dist/Claude Theme-win32-x64/`，文件夹大小约 270 MB（其中绝大部分是 Electron 运行时）。

- 应用源码以普通文件夹的形式放在 `resources/app`（没有打成 asar），因为 Electron 会拦截所有以 `.asar` 结尾的文件路径，打成 asar 后工具会读不到 Claude 自己的 `app.asar`
- 修改图标：编辑 `build-res/make-icon.js` 后运行 `node build-res/make-icon.js` 重新生成 `icon.ico`，再 `npm run build`

## 致谢

- [antigravity-theme](https://github.com/krantjohn/antigravity-theme)：项目结构、液态玻璃样式、Wallpaper Engine 扫描与 pkg 解包方案来源
- [claude-desktop-zh-cn](https://github.com/ICERainbow666/claude-desktop-zh-cn)：简体中文语言包

## 许可说明

本项目基于 MIT 许可协议开源（与 `package.json` 中的 `license` 字段一致），完整许可文本见仓库根目录的 [`LICENSE`](LICENSE) 文件（Copyright (c) 2026 krantjohn）。
