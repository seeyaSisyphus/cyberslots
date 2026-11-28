/** Worktree、影子 Git 拒用/容量与目录权限规则类型。 */

/** 单仓库 worktree 身份条目（会话级隔离检出的最小事实集）。
 *  身份以创建时记录为准：分支后被切走、worktree 后被外部删除都不回写本结构
 *  （展示层读实时分支，恢复走 ensureAlive 按 branch/path 重建）。 */
export interface WorktreeEntry {
  /** 用户侧源目录（canonical，创建时选择的项目/工作区目录）。 */
  sourceRepo: string;
  /** git 主工作区根 —— 侧栏分组键；源本身是 linked worktree 时仍归组到主仓库。 */
  repoRoot: string;
  /** 该仓库实际建出的分支名（会话级同名，撞名仓库自动 -2/-3 后缀）。 */
  branch: string;
  /** worktree 检出绝对路径（默认在 userData/worktrees 下）。 */
  path: string;
  /** 本程序创建并托管：删除最后一个引用会话时联动清理。 */
  managed: boolean;
  /** 创建时基准 commit（orphan 空仓库为 ''）；删除清理据此判分支有无新增提交。 */
  baseCommit: string;
  /** 合流目标分支（创建时源仓 HEAD 所在分支名；同时双写仓内 git config
   *  branch.<branch>.base 防台账丢失）。旧数据缺省 = 合流预检时回落
   *  仓内 config → 源仓当前检出分支。 */
  baseBranch?: string;
  /** 源目录相对 repoRoot 的相对路径（正斜杠；子目录项目映射进 worktree 内同位置）。 */
  relCwd?: string;
}

export type WorktreeBranchPathStyle = 'legacy' | 'custom-slug';

/** 会话级 worktree 身份：branch = 会话任务分支名（跨仓库同名，chip 显示用），
 *  entries 逐仓库一条（单目录项目 = 1 条；同仓多目录去重后共享一条）。 */
export interface SessionWorktree {
  branch: string;
  entries: WorktreeEntry[];
  /** 目录名风格：legacy = `branch.replace(/\//g, '-')` 给自动 `cs/MMDD-xxxx`；
   *  custom-slug = 单路径段安全 slug + 6 位哈希给用户自定义分支名，供后续增目录复用，不靠 `wantedBranch` 猜测。 */
  branchPathStyle?: WorktreeBranchPathStyle;
}

/** 敏感目录权限控制表规则。pattern 支持绝对路径前缀与 `*`/`**` glob
 *  （正斜杠、Windows 盘符大小写不敏感）；匹配语义见 shared/fsGuard.ts。 */
export interface FsGuardRule {
  id: string;
  pattern: string;
  /** 管控动作：edit = 编辑/覆写；delete = 删除。 */
  ops: Array<'edit' | 'delete'>;
  /** deny = 直接拒绝；approve = 强制人工审批（无视自动审批模式）。 */
  effect: 'deny' | 'approve';
}

/**
 * 影子 git 拒用原因：drive-root = cwd 是盘根；too-large = 工作树超阈值；
 * repo-too-large = 影子仓库自身超上限；scan-timeout = 规模扫描**未在时限内走完**
 * （瞬时，见 ShadowGit.assessRoot —— 与 too-large 的后果完全不同：不销毁仓库、
 * 不停用回退能力，冷却后自动重扫）。
 *
 * 放 `@shared` 是因为它同时是**展示面**的输入（双端行条文案由
 * `@shared/shadowGitNotice` 从它派生），而不仅是主进程内部结构。
 */
export interface ShadowRefusal {
  /** `scan-timeout` = 规模扫描未在时限内走完（**不是**真超限，见 ShadowGit.assessRoot）：
   *  它与 too-large 的后果完全不同 —— 不得销毁仓库、不得停用回退能力。
   *  `snapshot-failed` = 运行期快照写入失败（索引被外部进程锁住 / 索引写失败），
   *  同样是**瞬时**判据：仓库与已有基线都还在，锁解除后下一次快照即恢复。 */
  reason: 'drive-root' | 'too-large' | 'repo-too-large' | 'scan-timeout' | 'snapshot-failed';
  /** 判拒时观测到的规模（drive-root / snapshot-failed 无）。 */
  files?: number;
  bytes?: number;
}

/** 影子 git 容量闸门（防整盘/超大 cwd 把 userData 所在盘塞满）。 */
export interface ShadowGitSettings {
  /** 单 root 工作树文件数上限，超出拒用影子 git（默认 200_000）。 */
  maxFiles: number;
  /** 单 root 工作树字节上限，超出拒用影子 git（默认 4GB）。 */
  maxBytes: number;
  /** userData 所在盘最小空闲字节，低于则跳过快照（默认 1.5GB）。 */
  minFreeBytes: number;
  /** 单影子仓库体积上限，超出转拒绝态（默认 2GB）。 */
  maxRepoBytes: number;
  /** 允许盘根 cwd（E:\ 等）启用影子 git（默认 false = 盘根直接拒用）。 */
  allowDriveRoot: boolean;
}

