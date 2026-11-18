/** Kimi Tower（塔防/分支/Inbox/TaskRoster/ReviewGate）快照类型。 */

export type {
  SwarmBoardPost,
  SwarmBoardView,
  SwarmMemberDisplayState,
  SwarmMemberState,
  SwarmMemberView,
  SwarmPlanThreadView,
  SwarmPlanView,
  SwarmSnapshot,
  SwarmSnapshotStatus,
} from '../swarmRail';

/**
 * 塔的快照层 —— 只读投影 `.tower/comms/state.json`（kimi 塔模式的磁盘协议）。
 *
 * **为什么存在**：塔的 mission / roster / 评审数据**不经 KAP 协议外发**（KAP 只有
 * `tower_mode` 一个布尔），要展示看板只能读盘。磁盘格式是引擎私有实现，故本投影
 * 只暴露**稳定契约字段**，并把「读不到 / 版本不符 / 归属他会话」如实表达为 status，
 * 绝不显示半张表、绝不猜。
 *
 * **红线**（源自主进程只读读取器的契约）：不含任何绝对路径；`worktree` 只给相对名；
 * 不解析 `MISSIONS.md` / `missions/*.md` / `activity.log`（非权威源且写入非原子）。
 */
export interface TowerSnapshot {
  /** 读取状态。ok = 有数据；其余为降级原因（UI 据此给不同文案）。 */
  status: 'ok' | 'not-initialized' | 'unowned-legacy' | 'owned-by-other-session' | 'version-mismatch' | 'malformed' | 'unreadable';
  /** 基准分支（所有 mission 从这里 fork 并 merge 回去）。status !== 'ok' 时缺席。 */
  base?: string;
  /** `'branch'` | `'pr'` | 未知字符串 —— 按未知枚举处理（源码里 'pr' 无写入方）。 */
  mode?: string;
  /** 塔创建时刻（ISO 8601）。 */
  createdAt?: string;
  /** 任务清单（顺序即塔的规划顺序）。 */
  missions: TowerMissionView[];
  /** 成员名册（快照态；实时状态另经子代理事件补）。 */
  roster: TowerRosterView[];
  /** 未合并分支的评审闸门（每个 target 取轮次最新的一条）。 */
  reviewGate: TowerReviewGateView[];
  /** inbox 消息**总数** —— 不是「未读数」。塔自身的已读水位线在引擎侧不可得
   *  （caller 名 `tower` 不在 roster，markInboxRead 静默返回），故「未读」在语义上
   *  无法计算；文案必须写「N 条消息」，写「未读」即为造假。 */
  inboxCount: number;
  /** findings 文件数（findings 只写不读，引擎侧无消费路径）。 */
  findingsCount: number;
  /** 快照读取时刻（epoch ms）—— 供 UI 标注新鲜度（快照层只在塔动作时变化）。 */
  readAt: number;
}

/**
 * 塔基准分支的**候选集**（只读列举该工作目录所在仓库的本地分支）。
 *
 * **为什么存在**：开塔弹层原先要用户手打 base。base 是 git 引用，手打有两种坏结局
 * —— 拼错（引擎对不存在的 base 会 `git checkout -b` 切走用户主检出并提交其未提交
 * 改动）与串味（草稿经 IME 被带进那个自由文本框）。下拉把合法取值集合直接摆出来，
 * 从构造上消灭这两种输入。
 *
 * **红线**：
 *   · 只含**本地分支**（`refs/heads/`）—— 远程跟踪引用与标签不是合法 base，引擎
 *     `assertLocalBaseBranch` 明确拒收，摆出来只会让用户选中后被拒。
 *   · 分支名**原样透出**，不排序、不裁剪、不做大小写归一（重排会让「我明明建了
 *     这个分支」变成「列表里找不到」）。
 *   · 失败态**必须区分**（见 `reason`）：谎报空列表会让用户以为仓库干净而去别处找原因。
 */
export interface TowerBranchList {
  /** 列举是否成功。false 时 `branches` 恒空，UI 按 `reason` 给不同指引。 */
  ok: boolean;
  /** 失败原因（`ok: true` 时缺席）。
   *  · `not-a-repo`  —— 不是 git 工作树（塔需要 git；引擎会 git init + 全量提交，
   *    本程序拒绝触发，故开塔本就会失败，这里提前如实告知）。
   *  · `unavailable` —— git 本身跑不起来（未安装 / 超时）。**绝不与「没有分支」
   *    混为一谈**。
   *  · `error`       —— 查询本身失败（权限等），文案兜底用。 */
  reason?: 'not-a-repo' | 'unavailable' | 'error';
  /** 当前检出的分支；`null` = **游离 HEAD**（不在任何分支上）。
   *  游离 HEAD 时引擎无法自行推断 base（会抛「cannot determine the base branch
   *  from a detached HEAD」），故 UI 必须要求**显式选择**、不能留空默认。 */
  current: string | null;
  /** 本地分支名（原样，未排序）。 */
  branches: string[];
}

