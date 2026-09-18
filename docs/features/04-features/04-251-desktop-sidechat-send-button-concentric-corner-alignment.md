# 4.251 桌面端 Sidechat 发送按钮与输入框边缘同心圆角贴合度收口（2026-09-18）

## 业务背景与用户诉求

用户在桌面端使用 Sidechat（分支对话）迷你输入框时，对比主对话（Composer）截图标注并反馈视觉几何贴合问题：
> “sidechat发送按钮和输入框边缘圆角贴合程度不如主对话的，发送按钮和边框距离和主对话的不一样”

经排查与几何测量：
1. **同心圆心脱节与不对称间隙**：
   - 主对话（`Composer.tsx`）输入卡片外框为 $R_{\text{outer}} = 24\text{px}$（`rounded-[24px]`），发送按钮为 $32\text{px} \times 32\text{px}$ 正圆（$R_{\text{btn}} = 16\text{px}$）。底栏采用 `pr-2 pb-2`（右内边距 $8\text{px}$、底内边距 $8\text{px}$）。按钮圆心到外框右边缘与底边缘的物理距离均为 $8 + 16 = 24\text{px}$，与外框圆角圆心 $(24\text{px}, 24\text{px})$ **100% 绝对重合**，外边框与按钮边缘之间形成全角度恒定 $8.00\text{px}$ 的同心圆环带（遵循契约 111 同心圆环律）；
   - 桌面端 Sidechat（`SideChatPanel.tsx`）在外框升级为 `rounded-[24px]` 时，底栏遗留了历史写的 `px-3 pb-2.5`（右内边距 $12\text{px}$、底内边距 $10\text{px}$）：
     - 发送按钮到右边框距离为 $12\text{px}$、到底边框距离为 $10\text{px}$，上下左右不对称且明显大于主对话的 $8\text{px}$；
     - 按钮圆心偏离至 $(28\text{px}, 26\text{px})$，与外角圆弧圆心 $(24\text{px}, 24\text{px})$ 严重错位，对角线间隙拉大至 $\sqrt{28^2+26^2} - 16 - (24\sqrt{2}-24) \approx 38.21 - 16 - 9.94 = 12.27\text{px}$，导致视觉上按钮向内缩进、边缘圆角无法贴合。
2. **弹性保护缺失与原生属性违规**：
   - Sidechat 底栏发送与中止按钮漏传 `shrink-0`，在右侧 Dock 面板被拖拽变窄时存在被压缩形变的隐患；
   - 按钮此前违规使用了原生 HTML `title={t('send')}` 与 `title={cancelling ? t('stopping') : t('stop')}` 属性，未接入项目标准的 `<Tip content={...}>` 统一悬浮提示组件（违反全局 Tooltip 规范）。

本轮改造遵循黄金判据判定为**功能设计遗漏与双端几何规范收口**：将桌面端 Sidechat 底栏内边距精准校准为与主对话同构的 `px-2 pb-2`，恢复 100% 同心圆弧贴合与 $8.00\text{px}$ 恒定环带，并补齐 `shrink-0` 弹性保护与 `<Tip>` 统一组件。

---

## 核心设计与落地方案

### 1. 底栏内边距同构校准与同心圆环律对齐（`src/renderer/src/components/SideChatPanel.tsx`）

将底栏容器由旧版的 `px-3 pb-2.5` 更新为：
```tsx
<div className="flex items-center gap-1.5 px-2 pb-2">
```

#### 几何推导与绝对重合验算
- **外框几何**：$R_{\text{outer}} = 24\text{px}$，圆角圆心位于距外框边缘 $(24\text{px}, 24\text{px})$ 处；
- **右侧发送/中止按钮**：
  - 尺寸：$32\text{px} \times 32\text{px}$（$R_{\text{btn}} = 16\text{px}$）；
  - 右边距：`pr-2` = $8\text{px}$，底边距：`pb-2` = $8\text{px}$；
  - 按钮圆心坐标：$X = 8 + 16 = 24\text{px}$，$Y = 8 + 16 = 24\text{px}$；
  - **同心验证**：$\Delta X = 0\text{px}, \Delta Y = 0\text{px}$，圆心 100% 绝对重合，全向环带间距 $\Delta R = R_{\text{outer}} - R_{\text{btn}} = 24 - 16 = 8.00\text{px}$，与主对话完全同构；
