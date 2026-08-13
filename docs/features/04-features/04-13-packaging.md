# 4.13 打包
- `npm run dist` → `dist/CyberSlots-0.1.0-win-x64.zip`（约 110MB，免安装）
- electron-builder：zip target + ai-server extraResources + `signAndEditExecutable: false`（规避 winCodeSign symlink 权限问题）+ `asarUnpack: **/@lydell/node-pty*/**`（内嵌终端原生 .node 必须解包才能 dlopen）
- 打包版数据目录重定向 exe 同级 `./data`（app ready 前 setPath）

> [← 返回总览](../index.md)
