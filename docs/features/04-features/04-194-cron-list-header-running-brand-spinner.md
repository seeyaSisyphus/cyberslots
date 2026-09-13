# 4.194 定时任务列表标题全局运行中 BrandSpinner 动效指示（双端对齐 · 桌面 ScheduledView 与手机端 CronSheet · 非编辑态感知后台任务执行 · 编辑态互斥防歧义）

## 1. 业务背景与用户诉求

在 CyberSlots 的自动化任务体系中，定时任务（Cron）支持按照设定的时间周期或单次时刻在后台静默触发执行。定时任务触发后，可能以独立无头会话（Headless Session）方式运行，也可能绑定至特定上下文会话中排队派发。

此前，用户在桌面端（`ScheduledView`）或移动端（`CronSheet`）打开定时任务管理抽屉/面板时，遇到了状态感知上的设计遗漏：
- **列表视角缺乏全局执行感知**：当有长耗时任务（如代码巡检、多模型赛马、数据同步）正在后台运行时，用户在面板顶部的列表标题（「定时任务 (N)」）处无法直观获知系统是否有任务正在运行，容易误以为所有任务均处于静止待命状态；
- **编辑态语义容易混淆**：当用户点击某一任务进行编辑时，面板顶栏标题切换为具体任务的操作语义（「编辑定时任务」）；若此时全局仍有其他任务在跑，如果在编辑态标题旁继续展示 loading 指示，极易让用户误以为「当前正在保存或提交正在编辑的这个任务」，产生严重的语义倒错与操作疑虑。

---

## 2. 根因剖析与功能设计遗漏

深入排查双端定时任务列表与表单的状态机，确认该问题属于**自动化管理面板全局运行态指示的功能设计遗漏与多端一致性收口**：

### 2.1 功能设计遗漏：列表视图顶层缺乏全局运行中聚合指示
- 原设计仅在具体的单个任务行卡片内部展示最近一次执行结果（成功/失败），或在主界面侧栏/总控台展示相关会话的进行态；
- 定时任务管理弹窗/抽屉作为定时任务的专属控制中心，其顶层 Header 缺乏对所有任务在途运行实例（`cronRuns`）的全局聚合感知。

### 2.2 交互状态机边界：列表态与编辑态的指示互斥
- 面板 Header 属于动态复合容器：在未编辑状态下展示「定时任务 (任务总数)」，表达全局列表概览；在编辑状态下展示「新建定时任务」或「编辑定时任务」，表达表单上下文；
- 全局任务的运行态指示（`BrandSpinner`）必须严格受控于**非编辑态（`!editing`）**，在进入编辑态时自动静默隐藏，确保 Header 图标语义精准无歧义。

---

## 3. 核心落地细节

针对上述设计遗漏，在桌面端与移动端实施了双端完全同构的标题栏运行态指示器：

### 3.1 桌面端 `ScheduledView.tsx` 响应式运行态挂载
1. **全局运行态衍生订阅**：
   - 订阅 `useChatStore` 的 `cronRuns` 状态集合，通过纯函数逻辑精准计算是否存在运行中 run：
     ```tsx
     const anyRunning = useChatStore((s) => s.cronRuns.some((r) => r.status === 'running'));
     ```
2. **列表标题 BrandSpinner 动效挂载**：
   - 在弹窗头部标题栏文本右侧挂载 13px 品牌动画指示器：
     ```tsx
     <span className="truncate">{title}</span>
     {!editing && anyRunning && <BrandSpinner size={13} className="shrink-0" />}
     ```
   - 严格遵循 `!editing` 门禁，当切换至任务编辑表单时指示器即刻淡出隐藏。

### 3.2 移动端 `CronSheet.tsx` 跨端同构与规范对齐
1. **移动端 `anyRunning` 状态订阅**：
   - 在移动端贴底抽屉（`Sheet dock`）中同构读取 `cronRuns` 状态：
     ```tsx
     const anyRunning = cronRuns.some((r) => r.status === 'running');
     ```
2. **顶栏标题行内混排**：
   - 在移动端抽屉 Header 标题后方紧随展示 13px `BrandSpinner`：
     ```tsx
     <div className="flex items-center gap-2">
       <span className="text-base font-semibold text-ink">{title}</span>
       {!editing && anyRunning && <BrandSpinner size={13} />}
     </div>
     ```
   - 严格遵守 `AGENTS.md`「会话状态图标统一映射」规范：进行中语义统一采用 Lv1 `BrandSpinner`，行内推荐 12~13px，严禁通用 spinner。

---

## 4. 关键改动文件清单

- `src/renderer/src/components/ScheduledView.tsx`：桌面端定时任务管理弹窗引入 `anyRunning` 监听，非编辑态标题旁展示 13px `BrandSpinner`
- `mobile/src/components/CronSheet.tsx`：移动端定时任务贴底抽屉引入 `anyRunning` 监听，非编辑态标题旁展示 13px `BrandSpinner`
- `docs/features/04-features/04-09-cron.md`：更新桌面端定时任务功能文档
- `docs/features/04-features/04-95-mobile-cron.md`：更新移动端定时任务功能文档

---

## 5. 验证结果

1. **类型检查**：
   - 桌面端：`npm run typecheck`（Node + Web 双配置）100% 零错误通过。
   - 移动端：`npx tsc --noEmit -p mobile/tsconfig.json` 全绿通过。
2. **单元测试**：
   - `src/renderer/src/components/cron/cronFmt.test.ts` 全量 30/30 项测试通过。
   - 移动端生产打包 `npm --prefix mobile run build` 成功完成。
