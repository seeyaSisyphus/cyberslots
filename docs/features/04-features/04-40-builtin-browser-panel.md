# 4.40 内置浏览器面板（WebContentsView dock + 页面批注 / 调试抽屉 / DOM 拾取 Design Mode）

> 2026-08-16 补充成文：内置浏览器是右侧 dock 的 Browser tab，负责「用户验证页面 + 指哪改哪」的反馈闭环；本模块记录调试抽屉、页面批注、DOM 拾取增强（Design Mode）。

- **多 tab 页面视图**：每个会话一组 `WebContentsView`（WebGroup），多 tab、活动 tab 挂载、后台/冻结 tab 保活或惰性重建；支持地址栏、前进/后退/刷新、标签页冻结/恢复、弹出独立窗口（popup）、视口档位（自适应 / 1280 / 1440 / iPhone / iPad）、URL 池与证书信任、密码管理器（V2）。
- **调试抽屉（WebDebugDrawer）**：Console / Network / Storage 三 tab 全量快照 + 增量合并，F12 风格网络详情（Headers / Payload / Response / Stream），勾选 / 全选 / 过滤 / 仅失败，保留日志，DOM 拾取；所有外发报告过脱敏确认闸（`gateWebSend`）。
- **页面批注闭环**：批注模式点选 / 框选页面元素 → 提取 selector、Vue/React 组件路径、样式摘要、元素盒、裁剪截图 → 输入「改成什么」→ 发送或加入清单；支持 iframe / shadow DOM 深度定位、micro-app 上下文、复验重裁、清单逐条发送前探活。
- **DOM 拾取 / Design Mode（2026-08-16 增强）**：调试抽屉的「拾取元素」从原来只取 outerHTML 升级为完整设计反馈：
  - 注入层复用 `elementInfo`：selector + 组件路径/源码 + 元素文本 + 关键 computed styles + 元素盒；
  - 主进程按元素盒精确裁剪截图（`capturePage` + DSF 归一化 1x PNG，失败不阻塞拾取）；
  - 拾取后先弹确认卡：元素截图预览 + 目标 / 组件 / 源码 / 关键样式 + 修改意图输入框；
  - 确认发送时截图落盘为临时附件，HTML + computed styles + 用户意图组装 prompt，走现有 `sendPromptTo` 管线。
- **实现**：`src/main/webbrowser/WebBrowserService.ts`、`annotationLayer.ts`、`src/renderer/src/components/WebBrowserPanel.tsx`、`WebDebugDrawer.tsx`、`src/shared/webBrowser.ts`。

> [← 返回总览](../index.md)
