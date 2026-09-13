# 4.172 移动端通知 Tab 栏目移除与 4-Tab 黄金等分布局

## 1. 业务背景与设计决策

移动端首页顶部分段导航（Segmented Tab）原规划 5 个分区：`会话 (Sessions)`、`待审批 (Approvals)`、`通知 (Alerts)`、`定时任务 (Crons)`、`用量 (Usage)`。

在移动端真实人机协同与消息流转链路中，该「通知」Tab 暴露出严重的信息冗余与体验矛盾：
1. **关键动作全被相邻功能截胡**：
   - AI Agent 需要人类决策的动作（权限授权、计划评审、脚本拦截），全部由带红色数字角标的「待审批」Tab 承载；
   - 任务完成、异常报错与提问，经由手机系统级 Web Push（OS 系统通知栏）直接呼出并一键跳入会话；
   - 首页会话列表中，对话活跃状态（`BrandSpinner` 停转）、更新时间与未读金点直观可见；
   - 定时任务的执行记录与调度在「定时任务」Tab 中一目了然。
2. **交互深度极度单薄**：
   - 整个通知列表仅有「全部已读」一个顶栏按钮，卡片本身仅展示标题、正文与相对时间，点击仅跳转到会话，缺乏分类筛选与有效交互，沦为已读日志堆。
3. **顶栏视口排版严重内卷**：
   - 手机 375px~412px 常见窄屏下，5 个 Tab 等分导致单个 Tab 宽度被严重挤压至 60~68px；
   - 英文标签被迫将 13 字符的 `Notifications` 严苛压缩为 6 字符的 `Alerts` 才能勉强防截断；中文 4 字标签与边距呼吸留白紧绷。
4. **与桌面端心智倒置**：
   - 桌面端宽屏环境均未在主侧栏开设顶级通知页面，而是收敛在标题栏右上角铃铛下拉浮层中；窄屏移动端反而将其设为一级导航。

经综合权衡，决定**彻底移除移动端通知 Tab**，主导航回归清晰纯粹的 **4-Tab 黄金等分** 布局（会话 · 待审批 · 定时 · 用量）。

---

## 2. 核心改动与架构设计

### 2.1 主导航收归 4-Tab 黄金等分
* **类型收拢**：`mobile/src/store/remoteStore.ts` 中的 `HomeTab` 类型由 5 项收拢为 4 项：
  ```ts
  export type HomeTab = 'sessions' | 'approvals' | 'crons' | 'usage';
  ```
* **导航项精简**：`mobile/src/pages/HomePage.tsx` 的 `TAB_KEYS` 彻底剔除 `notifications` 分区；移除 Tab 按钮上的通知未读金色圆点徽标。
* **排版释放**：4 个 Tab 分段在手机屏幕上达成 **25% 宽度等分**（单项宽度提升至 85px+），滑动高亮胶囊（`Segmented Track` + `pill`）平移更加舒展平稳，彻底根除英文压缩与中文局促感。

### 2.2 视图与冗余组件清理
* **列表视图移除**：移除 `HomePage.tsx` 中 `tab === 'notifications'` 条件分支、空状态占位及 `markAllRead` 处理函数。
* **组件重构解耦**：
  - 移除原 `mobile/src/components/NotificationCard.tsx` 中已无调用方的 `NotificationCard` 与会话定位逻辑；
  - 将原同文件维护的定时任务卡片提取解耦为独立组件 `mobile/src/components/CronCard.tsx`，保持职责单一纯粹。
* **国际化词条清理**：同步清理 `mobile/src/i18n/`（`types.ts` / `zh.ts` / `en.ts`）中已孤立的 `tabNotifications`、`markAsRead`、`noNotifications`、`noNotificationsHint` 键值。

### 2.3 底层推送与系统通知栏对账零损伤保真
* **RPC 消费保活**：`remoteStore` 依然接收主进程下发的 `notifications` 数组与 `notification.updated` 事件。
* **OS Web Push 对账不受影响**：`reconcilePushNotifications` 依然基于未读通知与待审批列表向 Service Worker 对账（用户在会话内阅读消息后，手机系统通知栏的对应 Push 依然会自动注销消除），底层推送闭环完整保真。

---

## 3. 涉及改动文件

* `mobile/src/store/remoteStore.ts`：`HomeTab` 联合类型缩减为 4 项。
* `mobile/src/pages/HomePage.tsx`：移除 `notifications` tab、徽标、列表渲染与已读操作。
* `mobile/src/components/CronCard.tsx`：新建文件，提取承载定时任务卡片组件。
* `mobile/src/components/NotificationCard.tsx`：彻底删除已废弃的通知卡片文件。
* `mobile/src/i18n/types.ts`、`mobile/src/i18n/zh.ts`、`mobile/src/i18n/en.ts`：清理无用通知词条。
* `mobile/src/pages/HomePage.tab.test.tsx`：单测适配 4 个 Tab 的切换测试。
* `AGENTS.md`：更新移动端 Tab 规范为 4 Tab 等分口径。

---

## 4. 验证结果

* **移动端构建**：`npm run --prefix mobile build` 构建成功无报错，静态分发目录 `resources/relay-server/mobile` 资源已同步重新预压缩。
* **单元测试**：`HomePage.tab.test.tsx` 校验 4 个 Tab 正常切换；全量运行 `npx vitest run mobile`，42 个测试套件、175 个单元测试全部 PASS。
* **静态类型与 Hook 守卫**：运行 `npm run typecheck`（Node + Web 双配置 + 193 文件 hooks-guard 检查）100% 通过。
