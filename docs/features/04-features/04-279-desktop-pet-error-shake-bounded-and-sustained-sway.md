# 4.279 桌面萌宠报错态高频抽搐消除与有界报警震颤及持续动效地板（2026-09-28）

## 业务背景与用户诉求

用户在桌面端运行会话发生手动打断或执行异常时，截图标注桌面伴随萌宠机器人（SlotBot）与头顶气泡（显示「中断报错：PWA与fclash代理冲突 / 任务已被手动打断」）反馈：
> 「有报错时这个机器人一直快速抖动不停， 像抽风了」

经排查与真机测量，该问题属于典型的**动效生命周期与持续状态解耦遗漏（功能设计遗漏收口）**：
- **状态属性认知偏差**：会话处于执行报错（`status === 'error'`）或手动打断（`interrupted === true`）在数据模型中属于**持续态（Persistent State）** —— 只要用户尚未重新发起指令或在看板中查看标读该会话，主进程 `PetWindow.syncStatus()` 就会依据看板泳道（`boardSessionLane`）持续将心境判定为 `mood = 'error'`；
- **动效设计过度与无界循环**：`resources/slotbot/pet.html` 将报错动效粗暴声明为 `#stage.mood-error #body { animation: pet-error-shiver 0.35s ease-in-out infinite; }`；0.35s 的周期（$\approx 2.86\text{ Hz}$）伴随 $\pm 2\text{px}$ 横向位移与 $\pm 3^\circ$ 旋转；在持续态下，整窗以接近 $3\text{ Hz}$ 的高频无休止横向震颤（真机探针实测 2 秒内横向零穿越高达 21~27 次），叠加两层阴影滤镜持续重绘，不仅造成巨大的眼睛认知负担与卡死抽搐感，且在长时间挂起时极易引发用户的视觉反感。

---

## 核心设计与落地方案

### 1. 动效通道解耦：即时报警与持续态物理分流（`resources/slotbot/pet.html`）

彻底打破「报错 = 永远高频震颤」的错误绑定，建立分层动效状态机：

```
会话异常 / 打断
      │
      ▼
进入报错心境 (setMood('error'))
      │
      ├─► 一次性有界报警：.error-alarm 类挂载 0.9s（pet-error-alarm 0.9s 1，5 次衰减震颤后归位）
      │
      └─► 持续态平缓表达：mood-error 类常驻（pet-error-sway 2.4s infinite，缓慢不安摇摆 ±1.3px/±1.3°）
            + 面屏 LED 静态红叉（.eye-error）
            + 轻烟雾优雅升腾（#smoke-puff 1.6s infinite）
            + 头顶气泡红徽章（#icon-badge.kind-error）
```

- **持续态缓慢不安轻摆（`pet-error-sway`）**：
  ```css
  #stage.mood-error #body,
  #stage.status-error #body {
    animation: pet-error-sway 2.4s ease-in-out infinite;
  }
  @keyframes pet-error-sway {
    0%, 100% { transform: translate(0, 0) rotate(0deg); }
    30% { transform: translate(-1.3px, 0.6px) rotate(-1.3deg); }
    70% { transform: translate(1.3px, 0.6px) rotate(1.3deg); }
  }
  ```
  将周期从 0.35s 放宽至 2.4s（达到持续动效安全地板 $\ge 0.8\text{s}$），幅度收敛为 $\pm 1.3\text{px} / \pm 1.3^\circ$，横向位移穿越频率降低 95%，营造「机器故障但安静等待检修」的低落氛围，绝不抽搐。
- **入态一次性有界报警（`pet-error-alarm`）**：
  ```css
  #stage.error-alarm #body {
    animation: pet-error-alarm 0.9s cubic-bezier(0.36, 0.07, 0.19, 0.97) 1;
  }
  @keyframes pet-error-alarm {
    0% { transform: translate(0, 0) rotate(0deg); }
    12% { transform: translate(-2.5px, -1px) rotate(-3deg); }
    26% { transform: translate(2.5px, 0) rotate(3deg); }
    40% { transform: translate(-2.2px, 1px) rotate(-2.4deg); }
    54% { transform: translate(2.2px, -1px) rotate(2.4deg); }
    68% { transform: translate(-1.6px, 0.6px) rotate(-1.6deg); }
    82% { transform: translate(1.5px, -0.6px) rotate(1.5deg); }
    100% { transform: translate(0, 0) rotate(0deg); }
  }
  ```
  在进入心境瞬间以 0.9s 快速左右摆动 5 次（幅度依次由 $2.5\text{px} \to 2.2\text{px} \to 1.5\text{px} \to 0\text{px}$ 阻尼衰减），提供干脆醒目的「出事了」提醒，播完立即归零。

### 2. 特异性与源序精准编排（CSS Source-Order Cascade）

