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
- `signAndEditExecutable: false` + `forceCodeSigning: false`：当前不签名，规避 winCodeSign 相关联网/权限问题（但会导致 electron-builder 原生跳过 exe PE 元数据改写，由 `afterPack` 自主补齐）
- `afterPack: scripts/after-pack.cjs`：用 resedit 与 pe-library 离线向 `CyberSlots.exe` 一次性注入品牌多尺寸图标与 PE 品牌版本资源（FileDescription / ProductName / CompanyName / 版权 / 数值版本号）
- `asarUnpack: **/@lydell/node-pty*/**`：内嵌终端原生 `.node` 必须解包才能 dlopen
- `extraResources`：computer-sidecar、notify-sidecar、icon、slotbot、notify-popup 等随包携带

## PE 品牌版本资源离线注入（2026-09-17）

- **背景与根因**：Windows 任务管理器中的主进程名、任务栏固定图标右键菜单标题、UAC/防火墙提示与文件属性对话框直接读取可执行文件的 PE 版本资源（Version Information Resource：`FileDescription` 与 `ProductName`），与 `package.json` 的 `productName`、`app.setName()` 或 `app.setAppUserModelId()` 无关。为规避网络环境受限与 winCodeSign 权限故障，打包配置声明了 `signAndEditExecutable: false`，导致 electron-builder 内部内置的 rcedit 元数据改写步骤被整块跳过；若 afterPack 钩子仅提取并替换图标，最终产物 exe 将永久携带 `node_modules/electron/dist/electron.exe` 的原版元信息，在任务管理器与任务栏固定项中均显示为通用「Electron」。
- **实现细节（`scripts/after-pack.cjs`）**：
  - **元数据智能推导（`brandMeta`）**：自动提取 electron-builder 上下文中的 `appInfo`，兜底回退 `package.json` 的 `productName`、`version`、`author` 与 `copyright`；exe 路径基于 `productFilename` 动态计算，不再硬编码。
  - **四段数值版本号转换（`numericVersion`）**：将语义化版本号转换为 Windows PE `VS_FIXEDFILEINFO` 要求的四段 `0–65535` 整数格式（如 `0.1.0.0`）。
  - **字符串表改写（`applyBrandVersionInfo`）**：通过 `ResEdit.Resource.VersionInfo.fromEntries` 解析既有版本资源，在保留原有语言 ID 的基础上覆盖 `CompanyName`、`FileDescription`（`CyberSlots`）、`FileVersion`、`InternalName`（`CyberSlots.exe`）、`LegalCopyright`、`OriginalFilename`（`CyberSlots.exe`）、`ProductName`（`CyberSlots`）与 `ProductVersion`，并调用 `setFileVersion` / `setProductVersion` 同步固定版本号。
  - **单次原子改写与重试（`patchExe` / `replaceWithRetry`）**：多尺寸图标（16/32/48/256 PNG）与版本资源在内存中同一份 `NtExecutableResource` 完成注入后一次性写入临时文件，并通过带退避重试的文件替换逻辑覆盖目标 exe，完整保留原有的 asar integrity 签名等其它 PE 资源。
  - **独立打补丁通道**：支持直接通过命令行运行 `node scripts/after-pack.cjs <exe-path> [icon-png]`，无需全量重打即可对既有 `dist/win-unpacked/CyberSlots.exe` 就地注入品牌元数据。
## 数据目录

- 默认数据目录：`%APPDATA%\CyberSlots`
- 支持通过 exe 同级 `data-path.json` 指针文件自定义数据目录；免安装版如需“随身数据”，可在解压目录放置 `data-path.json`（`{ "dataDir": "绝对路径" }`），或使用设置页的“数据目录”切换/迁移
- 安装版同样可用该指针文件，但默认落 `%APPDATA%`，避免 Program Files 写权限问题

> [← 返回总览](../index.md)
