# BP-BROWSER-018：白帧、冻结旧帧与截断签名被当作正常截图证据

- **症状**：后台标签页持续返回上一时刻的冻结帧但无任何异常标记；页面未渲染完成时截图得到纯白帧却照常返回成功；仅标题或离屏/隐藏 DOM 变化时被误判为 `STALE_FRAME`；节点/字符预算截断后的固定签名在可见内容已变时仍被当成完整签名，stale 检查误报 `passed`。
- **根因**：截图证据只规划了「产出一张图」，未把合成器是否刷新、画面是否空白、帧与 DOM 是否同步、DOM 签名是否完整纳入同一条可信链；旧 `domSignature` 读取容器聚合 `innerText` 与 `document.title`，把视口外/隐藏后代和浏览器标题栏也算进画面；预算截断后没有 `complete` 标记，固定签名被当成完整证据。
- **修复模式**：
  - 首次判定 blank/stale 后调用目标 agent 页签原生 `webContents.invalidate()` 并等待重拍；二次仍 blank/stale 必须 fail-closed 返回 `BLANK_FRAME` / `STALE_FRAME`，不交付可疑图片；clip/uid 无可靠判据时明确 `checkSkipped`。
  - 视觉签名只遍历视口内可见的**直接文本节点**（Range 与视口求交），标题、离屏/隐藏节点、可见祖先的离屏后代不参与；节点数或散列字符预算截断时输出 `domSignatureComplete=false`，stale 检查回 `skipped: dom-signature-truncated`。
  - 超预算截图落盘到会话 payload 目录并回传真实产物指纹；fullPage 几何由 `Page.getLayoutMetrics.cssContentSize` 统一 ceil/round，宿主裁剪不再容忍 1px 偏差。
- **错误示例**：重拍只 `setTimeout(150)` 不触发合成器刷新；把 `document.title` / `document.body.innerText` 直接塞进 stale 签名；`textNode` 预算用尽后不记录截断仍返回 `passed`；超预算直接 `return undefined` 丢弃截图。
- **正确实现**：`src/main/browser/screenshotTool.ts`、`screenshotProvenance.ts`、`pageEnvironment.ts`、`payloadSpill.ts`、`src/main/webbrowser/agentCompositor.ts`、`webAgentCapture.ts`、`src/main/util/captureSurfacePolicy.ts`。
- **同类现场与计次**：用户 7 轮实测反馈同时命中白帧（`SHOT-02`）、后台冻结旧帧（`SHOT-03`）与 1px 几何偏差（`SHOT-04`）；后续只读复核又发现标题-only / 离屏 DOM 误杀与节点/字符预算截断漏报，均属「截图证据完整性判据不足」同一根因，计为 1 次综合事件。
- **回归锚点/守卫**：`screenshotTool.test.ts`（二次白帧/冻结帧 fail-closed、生产 invalidate 顺序、截断 skipped）、`screenshotProvenance.test.ts`、`pageEnvironment.visualSignature.test.ts`（标题-only/离屏/嵌套后代/两个截断点）、`screenshot.test.ts`、`payloadSpill.test.ts`；契约 867；代码提交 `e948474b`。
- **相关**：BP-BROWSER-013（探测/验证异常 fail-open）与本条同属「工具说成功之前必须有证据」，但本条聚焦截图合成器与视觉签名。
