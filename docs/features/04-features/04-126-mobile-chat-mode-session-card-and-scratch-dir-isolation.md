# 4.126 移动端普通对话与工作区会话元信息分流 · 阻断 scratch 临时目录 UUID 泄漏 · MessageSquare 对话气泡与 chat 语义重塑 · 项目分组与搜索/归档全链路收口

## 1. 需求与背景

用户在使用手机端（`mobile/` PWA / 手机浏览器）查看会话列表时发现，新建的非项目普通对话卡片第二行元信息直接暴露了一长串 36 位内部临时路径 UUID（如 `abda2dbb-388f-420d-a30d-0a6032375653`），并带有文件夹图标，破坏了产品质感与排版整洁度。

### 对比桌面端规范与移动端布局约束
- **桌面端规范**（`src/renderer/src/components/mission/SessionCard.tsx`）：早已有明确约定 —— *“纯聊天会话无归属，不渲染该行。”*；
- **移动端布局约束**：在移动端卡片中，第二行右侧承载着关键的相对时间戳（如“刚刚”、“10分钟前”）。如果直接隐藏整行，会导致卡片高度上下跳变、左右网格失衡。因此，左侧必须依据会话类型提供清晰、工整的语义标识。

---

## 2. 根因分析与黄金判据

- **黄金判据**：属于**功能设计遗漏与移动端会话元信息体验收口**。
- **底层引擎机制**：
  像 Codex、OpenCode 等底层 CLI 引擎在启动进程时，均强制要求提供物理工作路径（`cwd`）。因此当用户在前端新建非代码项目的普通对话时，主进程在后台自动为该会话创建了一个隔离的临时工作目录（scratch dir），路径类似于：
  `userData/scratch/abda2dbb-388f-420d-a30d-0a6032375653`
  主进程在台账元数据中正确将该会话标记为 `chatMode = 'chat'`（区别于工程工作区的 `'work'`）。
- **泄漏病灶**：
  移动端 `SessionCard.tsx`（第二行元信息）在渲染时，无守卫直接调用了 `baseName(session.worktreeSource ?? session.cwd)`，并固定挂载了 `folder` 文件夹图标：
  ```tsx
  <Ic name="folder" size={12} />
  <span className="min-w-0 truncate font-mono text-[10.5px]">
    {baseName(session.worktreeSource ?? session.cwd)}
  </span>
  ```
  系统此前只按「代码项目会话有物理工程名」规划，漏掉了「非代码项目的普通聊天会话在底层临时 scratch 路径下应降级展示对话语义」的设计，未加 `session.chatMode === 'work'` 守卫，直接把系统内部临时 scratch 文件夹的 UUID 暴露成了项目名。
- **连锁盲区**：
  - 搜索抽屉（`SearchSheet.tsx`）的最近会话列表直接展示 `sess.cwd.split(/[\\/]/).pop()`，普通会话同样暴露 UUID；
  - 归档页面（`ArchivePage.tsx`）归档会话卡片同样无 `chatMode` 守卫展示 `baseName(session.cwd)`；
  - 首页按项目分组（`HomePage.tsx`）虽然将空 key 分归「聊天」组，但组头部依然使用文件夹图标 `<Ic name="folder" size={14} />`，与普通对话语义割裂。

---

## 3. 核心设计与收口方案

### ① 会话列表卡片（`SessionCard.tsx`）元信息行严格分流
增加 `session.chatMode === 'work'` 守卫判定：
- **项目工作区会话（`work`）**：保持展示 📁 文件夹图标（`folder`）+ 真实项目基名（含多根工作区 `+N` 徽标）；
- **普通聊天会话（`chat`）**：彻底阻断 scratch UUID，展示 💬 对话气泡图标（`<MessageSquare size={11} />`）+ `chat` 文本标签；左侧图标与标签 + 右侧时间戳左右呼应，保持卡片网格高度与时间信息对齐。

| 会话类型 | 图标 | 显示文本 | 移动端第二行视觉效果 |
| :--- | :--- | :--- | :--- |
| **项目工作区会话** (`work`) | 📁 文件夹图标 (`folder`) | 真实项目名（如 `cyberslots`） | 📁 `cyberslots`       刚刚 |
| **普通聊天会话** (`chat`) | 💬 对话气泡图标 (`MessageSquare`) | **`chat`** | 💬 `chat`          刚刚 |