/**
 * 塔收件箱的一条消息（`.tower/comms/inbox/*.md` 的只读投影）。
 *
 * **它是什么**：塔的内部协议通信 —— `TowerSend` 投递给某个 roster 成员 / `tower`
 * （控制塔）/ `all`（广播），由 `TowerInbox` 读取。内容形如「scope 已批」「评审
 * clean，可合流」「调研小结」。引擎把 `.tower/comms/` 永久保留作 **audit trail**，
 * 本投影就是那条审计轨迹的读取面（在此之前 UI 只显示条数、没有任何读取入口）。
 *
 * **只读红线**：本投影只 `readFile`，**绝不写、绝不标记已读**。引擎的已读水位线
 * 只由 `TowerInbox` 工具推进；本程序代读若顺手标已读，会让 worker 的「未读未清
 * 不得 completed」闸门被绕过 —— 那是协议正确性问题，不是 UI 细节。
 */
export interface TowerInboxMessage {
  /** 文件名（不含目录）—— 排序与定位的稳定键。 */
  file: string;
  /** 发件人（roster 名 / `tower`）。frontmatter 缺失时给 `—`。 */
  from: string;
  /** 收件人（roster 名 / `tower` / `all`）。 */
  to: string;
  subject: string;
  /** 发送时刻 ISO 8601（frontmatter `sent_at`；缺失回落文件 mtime）。 */
  sentAt: string;
  /** 正文（frontmatter 之后的部分，原样）。 */
  body: string;
}

/** 塔收件箱视图。 */
export interface TowerInboxView {
  /** 读取是否成功。false 时 `messages` 恒空，按 `reason` 给文案。 */
  ok: boolean;
  /** 失败原因（`ok: true` 时缺席）。
   *  · `not-initialized` —— 当前对话没有塔（含尚无引擎会话身份、其他对话的塔不可见）。
   *  · `unreadable`      —— 目录存在但读不动（权限/磁盘）。**绝不与「没有消息」
   *    混为一谈**：谎报空收件箱会让用户以为塔什么都没收到。 */
  reason?: 'not-initialized' | 'unreadable';
  /** 消息列表，**最新在前**。 */
  messages: TowerInboxMessage[];
  /** 因上限被省略的条数（0 = 全量展示）。**如实标注**，绝不静默截断。 */
  omitted: number;
}

/** 塔的一个 mission（`.tower/comms/state.json` 的 `missions[]` 投影）。 */
export interface TowerMissionView {
  id: string;
  title: string;
  /** `'build'` | `'survey'` | 未知。survey = 只读调研（零 diff 收尾、无需评审）。 */
  kind: string;
  /** 7 值枚举之一或未知：planned / active / completed / blocked / paused / merged / abandoned。
   *  **注意 completed 不是终态** —— 非 clean 的评审会把它翻回 active；只有 merged / abandoned 是终态。 */
  status: string;
  branch: string;
  /** worktree **相对名**（如 `wt-1`），不是路径。绝对路径 = repoRoot/.tower/worktrees/<此值>，
   *  但本程序**不解析、不 stat**（teardown 会删目录却不清字段，字段可能悬空）。 */
  worktree: string;
  /** 归属成员名（roster name）。 */
  owner?: string;
  deps: string[];
  /** 已完成任务数（只算 done）。 */
  tasksDone: number;
  tasksTotal: number;
  /** 被显式丢弃的任务数（dropped，需带 reason）。 */
  tasksDropped: number;
  /** 首个 blocker 原文（多条时 UI 显示 +N）。 */
  blocker?: string;
  blockerCount: number;
}

/** 塔名册条目（`roster.agents[]` 投影）。 */
export interface TowerRosterView {
  name: string;
  /** `'worker'` | `'reviewer'` | 未知。 */
  kind: string;
  missionId?: string;
  /** reviewer 的被审分支。 */
  reviewTarget?: string;
  /** 是否已记录死亡。 */
  died: boolean;
  /** 「被用户手动停止」—— **唯一判据**是 `deathReason === 'Aborted by the user'`，
   *  **不是** `deathStatus === 'killed'`（会话关闭同样是 killed，但 reason 不同）。
   *  该区别决定 UI 文案：用户停止 = 「死得其所，别复活」；意外死亡 = 「先诊断」。 */
  stoppedByUser: boolean;
  deathStatus?: string;
}

/** 评审闸门条目（reviews/ 目录按 target 聚合的最新一轮）。 */
export interface TowerReviewGateView {
  target: string;
  /** 轮次（同一 reviewer 对同一 target 的序号，引擎侧上限 5）。 */
  round: number;
  /** `'clean'` | `'p1-Nitems'` | `'p2-Nitems'` | 未知。 */
  status: string;
  /** `'merge'` | `'fix-then-merge'` | `'hold'` | 未知。 */
  merge: string;
}

