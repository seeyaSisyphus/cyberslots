// @vitest-environment jsdom
/**
 * WorktreeManager（设置 → 工具 → Worktree 隔离的管理视图，契约 370）契约测试：
 *  1. 按源项目分组（pathBaseName 组头）+ 归属四态标签（活跃可点跳转 / 已归档 /
 *     孤儿 / 无归属）+ 状态胶囊（干净 / N 个改动 / 待合流 / 分支已删）；
 *  2. 删除三段式闸：会话忙禁用；确认框三态（干净文案 / 脏文件样本 + 「我了解」
 *     勾选门禁 / 未合流分支去向明示）；干净态确认不带 force，CONFIRM_REQUIRED
 *     竞态兜底重拉数据刷新框内容；
 *  3. 顶部筛选（全部 / 只看孤儿 / 待合流 / 干净）与加载 nonce 陈旧丢弃；
 *  4. 孤儿 ≥2 出「清理全部干净孤儿…」→ 确认框列目录 → 逐个删除（跳过失败项）
 *     → 汇总 toast；
 *  5. 遗留任务分支区：胶囊（已并入 / 领先 N）、挂检出禁用、未合入确认框 force。
 * window.cyberslots 打桩；chatStore/toastStore 用真 store setState。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeManageBranch, WorktreeManageCheckout, WorktreeManageList } from '@shared/ipc';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import WorktreeManager from './WorktreeManager';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<WorktreeManager />);
  });
  // 打开即 load 的 IPC promise 链在同一 act 作用域内 flush 掉，避免 act 警告。
  await act(async () => {});
  return container;
}

const OWNER = { sessionId: 's1', engine: 'codex', branch: 'cs/1006-ab12', sourceRepo: 'D:/proj', createdAt: 1728000000000 };

const checkout = (over: Partial<WorktreeManageCheckout> = {}): WorktreeManageCheckout => ({
  path: 'D:/wt/cs-1006-ab12',
  repoRoot: 'D:/proj',
  branch: 'cs/1006-ab12',
  createdAt: 1728000000000,
  owner: OWNER,
  session: { id: 's1', title: '我的会话', archived: false, busy: false },
  branchExists: true,
  dirtyCount: 0,
  dirtySample: [],
  commitsAhead: 0,
  merged: false,
  ...over,
});

const branch = (over: Partial<WorktreeManageBranch> = {}): WorktreeManageBranch => ({
  repoRoot: 'D:/proj',
  branch: 'cs/1006-zz99',
  base: 'main',
  commitsAhead: 0,
  merged: true,
  checkoutPath: null,
  ...over,
});

const listOf = (checkouts: WorktreeManageCheckout[], branches: WorktreeManageBranch[] = []): WorktreeManageList => ({ checkouts, branches });

const mockList = vi.fn();
const mockRemove = vi.fn();
const mockDeleteBranch = vi.fn();
const mockOpenIn = vi.fn(async () => {});
const mockSelect = vi.fn();
const mockCloseOverlays = vi.fn();

function findButton(text: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  if (!btn) throw new Error(`button not found: ${text}\nbody: ${document.body.textContent}`);
  return btn as HTMLButtonElement;
}

/** 卡片内按 aria-label 找行操作按钮。 */
function cardButton(card: Element, label: string): HTMLButtonElement {
  const btn = card.querySelector(`button[aria-label="${label}"]`);
  if (!btn) throw new Error(`card button not found: ${label}\ncard: ${card.textContent}`);
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  mockList.mockReset();
  mockRemove.mockReset();
  mockDeleteBranch.mockReset();
  mockOpenIn.mockClear();
  mockSelect.mockClear();
  mockCloseOverlays.mockClear();
  mockRemove.mockResolvedValue({ branch: 'cs/1006-ab12', branchKept: true });
  mockDeleteBranch.mockResolvedValue(undefined);
  useChatStore.setState({ selectSession: mockSelect, closeNavigationOverlays: mockCloseOverlays });
  useToastStore.setState({ active: null });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeManageList: mockList,
    worktreeManageRemoveCheckout: mockRemove,
    worktreeManageDeleteBranch: mockDeleteBranch,
    openIn: mockOpenIn,
  };
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('WorktreeManager 分组与归属四态', () => {
  it('按源项目分组（基名组头），活跃/已归档/孤儿/无归属四态标签各就位', async () => {
    mockList.mockResolvedValue(
      listOf([
        checkout(),
        checkout({ path: 'D:/wt/cs-b', branch: 'cs/1006-b', session: { id: 's2', title: '归档会话', archived: true, busy: false } }),
        checkout({ path: 'D:/wt/cs-c', branch: 'cs/1006-c', repoRoot: 'D:/beta', session: null }), // 孤儿（锚点在、会话没了）
        checkout({ path: 'D:/wt/cs-d', branch: 'cs/1006-d', repoRoot: 'D:/beta', session: null, owner: null }), // 无归属
      ]),
    );
    await mount();

    const text = document.body.textContent ?? '';
    // 组头 = repoRoot 基名（pathBaseName）
    expect(text).toContain('proj');
    expect(text).toContain('beta');
    // 四态标签
    expect(text).toContain('我的会话');
    expect(text).toContain('已归档 · 归档会话');
    expect(text).toContain('所属会话已删除');
    expect(text).toContain('无归属（老版本遗留）');

    // 活跃标题可点 → 关覆盖层 + 跳转会话
    await act(async () => {
      findButton('我的会话').click();
    });
    expect(mockCloseOverlays).toHaveBeenCalled();
    expect(mockSelect).toHaveBeenCalledWith('s1');
  });

  it('状态胶囊：干净 / N 个改动未提交 / 领先 N 提交·待合流 / 分支已删', async () => {
    mockList.mockResolvedValue(
      listOf([
        checkout({ path: 'D:/wt/a', branch: 'cs/a' }),
        checkout({ path: 'D:/wt/b', branch: 'cs/b', dirtyCount: 3, dirtySample: ['a.txt', 'b.txt', 'c.txt'] }),
        checkout({ path: 'D:/wt/c', branch: 'cs/c', commitsAhead: 2 }),
        checkout({ path: 'D:/wt/d', branch: 'cs/d', branchExists: false }),
      ]),
    );
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('干净');
    expect(text).toContain('3 个改动未提交');
    expect(text).toContain('领先 2 提交 · 待合流');
    expect(text).toContain('分支已删');
  });

  it('组头与遗留分支区标题旁显示数量角标（静默滚动条下可见总量）', async () => {
    mockList.mockResolvedValue(
      listOf(
        [
          checkout({ path: 'D:/wt/a', branch: 'cs/a' }),
          checkout({ path: 'D:/wt/b', branch: 'cs/b' }),
          checkout({ path: 'D:/wt/c', branch: 'cs/c', repoRoot: 'D:/beta' }),
        ],
        [branch({ branch: 'cs/x' }), branch({ branch: 'cs/y' })],
      ),
    );
    await mount();
    const groupCount = (label: string): string => {
      const header = [...document.querySelectorAll('[data-testid="wt-manage-group"]')].find((h) => h.textContent?.includes(label));
      return header!.querySelector('[data-testid="wt-manage-count"]')!.textContent!;
    };
    expect(groupCount('proj')).toBe('2');
    expect(groupCount('beta')).toBe('1');
    const branchesHeader = document.querySelector('[data-testid="wt-manage-branches-header"]')!;
    expect(branchesHeader.querySelector('[data-testid="wt-manage-count"]')!.textContent).toBe('2');
  });
});

