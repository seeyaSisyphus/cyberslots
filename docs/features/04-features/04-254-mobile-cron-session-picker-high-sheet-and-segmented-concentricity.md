# 4.254 移动端自动任务选择对话二级高抽屉压制与 Segmented 严格同心圆角收口

> 2026-09-18 落地 · 手机端（PWA `mobile/`）自动任务绑定对话选择器与分段选项卡体验收口：**① 二级高抽屉规范落地与物理压制（`high` 模式）**（依照 `AGENTS.md` 契约 91，`Sheet` 组件新增 `high` 规范模式，高度统一升级为 `h-[88vh] max-h-[88vh]`，遮罩提升至 `z-50`（`bg-black/50 backdrop-blur-sm`），几何上高出底层 `CronSheet` 一级抽屉 40px+ 并彻底遮蔽底层顶边，软键盘弹起自适应保持 88vh 扣减基准，根除露出一级抽屉顶线缺陷）；**② 双重圆角保护与直角溢出消除**（`Sheet` 卡片在 dock 模式统一收口 `overflow-hidden rounded-t-[20px]`，`SessionPickerSheet` 与 `RunDetailSheet` 毛玻璃 Header 补齐 `rounded-t-[20px]`，彻底根治直角 Header 冲破圆角造成的平顶直角假象）；**③ Segmented 分段选择器严格几何同心圆角收口**（依照契约 43 $R_{\text{inner}} = R_{\text{outer}} - \text{padding}$，`size="sm"` 内层高亮滑块与按钮由 `rounded-lg`（8px）校准为精确同心的 `rounded-[10px]`（12px - 2px = 10px），`size="md"` 容器内边距校准为 `p-1`（16px - 4px = 12px），实现全弧线 2px/4px 恒定等距平行，彻底解决胶囊滑块偏方、拐角留白断层与边缘圆角不匹配问题）。

---

## 背景与根因

用户在手机端配置自动任务（定时任务，`CronSheet`）绑定目标对话时，点击「选择对话」呼出对话选择弹层（`SessionPickerSheet`），截图标注并反馈两项严重的视觉瑕疵：「自动任务选择绑定对话的弹框没有顶部圆角，还比背景弹窗矮一点露出了一条线。创建时间和更新时间的胶囊选项卡的圆角和边缘圆角也不匹配。」

### 根因分析（黄金判据：功能设计遗漏与设计规范收口）

1. **二级抽屉规范未完整落地与高抽屉压制断层（功能设计遗漏）**：
   - 根目录 `AGENTS.md` 契约 91（移动端二级抽屉高抽屉压制与防底层透出契约）明文规定：在已有抽屉（如新建工作区、定时任务、导出）之上弹出的二级/子级全功能抽屉，卡片容器必须声明固定的高抽屉规格（`h-[88vh] max-h-[88vh]`）与 `z-50` 顶层遮罩（`bg-black/50 backdrop-blur-sm`），高抽屉卡片顶部（12vh）在几何上必须绝对高出并压制一级抽屉（18vh），从物理上彻底遮蔽一级抽屉 Header；
   - 此前 `SessionPickerSheet.tsx`（及 `RunDetailSheet.tsx`）在实现时遗漏了契约 91 规范，仅传入了 `h-[85vh]`，且底层 `Sheet.tsx` 未内置二级高抽屉模式，遮罩固定为与一级抽屉相同的 `z-40`；
   - 在移动端特定视口与长表单撑高场景下，底层 `CronSheet` 物理高度达到 ~85.2vh，而 `SessionPickerSheet` 仅为 85.0vh，高度恰好落后 3~5px，导致底层 `CronSheet` 顶部的细线（`border-t border-white/10` 与阴影轮廓）横贯暴露在顶边上方。
2. **直角毛玻璃 Header 溢出裁切顶部圆角（样式契约缺陷）**：
   - `SessionPickerSheet` 的顶部吸顶 Header（包含「选择对话」标题与关闭按钮）声明了毛玻璃不透明背景，但自身四角为直角；
   - 底层 `Sheet.tsx` 的卡片外框虽然设置了 `rounded-t-[20px]`，但缺省声明 `overflow-hidden`；
   - 结果 Header 的左右上方直角直接向外覆盖绘制，将父容器本应裁切的 20px 柔和圆角在视觉上强行抹平成直角，呈现为无顶部圆角的生硬平顶。
