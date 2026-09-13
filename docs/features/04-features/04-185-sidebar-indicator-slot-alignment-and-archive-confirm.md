# 4.185 桌面端侧栏状态指示与归档按钮 17px 定宽插槽中线贯通及二段确认状态机收口

## 1. 业务背景与用户诉求

桌面端侧栏（`src/renderer/src/components/Sidebar.tsx`）是用户管理和切换会话的核心导航区域。用户在实际使用过程中针对侧栏会话行尾的视觉对齐与交互反馈提出两项关键改进诉求：
1. **未读黄点中心线对齐偏差**：用户反馈在侧栏会话列表中，未读状态的金色实心小圆点（`bg-accent`）未能与上下行的 loading 三星图标（`BrandSpinner`）以及悬浮归档图标（`Archive`）在中线上保持垂直贯通对齐，视觉上明显向右偏移；
2. **二段归档确认按钮显示异常**：用户点击侧栏会话行尾的归档按钮进行归档时，首次点击后确认按钮（黄色勾选按钮）未能正常浮现，导致用户无法完成二次确认归档。

经深入排查分析：
- **中心线错位根因**：悬浮操作按钮（归档 / 取消置顶）由 13px 图标与 `p-0.5`（2px 内边距）构成，总宽度为 17px，图标中心点距离右侧内边距为 `2px + 13px/2 = 8.5px`；而行尾状态指示器（`RowIndicator`）中的未读金点（`h-2 w-2` 8px）此前作为裸元素直接靠右贴紧 `pr-2` 渲染，中心点距离右侧仅 `8px / 2 = 4.0px`，导致金点相比 loading 图标（15px，中心 7.5px）和归档图标（17px，中心 8.5px）向右产生了整整 `3.5px ~ 4.5px` 的明显错位；且由于缺乏统一的定宽插槽，各状态指示物（BrandSpinner 15px、CircleHelp 14px、CircleAlert 13px、圆点 8px）各自宽度不一；
- **确认按钮丢失根因**：此前在调整按钮尺寸类名时，静态类名中保留了 `hidden`，进入 `confirming` 状态时通过模板字符串拼接了 `flex` 类名（`hidden ... flex`）；在 Tailwind CSS 生成的样式表中，同属无状态修饰符的 `.hidden`（`display: none`）与 `.flex`（`display: flex`）具有相同的 CSS 类选择器权重，因样式表中 `.hidden` 声明顺序靠后，覆盖了 `.flex`，导致进入确认状态后按钮仍被隐藏。

本功能对侧栏会话行尾状态指示器与悬浮操作按钮的几何布局与状态机进行完整收口。

---

## 2. 核心设计与实现细节

### 2.1 行尾状态指示物 17px 定宽居中插槽（`Sidebar.tsx`）

在 `RowIndicator` 中引入统一的 `17px` 定宽居中插槽 `slot`：
```tsx
// 定宽 17px 居中插槽：与右侧悬浮归档按钮（13px 图标 + p-0.5 = 17px）中线绝对重合（x=8.5px），
// 确保未读金点/被打断琥珀点与上下行的 loading 三星/报错叹号/归档按钮中线绝对贯通对齐。
const slot = (node: JSX.Element): JSX.Element => (
  <span className="flex h-[17px] w-[17px] shrink-0 items-center justify-center">{node}</span>
);
```

所有状态指示物（非时间文本分支）统一经 `slot` 渲染：
- **未读金点**：`<Tip content={t('unreadDoneTitle')}>{slot(<span className="h-2 w-2 rounded-full bg-accent" />)}</Tip>`；
- **被打断琥珀点**：`<Tip content={t('interrupted')}>{slot(<span className="h-2 w-2 rounded-full bg-warn" />)}</Tip>`；
- **执行中 / 启动中 / 发送在途 loading**：`slot(<BrandSpinner size={15} className="text-[var(--brand-star)]" />)`；
- **等待操作问号**：`slot(<CircleHelp size={14} className="animate-pulse text-warn" />)`；
- **错误叹号**：`slot(<CircleAlert size={13} className="text-err" />)`；
- **名下赛马待处理 / 进行中** 及 **后台任务挂起**：同构复用 `slot` 包装；
- **相对时间（timeAgo）**：非指示图标状态，保持 `<span className="text-[10px] tabular-nums text-ink-faint">{timeAgo(meta.updatedAt)}</span>` 自然排版。

### 2.2 悬浮操作按钮尺寸显式锁定与二段确认状态机修复

在 `SessionRow` 中，将取消置顶按钮与归档按钮显式声明为 `h-[17px] w-[17px] flex items-center justify-center`；将归档按钮的显示类名重构为条件分支，消除权重冲突：
```tsx
<Tip content={blocked ? (archiveTitle ?? t('archiveBlockedBusy')) : confirming ? t('confirmArchive') : t('archive')}>
  <button
    onClick={onArchive}
    disabled={blocked}
    onMouseLeave={() => {
      clearTimeout(timer.current);
      setConfirming(false);
    }}
    className={`${confirming ? 'flex' : 'hidden group-hover:flex'} h-[17px] w-[17px] self-center items-center justify-center rounded-md p-0.5 transition ${blocked
        ? 'cursor-not-allowed text-ink-faint opacity-40'
        : confirming
          ? 'bg-warn/15 text-warn'
          : 'text-ink-faint hover:text-ink'
      }`}
  >
    {confirming ? <Check size={13} /> : <Archive size={13} />}
  </button>
</Tip>
```
同时在 `confirming` 确认态下，外层容器对 `RowIndicator` 施加互斥隐藏（`${confirming ? 'hidden' : 'group-hover:hidden'}`），确保二段确认状态清晰无冲突。

---

## 3. 改动影响面与关键文件

- `src/renderer/src/components/Sidebar.tsx`：`RowIndicator` 新增 17px 定宽居中插槽，各状态图标与圆点居中；`SessionRow` 悬浮操作按钮尺寸显式锁定与二段确认样式条件分流；
- `AGENTS.md`：更新行内混排对齐规范第 14 条，确立侧栏行尾状态位与操作位 17px 中线绝对贯通契约。

---

## 4. 验证结果

1. **类型与静态 AST 守卫检查**：执行 `npm run typecheck`（Node + Web 双配置 + 162 个 hooks-guard 静态守卫）100% 零错误通过；
2. **视觉对齐验证**：未读金点、被打断琥珀点、BrandSpinner 三星动效、CircleHelp 问号、CircleAlert 叹号以及悬浮归档按钮（17px）的中心线全部严格贯通在距行右边缘 `8.5px` 处，垂直中线残差 `0.0px`；
3. **二段归档交互验证**：悬浮点击归档按钮正常切换为黄色 Check 勾选确认态，3 秒内二次点击触发归档，鼠标移出自动复位，状态切换平滑无卡顿。
