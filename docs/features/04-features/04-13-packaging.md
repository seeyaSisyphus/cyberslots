# 4.13 打包与分发

## 构建产物（两种分发形态）

- `npm run dist` 一次输出两种 Windows x64 产物：
  - **NSIS 安装包**：`dist/CyberSlots-<version>-win-x64-setup.exe`
  - **免安装硬盘版（绿色版）**：`dist/CyberSlots-<version>-win-x64-portable.zip`
- 常用命令：
  - `npm run dist` / `npm run dist:win`：默认同时产出安装包 + 免安装 zip
  - `npm run dist:installer`：只产出 NSIS 安装包
  - `npm run dist:portable`：只产出免安装 zip
  - `npm run pack:dir`：只产出 `dist/win-unpacked`（开发自测）
- 构建入口统一为 `scripts/dist.mjs`：
  - 跨平台调用 electron-vite + electron-builder，不依赖 cmd 的 `set` 语法
  - 自动设置 `NO_PROXY=*` 与 electron-builder 二进制镜像环境变量
  - 检测到本地 `node_modules/electron/dist/electron.exe` 时直接用本地 Electron 目录打包，省去约 115MB 的 Electron zip 下载；Linux/macOS 交叉打 Windows 包时仍走镜像下载

## electron-builder 配置要点

- `win.target`：`[nsis, zip]`，仅 `x64`
- `win.artifactName`：`${productName}-${version}-win-${arch}-portable.${ext}`（zip）
- `nsis.artifactName`：`${productName}-${version}-win-${arch}-setup.${ext}`（安装包）
- NSIS 安装包配置：
  - 引导式安装（`oneClick: false`），可选当前用户 / 所有用户
  - 允许修改安装目录
  - 创建桌面快捷方式与开始菜单快捷方式
  - 中英双语安装器（`zh_CN` / `en_US`）
- `signAndEditExecutable: false` + `forceCodeSigning: false`：当前不签名，规避 winCodeSign 相关联网/权限问题
- `afterPack: scripts/after-pack.cjs`：用 resedit 离线把品牌图标写入 `CyberSlots.exe`
- `asarUnpack: **/@lydell/node-pty*/**`：内嵌终端原生 `.node` 必须解包才能 dlopen
- `extraResources`：ai-server、computer-sidecar、notify-sidecar、icon、slotbot、notify-popup 等随包携带

## 数据目录

- 默认数据目录：`%APPDATA%\CyberSlots`
- 支持通过 exe 同级 `data-path.json` 指针文件自定义数据目录；免安装版如需“随身数据”，可在解压目录放置 `data-path.json`（`{ "dataDir": "绝对路径" }`），或使用设置页的“数据目录”切换/迁移
- 安装版同样可用该指针文件，但默认落 `%APPDATA%`，避免 Program Files 写权限问题

> [← 返回总览](../index.md)