describe('WorktreeManager 删除三段式闸', () => {
  it('会话忙的检出：删除按钮禁用（原因经 Tip 承载，按钮 aria 保留）', async () => {
    mockList.mockResolvedValue(listOf([checkout({ session: { id: 's1', title: '跑着', archived: false, busy: true } })]));
    await mount();
    const card = document.querySelector('[data-testid="wt-manage-checkout"]')!;
    expect(cardButton(card, '删除检出').disabled).toBe(true);
  });

  it('干净检出：确认框「可安全删除」；确认后不带 force 删除并刷新列表', async () => {
    const item = checkout();
    mockList.mockResolvedValue(listOf([item]));
    await mount();
    const card = document.querySelector('[data-testid="wt-manage-checkout"]')!;

    await act(async () => {
      cardButton(card, '删除检出').click();
    });
    expect(document.body.textContent).toContain('该检出是干净的，可以安全删除。');

    mockList.mockResolvedValue(listOf([])); // 删后列表为空
    await act(async () => {
      findButton('确认删除').click();
    });
    expect(mockRemove).toHaveBeenCalledWith({ path: item.path, force: false });
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain('还没有隔离检出');
  });

  it('脏检出：确认框列文件样本 + 勾选门禁（未勾选确认键禁用），确认带 force', async () => {
    const item = checkout({ dirtyCount: 2, dirtySample: ['src/a.ts', 'src/b.ts'] });
    mockList.mockResolvedValue(listOf([item]));
    await mount();
    const card = document.querySelector('[data-testid="wt-manage-checkout"]')!;

    await act(async () => {
      cardButton(card, '删除检出').click();
    });
    expect(document.body.textContent).toContain('以下未提交改动将被丢弃：');
    const list = document.querySelector('[data-testid="wt-manage-dirty-list"]')!;
    expect(list.textContent).toContain('src/a.ts');
    expect(list.textContent).toContain('src/b.ts');
    expect(list.className).toContain('scroll-quiet'); // 内嵌滚动容器显式选边（契约 357）

    const run = findButton('确认删除');
    expect(run.disabled).toBe(true); // 勾选门禁
    await act(async () => {
      const box = document.querySelector('input[type="checkbox"]') as HTMLInputElement;
      box.click();
    });
    await act(async () => {
      findButton('确认删除').click();
    });
    expect(mockRemove).toHaveBeenCalledWith({ path: item.path, force: true });
  });

  it('有未合流提交：明示分支保留在源仓库；孤儿干净检出：明示分支连同删除', async () => {
    const ahead = checkout({ commitsAhead: 2 }); // 有未合流提交（工作树干净）
    mockList.mockResolvedValue(listOf([ahead]));
    await mount();
    await act(async () => {
      cardButton(document.querySelector('[data-testid="wt-manage-checkout"]')!, '删除检出').click();
    });
    expect(document.body.textContent).toContain('分支 cs/1006-ab12 将保留在源仓库，仅删除检出。');
    await act(async () => {
      findButton('取消').click();
    });

    // 孤儿 + 干净 → 分支无未合入内容，连分支删
    const orphan = checkout({ path: 'D:/wt/orphan', branch: 'cs/orphan', session: null });
    mockList.mockResolvedValue(listOf([orphan]));
    await act(async () => {
      (document.querySelector('button[aria-label="刷新"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      cardButton(document.querySelector('[data-testid="wt-manage-checkout"]')!, '删除检出').click();
    });
    expect(document.body.textContent).toContain('分支 cs/orphan 无未合入内容，将连同检出一并删除。');
  });

  it('干净确认遇 CONFIRM_REQUIRED（竞态变脏）：重拉数据刷新框为脏态并保持打开', async () => {
    const item = checkout();
    mockList.mockResolvedValue(listOf([item]));
    await mount();
    await act(async () => {
      cardButton(document.querySelector('[data-testid="wt-manage-checkout"]')!, '删除检出').click();
    });

    mockRemove.mockRejectedValueOnce(new Error("Error invoking remote method 'worktree:manage-remove-checkout': Error: WORKTREE_CONFIRM_REQUIRED: 检出含 1 个未提交改动"));
    const dirtyItem = checkout({ dirtyCount: 1, dirtySample: ['late.txt'] });
    mockList.mockResolvedValue(listOf([dirtyItem])); // 重拉后的新鲜数据
    await act(async () => {
      findButton('确认删除').click();
    });
    // 框保持打开且刷新为脏态（出现勾选门禁与迟到文件）
    expect(document.body.textContent).toContain('late.txt');
    expect(document.body.textContent).toContain('我了解改动将丢失');
    expect(findButton('确认删除').disabled).toBe(true);
  });

  it('删除在途：确认键进入 busy 态（「删除中」），完成后回退并关框', async () => {
    const item = checkout();
    mockList.mockResolvedValue(listOf([item]));
    await mount();
    await act(async () => {
      cardButton(document.querySelector('[data-testid="wt-manage-checkout"]')!, '删除检出').click();
    });

    let releaseRemove!: (v: { branch: string; branchKept: boolean }) => void;
    mockRemove.mockReturnValueOnce(
      new Promise((res) => {
        releaseRemove = res;
      }),
    );
    mockList.mockResolvedValue(listOf([])); // 删后重扫返回空
    await act(async () => {
      findButton('确认删除').click();
    });
    expect(document.body.textContent).toContain('删除中'); // busy 文案在途可见

    await act(async () => {
      releaseRemove({ branch: 'cs/1006-ab12', branchKept: true });
    });
    expect(document.body.textContent).not.toContain('删除中');
    expect(document.body.textContent).not.toContain('确认删除'); // 框已关
    expect(document.body.textContent).toContain('还没有隔离检出');
  });

  it('删除成功乐观本地移除；慢重扫期间显示「正在刷新…」', async () => {
    const item = checkout();
    mockList.mockResolvedValue(listOf([item]));
    await mount();
    await act(async () => {
      cardButton(document.querySelector('[data-testid="wt-manage-checkout"]')!, '删除检出').click();
    });

    // 删除立即成功；随后的全量重扫挂起（模拟多检出慢扫描）。
    let releaseScan!: (v: WorktreeManageList) => void;
    mockList.mockReturnValueOnce(
      new Promise((res) => {
        releaseScan = res;
      }),
    );
    await act(async () => {
      findButton('确认删除').click();
    });

    // ① 乐观移除：条目即刻消失，不等重扫
    expect(document.body.textContent).not.toContain('cs/1006-ab12');
    expect(document.body.textContent).not.toContain('D:/wt/cs-1006-ab12');
    // ② 重扫在途可见指示
    expect(document.body.textContent).toContain('正在刷新…');
    expect(document.querySelector('[data-testid="wt-manage-refreshing"]')).not.toBeNull();

    // 重扫对账返回空：空态落地、指示退场
    await act(async () => {
      releaseScan(listOf([]));
    });
    expect(document.body.textContent).toContain('还没有隔离检出');
    expect(document.body.textContent).not.toContain('正在刷新…');
  });
});

describe('WorktreeManager 筛选与陈旧丢弃', () => {
  const FOUR = (): WorktreeManageCheckout[] => [
    checkout({ path: 'D:/wt/a', branch: 'cs/a' }), // 干净活跃
    checkout({ path: 'D:/wt/b', branch: 'cs/b', session: null }), // 孤儿干净
    checkout({ path: 'D:/wt/c', branch: 'cs/c', commitsAhead: 1 }), // 待合流
    checkout({ path: 'D:/wt/d', branch: 'cs/d', session: null, dirtyCount: 1, dirtySample: ['x'] }), // 孤儿脏
  ];

  it('只看孤儿 / 待合流 / 干净三档过滤', async () => {
    mockList.mockResolvedValue(listOf(FOUR()));
    await mount();
    const cards = (): string[] =>
      [...document.querySelectorAll('[data-testid="wt-manage-checkout"]')].map(
        (card) => card.querySelector('.font-mono')?.textContent ?? '',
      );
    expect(cards()).toEqual(['cs/a', 'cs/b', 'cs/c', 'cs/d']);

    await act(async () => {
      findButton('只看孤儿').click();
    });
    expect(cards()).toEqual(['cs/b', 'cs/d']); // 无会话引用 = 孤儿（含脏孤儿）

    await act(async () => {
      findButton('待合流').click();
    });
    expect(cards()).toEqual(['cs/c']);

    await act(async () => {
      findButton('干净').click();
    });
    expect(cards()).toEqual(['cs/a', 'cs/b']);
  });

  it('加载在途时切筛选：旧 nonce 的迟到响应被丢弃，不覆盖新数据', async () => {
    let releaseFirst!: (v: WorktreeManageList) => void;
    const first = new Promise<WorktreeManageList>((res) => {
      releaseFirst = res;
    });
    mockList.mockReturnValueOnce(first); // 首次加载挂起
    mockList.mockResolvedValue(listOf([checkout({ path: 'D:/wt/new', branch: 'cs/new' })]));

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<WorktreeManager />);
    });
    expect(document.body.textContent).toContain('正在扫描隔离检出…'); // 骨架态

    // 加载在途切筛选：bump nonce 并补一次新加载（第二次立即返回新数据）。
    await act(async () => {
      findButton('干净').click();
    });
    expect(document.body.textContent).toContain('cs/new');

    // 旧 nonce 的迟到响应放行：必须被丢弃（不得覆盖回旧数据/旧筛选）。
    const stale = listOf([checkout({ path: 'D:/wt/stale', branch: 'cs/stale' })]);
    await act(async () => {
      releaseFirst(stale);
    });
    expect(document.body.textContent).not.toContain('cs/stale');
    expect(document.body.textContent).not.toContain('cs/a'); // 「干净」筛选下旧全量数据也不回灌
  });
});