- **左侧相册/附件按钮**：
  - 尺寸：$32\text{px} \times 32\text{px}$（$R_{\text{btn}} = 16\text{px}$）；
  - 左边距：`pl-2` = $8\text{px}$，底边距：`pb-2` = $8\text{px}$；
  - 按钮圆心坐标：$(24\text{px}, 24\text{px})$，左下角同获 $8.00\text{px}$ 绝对同心圆环贴合；
  - 内部图标 `ImageIcon size={15}`，左留白 $8.5\text{px}$，图标左墨迹在 $X = 8 + 8.5 = 16.5\text{px}$，与上方 `textarea px-4`（$X = 16\text{px}$）文字左边缘自然贯通。

### 2. 按钮弹性保护与 `<Tip>` 组件统一收归（`SideChatPanel.tsx`）

- **`shrink-0` 弹性保护**：
  在 `addImage` 按钮、`cancel` 中止按钮及 `send` 发送按钮上统一挂载 `shrink-0`，确保在右侧 Dock 面板被用户拖拽收窄至极端宽度时，按钮始终保持 $32\text{px} \times 32\text{px}$ 正圆，绝不变形扁缩；
- **消除原生 HTML `title` 属性**：
  彻底移除 `title={t('send')}` 与 `title={cancelling ? t('stopping') : t('stop')}`，全量接入项目自研 `<Tip content={...}>` 悬浮组件，与主对话 `Composer.tsx` 交互反馈一致；
  ```tsx
  {busy ? (
    <Tip content={cancelling ? t('stopping') : t('stop')}>
      <button
        onClick={() => void useChatStore.getState().cancelSession(sessionId)}
        disabled={cancelling}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ink text-bg transition hover:opacity-80 disabled:opacity-80"
      >
        {cancelling ? <BrandSpinner size={14} color="var(--bg)" /> : <Square size={13} fill="currentColor" />}
      </button>
    </Tip>
  ) : (
    <Tip content={t('send')}>
      <button
        onClick={send}
        disabled={!text.trim() && attachments.length === 0}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent text-white transition hover:opacity-90 disabled:opacity-30"
      >
        <ArrowUp size={15} />
      </button>
    </Tip>
  )}
  ```

---

## 研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md`【双端 Sidechat 分支输入框圆角同构与幽灵语音按钮契约（强制）】第 103 条中强化补充同心圆环律对齐要求：
- 桌面端 Sidechat 底栏必须严格遵循同心圆环律（`px-2 pb-2`，严禁遗留 `px-3 pb-2.5` 导致按键偏心脱节），使 32px 正圆发送与相册按钮（$R_{\text{btn}}=16\text{px}$）与 24px 外框圆角达成全向恒定 $8.00\text{px}$ 同心圆环贴合；
- 按钮全量挂载 `shrink-0` 防挤压变形，并统一接入 `<Tip>` 组件禁止原生 `title` 属性。

---

## 验证与回归

1. **几何与视觉对齐验证**：
   - 验证桌面端 Sidechat 面板输入卡片右下角，发送按钮到右边框、底边框距离均为 $8\text{px}$；
   - 按钮圆弧与外框圆角同轴同心，圆环间隙全角度恒定 $8\text{px}$，与主对话完全一致；
   - 悬停发送按钮与中止按钮，自绘 `<Tip>` 正常弹出，无浏览器原生黄色小框干扰。
2. **自动化测试套件回归**：
   - 运行 `npx vitest run --exclude ".claude/**" src/renderer/src/components/Composer*`：7 个测试文件 16 项单测全量通过；
   - 运行 `npx vitest run --exclude ".claude/**" mobile/src/pages/SessionPage.sidechat.test.tsx`：2 项分支测试全量通过；
   - 运行 `npm run typecheck`（Node + Web 双配置 + 517 个 hooks-guard 文件 + 908 个 check-reuse 文件）：全部零警告零错误通过。
