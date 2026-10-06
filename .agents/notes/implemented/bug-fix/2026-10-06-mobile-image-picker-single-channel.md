# 手机端相册唤起收敛为 `click()` 单一通道

## 背景

用户在手机端 PWA 反馈：点输入框加号菜单里的「相册图片」，**有时**相册弹不出来，
有时关掉 PWA 重启就好。

排查结论分两层：

1. **平台层**：iOS/PWA 上「程序化唤起文件选择器偶发失效」是已知的系统问题
   （WebKit #206219、#235891、#282327 等），非本仓代码可解。这类失效在重启 PWA
   后消失，与用户描述吻合。
2. **本端确实存在一个可修的隐患**：`triggerImagePicker`（`mobile/src/services/images.ts`）
   原实现是「优先 `showPicker()`，抛错才降级 `input.click()`」。问题在于
   `showPicker()` 的成功返回**并不构成「选择器已弹出」的证据**：
   - WebKit 对无 picker 的控件按规范「静默什么也不做」（[WebKit #237192](https://bugs.webkit.org/show_bug.cgi?id=237192)
     评审串里明确讨论过这一语义，结论是 intentional）；
   - 它在 WebKit 上要求并**消耗**瞬时激活
     （`HTMLInputElement.cpp` 的 `window->consumeTransientActivation()`），
     与 `click()` 走 `FileInputType::handleDOMActivateEvent` 的
     「只检查 `processingUserGesture()` 而不消耗」语义不同。

   于是「showPicker 正常返回但什么都没弹」时，代码认为已触发、不再走 `click()`，
   失败被静默吞掉且没有任何信号 —— 表现为「点了没反应」。

## Alternatives considered

1. **保留双通道，只加超时兜底**（例如「showPicker 后 300ms 未见 change 就补一次 click」）。
   否掉：文件选择器是模态的，用户可能长时间在相册里挑图，`change` 迟迟不来；
   没有任何可靠的「选择器已弹出」信号可供计时，兜底必然误判 —— 要么漏补，
   要么在用户正挑图时二次派发。**用一个不可观测的信号做判据，本质是把静默失败
   换了个地方发生。**
2. **按平台分流**（iOS 走 `click()`、Android 走 `showPicker()`）。
   否掉：需要 UA 嗅探，而 UA 嗅探在本仓是明确的坏味道；且两个平台的失败面
   并不与 UA 一一对应（Android WebAPK 与 Chrome 自定义标签行为不同）。
   更重要的是：分流并不能修复「showPicker 静默失败」这一根因，只是缩小了它的
   暴露面。
3. **改用 `<label for>` + 透明覆盖层**（社区对 iOS 的常见 workaround，例如
   flutter_file_picker 的 PR #1736 方案）。
   否掉：本仓的选图入口散布在 5 处（主会话、长文放大输入框、Sidechat、
   赛马、定时任务），其中多处是浮层内的菜单项，几何位置随锚点/键盘避让动态变化。
   改成覆盖层意味着每处都要重新做定位与命中测试，改动面与回归风险远大于收益；
   且该 workaround 针对的是「`.click()` 被完全拦截」的旧场景，而现状是
   `click()` 在绝大多数情况下工作正常（真机长期可用），根因不在此。
4. **收敛为单一 `click()` 通道（本方案）**。
   `click()` 的手势不足是**可观测**的（Blink 会打 console 警告并 return，
   不会静默假成功），且不额外消耗凭据。牺牲的是「优先现代 API」这一形式上的
   整洁，换来的是失败不再被吞。

## 结论

`triggerImagePicker` 收敛为单一派发通道 `input.click()`，`showPicker()` 不再被调用；
同时保留既有的两条纪律（派发严格先于触觉反馈、浮层收起延迟 30ms）。

顺带修正一处**反向**隐患：原打算在 `!input.isConnected` 时提前 return，
实测依据（WebKit `WKFileUploadPanel.mm` 在元素不可见时回退用 `lastInteractionLocation`
作锚点）表明脱离文档的 input **仍可能正常唤起**，提前 return 会凭空造出一个新的
静默失败面，故改为「照常派发 + 记一条 warn 留痕」。

**影响**：真机上「点了没反应」若仍复现，可据 `ui.picker` scope 的日志直接区分
「本端 ref 悬空」与「内核层静默忽略」，不必再靠猜。

**回归守卫**（`mobile/src/services/images.test.ts` / `SessionPage.photo.test.tsx`，
均已验证可红）：`showPicker` 一次都不被调用；派发严格先于触觉反馈；
`input` 脱离文档时仍派发。任何人把双通道改回来，用例当场转红。