describe('WorktreeManager 批量清理干净孤儿', () => {
  it('孤儿 ≥2 出现入口；确认框列目录；逐个删除（跳过失败项）并汇总 toast', async () => {
    const orphans = [
      checkout({ path: 'D:/wt/o1', branch: 'cs/o1', session: null }),
      checkout({ path: 'D:/wt/o2', branch: 'cs/o2', session: null }),
      checkout({ path: 'D:/wt/o3', branch: 'cs/o3', session: null, dirtyCount: 1, dirtySample: ['d.txt'] }), // 脏孤儿 = 跳过
    ];
    mockList.mockResolvedValue(listOf([checkout({ path: 'D:/wt/live', branch: 'cs/live' }), ...orphans]));
    await mount();

    const entry = findButton('清理全部干净孤儿…');
    await act(async () => {
      entry.click();
    });
    const dlg = document.querySelector('[data-testid="wt-manage-cleanup-list"]')!;
    expect(dlg.textContent).toContain('D:/wt/o1');
    expect(dlg.textContent).toContain('D:/wt/o2');
    expect(dlg.textContent).not.toContain('D:/wt/o3'); // 非干净项不进清单

    mockRemove.mockImplementation(async (req: { path: string }) => {
      if (req.path === 'D:/wt/o2') throw new Error('WORKTREE_CONFIRM_REQUIRED: 竞态变脏');
      return { branch: 'x', branchKept: true };
    });
    await act(async () => {
      findButton('确认删除').click();
    });
    expect(mockRemove).toHaveBeenCalledTimes(2);
    expect(mockRemove).toHaveBeenCalledWith({ path: 'D:/wt/o1' }); // 不带 force
    const toast = useToastStore.getState().active;
    expect(toast?.message).toBe('已删除 1 个，跳过 1 个');
  });

  it('孤儿不足 2 个不出批量入口', async () => {
    mockList.mockResolvedValue(listOf([checkout({ session: null })]));
    await mount();
    expect(document.body.textContent).not.toContain('清理全部干净孤儿…');
  });
});