`#stage.error-alarm #body` 与 `#stage.mood-error #body` 在 CSS 特异性权重上完全相同（均为 `(2, 1, 0)`：两个 ID 选择器 `#stage`、`#body` 加一个类选择器）。依据 CSS 层叠规则：
- **报警规则必须严格声明在持续态规则之后**，确保在 `.error-alarm` 类存在的 900ms 窗口期内，CSS `animation` 属性由报警震颤独占并整条替换慢摆，二者不会在 `transform` 上发生属性冲突或撕裂；
- 900ms 计时器到达摘除 `.error-alarm` 类后，层叠规则自动无缝回落到慢摆动画。

### 3. JS 状态机生命周期闭环与同值短路（`resources/slotbot/pet.html`）

- **常量成对约束**：声明 `var ERROR_ALARM_MS = 900;`，与 CSS 动画时长严格保持像素与毫秒级对账；
- **入态重排起播**：在 `setMood('error')` 分支中清理遗留计时器，通过 `void stage.offsetWidth;` 强制触发样式重排（Reflow），确保即使用户在不同会话间快速切回报错态，报警动画也能确定性重新起播；
- **同值短路防抖**：`setMood()` 保留 `if (!mood || mood === currentMood) return;` 守卫，主进程持续轮询或元数据变动重复推送相同 `'error'` 信号时被原子短路，绝不重新激活动画。

---

## 验证与测试防线

### 1. 真实 Electron 时间轴 seek 动效探针（`scripts/pet-error-anim-probe.cjs`）

走真实 `pet-preload.cjs` 并在 Chromium 内由 `webContents.send('pet:mood', 'error')` 触发，通过 `Animation.currentTime` 对时间轴进行确定性步进采样（克服离屏窗口定时器被操作系统后台节流到 166ms 的虚假采样缺陷）：
- **基线对照（修复前旧实现）**：
  - 存在无限高频动画：`pet-error-shiver 350ms infinite @body`；
  - 2.4s 观察窗内横向零穿越高达 **27 次**，持续振幅达 $4\text{px}$；
- **终态验证（修复后新实现）**：
  - 无限高频动画违例数归零（`noFastInfiniteAnim: true`）；
  - 持续态周期正确解析为 2400ms（`sustainedIsSlow: true`）；
  - 2.4s 观察窗内横向零穿越仅为 **1 次**（$\le 4$ 判据全通，`sustainedSlowEnough: true`）；
  - 报警震颤在入态期产生 5 次穿越（$\ge 4$，`alarmAudible: true`），900ms 结束后 `.error-alarm` 类精准摘除，body 上仅存 `pet-error-sway` 单一动画；
  - 8 项探针判据全部 PASS。

### 2. 静态动效守卫测试（`src/main/pet/petPageAnimation.test.ts`）

新增 7 项断言，覆盖 5 条核心设计规则（R1~R5），并逐一完成契约 203 可失败性反例自检：
1. **反例 1（改回 0.35s infinite 震颤）** → R1 与 R2 双重精确报错转红；
2. **反例 2（报警震颤误配 infinite）** → R3 精确报错转红；
3. **反例 3（删掉报警震颤伪造静态）** → R3、R4、R5 三项断言联合报错转红；
4. **反例 4（报警规则颠倒声明在持续态之前）** → R4 源序检查精确报错转红；
5. **反例 5（JS 摘类时长与 CSS 动画时长不一致）** → R5 成对校验精确报错转红；
6. **反例 6（移除 setMood 同值短路）** → R5 状态机守卫精确报错转红；
7. 还原终态：7 项测试 100% 绿灯全通。

### 3. 2× DPR 视口离屏实拍核验

截取慢摆一个完整周期内 4 个关键相位（0ms, 600ms, 1200ms, 1800ms）的高清离屏渲染图像：
- 机器人身体完整居中、LED 红叉表情与微光阴影清晰锐利；
- 左右最大偏移完全收拢在 $1.3\text{px}$ 呼吸范围内，无任何视口边缘裁切或突变。

---

## 研发规范沉淀

根目录 `AGENTS.md` 沉淀第 258 条契约：
> **桌面萌宠报错态高频抽搐消除与有界报警震颤及持续动效地板契约（强制）**：桌面萌宠（`resources/slotbot/pet.html`）处于报错（`mood-error` / `status-error`）状态时属于由会话异常挂起驱动的持续态，机身（`#body`）严禁挂载无休止的高频循环抖动动效（全页所有持续性 `infinite` 动效周期必须满足安全地板 $\ge 0.8\text{s}$）；报错震颤仅允许作为入态时的一次性有界报警（`error-alarm`，$\le 1.0\text{s}$ 阻尼衰减后播完即停，JS 摘类时限必须与 CSS 动画时长严格成对）；持续性的报错异常信号必须交由面屏 LED 红叉眼、轻烟雾（`#smoke-puff`）、头顶气泡红徽章与低幅慢摇（`pet-error-sway`，2.4s 窗内横向穿越 $\le 4$ 次）共同承担；报警规则必须声明在持续态规则之后依靠源序生效，`setMood()` 必须包含同值短路守卫防止持续信号反复重播震颤。

> [← 返回功能索引](../index.md)