3. **Segmented 嵌套圆角未满足几何同心公式（设计规范收口）**：
   - 根目录 `AGENTS.md` 契约 43（圆角同心与药丸准入契约）强制要求嵌套容器内外圆角必须满足严格几何同心公式 $R_{\text{inner}} = R_{\text{outer}} - \text{padding}$；
   - 既有 `Segmented.tsx`（`size="sm"` 档位）外层容器为 `rounded-xl p-0.5`（$R_{\text{outer}} = 12\text{px}$，$\text{padding} = 2\text{px}$），内部白色滑块与选项按钮却硬编码为 `rounded-lg`（$8\text{px}$）：
     $$12\text{px} - 2\text{px} = 10\text{px} \neq 8\text{px}$$
   - 导致内层高亮滑块形态显著偏方、圆角过小，拐角处滑块与外层底槽边缘的留白骤增且曲率脱节，内外两条圆弧极不平行，产生明显的非同心失调感；右侧同行的日期范围过滤胶囊又全量采用 `rounded-xl`，更放大了左侧分段选择器内部滑块的偏方违和感。

---

## 落地细节

### ① Sheet 核心底座支持二级高抽屉 `high` 模式（`mobile/src/components/Sheet.tsx`）

- **扩展 `high?: boolean` 规范模式**：
  - `SheetProps` 显式开放 `high?: boolean` 属性，作为契约 91 二级高抽屉标准实现的 SSOT 出口；
  - **顶层遮罩压制**：`high` 模式下遮罩类名自动切换为 `fixed inset-0 z-50 flex items-end justify-center bg-black/50 backdrop-blur-sm`，遮罩层级与暗度全面压过一级抽屉（`z-40 bg-black/45`）；
  - **固定 88vh 规格与防溢出**：卡片类名自动挂载 `h-[88vh] max-h-[88vh] overflow-hidden rounded-t-[20px]`，高度几何上高出底层一级抽屉 40px+，顶部物理绝对压制；
  - **软键盘避让高度对账**：当软键盘弹出（`kbInset > 0`）时，`style.height` 与 `style.maxHeight` 严格保持 `calc(88vh - ${kbInset}px)` 动态扣减基准，彻底消除硬编码 82vh 导致的降级截断。

### ② SessionPickerSheet 与 RunDetailSheet 二级抽屉全面接入（`mobile/src/components/cron/`）

- **SessionPickerSheet 接入 high 模式**：
  - `<Sheet open={open} onClose={onClose} dock high portal dismissable={false} cardClassName="flex flex-col">`；
  - 彻底清除历史残留的 `h-[85vh]`，全面委托底层 `high` 模式以 `88vh` 稳固压制；
  - 顶部吸顶毛玻璃 Header 显式追加 `rounded-t-[20px]`，与父级卡片的 `overflow-hidden rounded-t-[20px]` 形成双重保险，彻底根治平直角问题。
- **RunDetailSheet 统一收口**：
  - 作为同处定时任务一级抽屉之上弹出的历史运行详情抽屉，同步升级为 `<Sheet ... dock high portal cardClassName="flex flex-col">`，Header 补充 `rounded-t-[20px]`，实现二级抽屉全链路规范一致。

### ③ Segmented 分段选择器几何同心算法收口（`mobile/src/components/Segmented.tsx`）

- **sm 档（默认小规格）严格几何同心**：
  - 外层容器保持 `rounded-xl p-0.5`（$R_{\text{outer}} = 12\text{px}$，$\text{padding} = 2\text{px}$）；
  - 内层高亮滑块与选项按钮由 `rounded-lg` 精确校准为 `rounded-[10px]`（$10\text{px} = 12\text{px} - 2\text{px}$）；
  - 在整段 90° 转角圆弧上，内部滑块与外层底槽边缘的法向间隙恒定绝对等于 2.0px，曲率中心与同心圆弧完美重合，滑块形态温润饱满，消除偏方尖角感。
- **md 档（大卡片规格）严格几何同心**：
  - 外层容器内边距由 `p-1.5`（6px）修正为 `p-1`（4px），外圆角保持 `rounded-2xl`（$16\text{px}$）；
  - 内层滑块与按钮保持 `rounded-xl`（$12\text{px}$）：
    $$16\text{px} - 4\text{px} = 12\text{px}$$
  - 达成两档规格的数学精确同心与苹果风排版平衡。

---

## 验证与测试保障

1. **自动化单测回归**：
   - `mobile/src/components/Sheet.keyboard.test.tsx`：新增「high 二级高抽屉（契约 91）：遮罩 z-50 顶层压制，卡片 overflow-hidden rounded-t-[20px]，键盘弹起按 88vh 扣减」专属用例（4/4 PASS）；
   - `mobile/src/components/Segmented.test.tsx`：更新严格同心圆角断言为 `rounded-[10px]`（3/3 PASS）；
   - `mobile/src/components/cron/SessionPickerSheet.test.tsx`：回归覆盖 6/6 PASS；
   - 移动端全量 135 个测试文件、691 项断言 100% 绿灯通过。
2. **全工程类型检查**：
   - `npm run typecheck`（Node + Web 双配置）无报错，AST Hook 守卫与符号复用检查 100% 通过。
3. **PWA 构建**：
   - `cd mobile && npm run build` 成功完成图标生成与生产产物打包，无警告报错。

---

> [← 返回总览](../index.md)