describe('WorktreeManager 遗留任务分支区', () => {
  it('胶囊（已并入/领先 N）、挂检出禁用、未合入确认框带 force、干净直删', async () => {
    mockList.mockResolvedValue(
      listOf(
        [checkout()],
        [
          branch({ branch: 'cs/merged', merged: true }),
          branch({ branch: 'cs/ahead', commitsAhead: 3, merged: false }),
          branch({ branch: 'cs/attached', commitsAhead: 0, merged: false, checkoutPath: 'D:/wt/live' }),
        ],
      ),
    );
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain('遗留任务分支');
    expect(text).toContain('已并入基线');
    expect(text).toContain('领先 3 提交');

    const rows = [...document.querySelectorAll('[data-testid="wt-manage-branch"]')];
    const rowOf = (name: string): Element => rows.find((r) => r.textContent?.includes(name))!;
    // 挂检出的分支：删除禁用
    expect(cardButton(rowOf('cs/attached'), '删除任务分支').disabled).toBe(true);

    // 未合入：确认框「难以找回」→ 确认带 force
    await act(async () => {
      cardButton(rowOf('cs/ahead'), '删除任务分支').click();
    });
    expect(document.body.textContent).toContain('分支有 3 个未合入提交，删除后这些提交将难以找回。');
    await act(async () => {
      findButton('确认删除').click();
    });
    expect(mockDeleteBranch).toHaveBeenCalledWith({ repoRoot: 'D:/proj', branch: 'cs/ahead', force: true });

    // 干净（已并入）：直删不弹框
    mockList.mockResolvedValue(listOf([checkout()], []));
    await act(async () => {
      cardButton(rowOf('cs/merged'), '删除任务分支').click();
    });
    expect(mockDeleteBranch).toHaveBeenCalledWith({ repoRoot: 'D:/proj', branch: 'cs/merged', force: undefined });
    expect(document.body.textContent).not.toContain('删除任务分支'); // 无确认框标题
  });

  it('base 缺失（不可知）：确认框走「无法确认」文案', async () => {
    mockList.mockResolvedValue(listOf([], [branch({ branch: 'cs/nobase', base: null, merged: false })]));
    await mount();
    await act(async () => {
      cardButton(document.querySelector('[data-testid="wt-manage-branch"]')!, '删除任务分支').click();
    });
    expect(document.body.textContent).toContain('无法确认该分支是否有未合入提交');
  });
});

