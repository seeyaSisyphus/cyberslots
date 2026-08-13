# 七、执行纪律（用户规矩，必须遵守）

- 阶段门禁：写码 → typecheck → 运行验证（ComputerUse 真机实测）→ commit → 下一步
- 三思而后行；代码优雅、模块化、易维护、可拓展、零隐藏 bug；「只给一次机会，要一次跑通」
- 本地 commit 自动做，push 需用户确认
- 圆角体系：模态 rounded-2xl / 卡片面板 rounded-xl / 按钮输入 rounded-lg / 小件 rounded-md；阴影：模态 2xl / 下拉 lg / 卡片 sm；交互都带 transition
- **行内混排纵向对齐规范（强制，纯 UI 代码必查）**：单行混排「图标/刻度/BrandSpinner/徽章 chip/按钮 + 不同字号、不同字体（sans/mono）文字」时禁止 `items-center` 按盒高各居中、禁止 `leading-none` 修混字号（sans/mono ascent 比例不同，em 盒居中 ≠ 基线对齐，实测更糟）。统一配方：行容器 `items-baseline`；非文本项（图标/刻度/徽章/BrandSpinner/按钮）一律 `self-center`；行内最高项不是文字（图标按钮 19/20px、或定高行）时主文本 span 行高设为行高（如 `leading-[20px]`）让文本盒填满行，否则 baseline 文本组顶格打包、图标却居中必错位；svg 直子图标按钮 `flex items-center justify-center`；输入框胶囊 `vertical-align: text-top` + 内部小字 `line-height:1`；聊天内联代码胶囊 `inline-block + line-height:1` + `vertical-align: 0.10em`（禁 overflow 非 visible，超长用 max-width 盒内换行兜底）。探针实测基线 delta = 0、图标/文本中心差 ≤1px。**规范全文 SSOT 见 AGENTS.md「行内混排对齐规范（强制）」一节**，改任何一处渲染行先查该节；BrandSpinner 相位已由 animationstart 钉零全局同步，勿在实例上重算 delay（见 §4.22）。
- 新增用户可见文案必须进 i18n 字典（zh + en 两份）
- UI 疑问随时问用户，无疑问自动执行不停顿

> [← 返回总览](index.md)