### ② 首页按项目分组头部图标与国际化文案收口（`HomePage.tsx`）
- 普通聊天分组（`g.key === ''`）头部图标由原先的统一文件夹图标切为 `<MessageSquare size={14} className="shrink-0 self-center" />`；
- 分组标签支持国际化传递（`chatLabel`），根据中英文环境自适应展示（中文 `聊天`、英文 `Chats`），不再硬编码中文。

### ③ 搜索抽屉与归档会话页全链路同构（`SearchSheet.tsx` / `ArchivePage.tsx`）
- **`SearchSheet.tsx`**：搜索最近会话列表增加 `sess.chatMode === 'work' && (sess.worktreeSource ?? sess.cwd)` 守卫，工作区展示 `<FolderGit2 size={10} />` + 项目名，普通对话展示 `<MessageSquare size={10} />` + `chat`；
- **`ArchivePage.tsx`**：归档会话卡片同步增加 `session.chatMode === 'work'` 守卫，普通会话统一展示 `<MessageSquare size={11} />` + `chat`，彻底根除全应用所有列表暴露临时 UUID 路径的潜在漏洞。

### ④ 研发规范沉淀（`AGENTS.md`）
在 `AGENTS.md`「移动端无硬线/无生硬嵌套框一体化规范（强制）」中沉淀第 47 条规则：
> **47. 普通对话与工作区会话元信息分流与防内部临时路径暴露（强制）**：非代码项目的普通聊天会话（`chatMode !== 'work'`）底层在主进程会分配临时隔离 scratch 目录（如 `userData/scratch/<uuid>`），移动端全应用列表与卡片（会话卡片 `SessionCard`、搜索列表 `SearchSheet`、已归档列表 `ArchivePage`、首页项目分组 `HomePage`）严禁无守卫直取 `cwd` 导致 36 位内部 UUID 乱码暴露；必须以 `session.chatMode === 'work'` 为门禁分流：工作区会话显示文件夹图标（`folder`）+ 真实项目名，普通对话统一展示对话气泡图标（`MessageSquare`）+ `chat` 标识（项目分组展示 `聊天` / `Chats`），全端彻底杜绝底层临时路径与 UUID 泄露。

---

## 4. 关键改动文件清单

| 文件 | 改动性质 | 关键内容 |
|---|---|---|
| `mobile/src/components/SessionCard.tsx` | 修改 | 元信息行增加 `session.chatMode === 'work'` 守卫，普通会话显示 `MessageSquare` + `chat`，阻断 scratch UUID |
| `mobile/src/pages/HomePage.tsx` | 修改 | 项目分组中纯聊天组切换为 `MessageSquare` 图标并支持中英国际化标签（`聊天` / `Chats`） |
| `mobile/src/pages/ArchivePage.tsx` | 修改 | 归档卡片增加 `chatMode === 'work'` 守卫，普通归档会话显示 `MessageSquare` + `chat` |
| `mobile/src/components/SearchSheet.tsx` | 修改 | 最近会话增加 `chatMode === 'work'` 守卫，普通会话显示 `MessageSquare` + `chat` |
| `mobile/src/components/SessionCard.chatMode.test.tsx` | 新增 | 专项单元测试：断言普通会话展示 chat 且无 scratch UUID，项目会话展示实际工程名 |
| `AGENTS.md` | 规范沉淀 | 移动端一体化规范沉淀第 47 条「普通对话与工作区会话元信息分流与防内部临时路径暴露」 |

---

## 5. 验证与测试

- **专项单元测试**：
  - 新增 `mobile/src/components/SessionCard.chatMode.test.tsx`：
    - `普通 chat 会话（chatMode="chat"）：显示 "chat"，不暴露自动生成的 scratch UUID 目录名` —— **PASS**；
    - `项目会话（chatMode="work"）：显示实际项目名与工作区目录` —— **PASS**；
  - 移动端全量 75 个测试套件（312 项测试）全部通过。
- **双端类型检查**：
  - `npm run typecheck`（Node + Web 双配置）与 `mobile/tsconfig.json`（`npx tsc --noEmit`）全量零错误通过。
- **生产构建验证**：
  - `npm run build:mobile` 顺利通过，移动端 PWA 资源与页面代码打包成功。

---

> [← 返回功能索引](../index.md)