describe('WorktreeManager 空态', () => {
  it('无检出无遗留分支：引导文案', async () => {
    mockList.mockResolvedValue(listOf([]));
    await mount();
    expect(document.body.textContent).toContain('还没有隔离检出。新建会话时打开「隔离 worktree」开关即可创建。');
  });

  it('筛选后无匹配：筛选空态而非全局空态', async () => {
    mockList.mockResolvedValue(listOf([checkout({ commitsAhead: 1 })]));
    await mount();
    await act(async () => {
      findButton('只看孤儿').click();
    });
    expect(document.body.textContent).toContain('当前筛选下没有检出');
  });

  it('顶部 Segmented 筛选条挂载 seg-track / seg-pill，切项带隐形 font-semibold 占位防跳宽', async () => {
    mockList.mockResolvedValue(listOf([checkout()]));
    await mount();

    const track = document.querySelector('.seg-track');
    expect(track).toBeTruthy();
    const pill = track!.querySelector('.seg-pill');
    expect(pill).toBeTruthy();
    expect(pill!.className).toContain('ease-spring');

    const allBtn = findButton('全部');
    const orphanBtn = findButton('只看孤儿');
    expect(allBtn.getAttribute('data-active')).toBe('true');
    expect(allBtn.className).toContain('font-semibold');
    expect(allBtn.querySelector('span[aria-hidden]')?.className).toContain('font-semibold');
    expect(orphanBtn.getAttribute('data-active')).toBe('false');

    await act(async () => {
      orphanBtn.click();
    });
    expect(orphanBtn.getAttribute('data-active')).toBe('true');
    expect(orphanBtn.className).toContain('font-semibold');
    expect(allBtn.getAttribute('data-active')).toBe('false');
  });
});
