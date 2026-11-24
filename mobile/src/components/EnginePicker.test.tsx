/**
 * @vitest-environment jsdom
 */
/**
 * 1. 引擎网格渲染（short 名）与点击回调 onSelect；
 * 2. 选中非 dsh 时附翼不展开；
 * 3. 选中 dsh 且有 dshPresets 时附翼展开，渲染 Segmented 模式胶囊；
 * 4. 模式切换触发 onSelectPreset 回调；
 * 5. 模式附翼不再外显一句话说明（2026-11-03），生效态只看滑块高亮；
 * 6. 切换引擎时附翼锁存上一帧预设，平滑折叠不突变成空白（契约 265）；
 * 7. DSH 模式附翼常驻小鲸鱼图标与「模式」标签，模式胶囊紧凑排齐；
 * 8. 引擎网格按钮满宽居中（w-full justify-center），各列等分居中且三列视觉间隙绝对均等。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { EngineInfo } from '../rpc/protocol';
import { PI_MARK_PATHS } from '@shared/engineGlyphs';
import { EnginePicker } from './EnginePicker';
import { useI18nStore } from '../i18n';

const MOCK_ENGINES: EngineInfo[] = [
  { id: 'claude', label: 'Claude Code', available: true },
  { id: 'omp', label: 'Oh My Pi', available: true },
  { id: 'dsh', label: 'DeepSeek Harness', available: true },
  { id: 'codex', label: 'Codex', available: true },
  { id: 'pi', label: 'Pi', available: true },
  { id: 'kimi', label: 'Kimi Code', available: false },
];

const MOCK_DSH_PRESETS = [
  { id: 'standard', isDefault: true as const },
  { id: 'ptc' },
  { id: 'minimal' },
  { id: 'cordis' },
];

describe('EnginePicker 公共组件', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('渲染可用引擎且过滤不可用引擎，点击触发 onSelect', async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="claude"
          onSelect={onSelect}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const labels = buttons.map((b) => b.textContent?.trim());
    expect(labels).toContain('Claude Code');
    expect(labels).toContain('DSH');
    expect(labels).not.toContain('Kimi Code');

    const dshBtn = buttons.find((b) => b.textContent?.includes('DSH'));
    expect(dshBtn).toBeDefined();
    await act(async () => {
      dshBtn?.click();
    });
    expect(onSelect).toHaveBeenCalledWith('dsh');
  });
  it('unavailableMode="disable" 时保留不可用引擎原位置灰禁点，点击不触发回调', async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="claude"
          unavailableMode="disable"
          onSelect={onSelect}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const unavailBtn = buttons.find((b) => (b.textContent ?? '').trim() === 'Kimi Code');
    expect(unavailBtn).toBeDefined();
    expect(unavailBtn?.disabled).toBe(true);
    await act(async () => {
      unavailBtn?.click();
    });
    expect(onSelect).not.toHaveBeenCalled();
  });


  it('★ 旧宿主投影的已退役引擎 id 不进网格（不留「原始 id + 空白图标」）', async () => {
    // 现场：手机 PWA 已更新、桌面宿主仍旧版 → engine.listAvailable 仍带已退役引擎 id。
    // 去掉 `isKnownEngineId` 收敛 → 这里会多出纯文本 'retired-engine' 一项，本断言转红。
    const withGhost: EngineInfo[] = [
      { id: 'claude', label: 'Claude Code', available: true },
      { id: 'retired-engine' as EngineInfo['id'], label: 'retired-engine', available: true },
      { id: 'codex', label: 'Codex', available: true },
    ];
    await act(async () => {
      root.render(<EnginePicker engines={withGhost} engineId="claude" onSelect={vi.fn()} />);
    });

    const labels = Array.from(host.querySelectorAll('button')).map((b) => (b.textContent ?? '').trim());
    expect(labels).toEqual(['Claude Code', 'Codex']);
  });

  it('引擎网格用定宽图标插槽 + 固定列网格：重排引擎顺序后列轴不漂移', async () => {
    // 用户可在设置里调整 engineOrder；倒序传入代表重排后的展示序。
    const reordered = [...MOCK_ENGINES].reverse();
    await act(async () => {
      root.render(<EnginePicker engines={reordered} engineId="pi" onSelect={vi.fn()} />);
    });

    const grid = host.querySelector('.grid') as HTMLElement | null;
    expect(grid, '引擎行必须是网格而不是 flex-wrap（flex-wrap 的列轴随上一个按钮文字宽度漂移）').not.toBeNull();
    expect(grid!.className).toContain('grid-cols-2');
    expect(grid!.className).toContain('min-[360px]:grid-cols-3');
    expect(grid!.className).not.toContain('flex-wrap');

    // 过滤不可用引擎后，DOM 顺序 = 传入顺序（重排立即生效，不做任何排序）。
    const cells = Array.from(grid!.children).filter((el) => el.tagName.toLowerCase() === 'button') as HTMLButtonElement[];
    expect(cells.map((b) => (b.textContent ?? '').trim())).toEqual(['Pi', 'Codex', 'DSH', 'Oh My Pi', 'Claude Code']);

    // 每格结构相同：定宽插槽（16px）在前、引擎名在后 —— 图标中心与文字起点只由
    // 「所在列」决定，因此换序后各列仍严格对齐。
    for (const cell of cells) {
      const slot = cell.firstElementChild as HTMLElement;
      expect(slot.tagName).toBe('SPAN');
      expect(slot.className).toContain('w-4');
      expect(slot.className).toContain('h-4');
      expect(slot.querySelector('svg'), '插槽内必须是引擎品牌字形').toBeTruthy();
      expect(slot.nextElementSibling?.tagName).toBe('SPAN');
      expect((slot.nextElementSibling as HTMLElement).className).toContain('truncate');
    }
  });

  it('Pi：出现在引擎网格，字形来自 shared 真源，点击回调 pi', async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root.render(<EnginePicker engines={MOCK_ENGINES} engineId="codex" onSelect={onSelect} />);
    });

    const piBtn = Array.from(host.querySelectorAll('button')).find((b) => (b.textContent ?? '').trim() === 'Pi');
    expect(piBtn).toBeDefined();
    expect([...(piBtn?.querySelectorAll('path') ?? [])].map((p) => [p.getAttribute('d'), p.getAttribute('fill')])).toEqual(
      PI_MARK_PATHS.map((p) => [p.d, p.fill]),
    );
    await act(async () => {
      piBtn?.click();
    });
    expect(onSelect).toHaveBeenCalledWith('pi');
  });

  it('选中非 dsh 时附翼处于收起态', async () => {
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="claude"
          onSelect={vi.fn()}
          dshPresets={MOCK_DSH_PRESETS}
        />,
      );
    });

    const collapsible = host.querySelector('.collapsible');
    expect(collapsible).toBeDefined();
    expect(collapsible?.classList.contains('open')).toBe(false);
  });

  it('选中 dsh 时附翼展开，展示模式 Segmented 并高亮生效项', async () => {
    const onSelectPreset = vi.fn();
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="dsh"
          onSelect={vi.fn()}
          agentPreset="standard"
          dshPresets={MOCK_DSH_PRESETS}
          onSelectPreset={onSelectPreset}
        />,
      );
    });

    const collapsible = host.querySelector('.collapsible');
    expect(collapsible?.classList.contains('open')).toBe(true);

    // 含有模式选项
    expect(host.textContent).toContain('标准模式');
    expect(host.textContent).toContain('PTC 模式');
    expect(host.textContent).toContain('极简模式');
    expect(host.textContent).toContain('创造模式');

    // 生效项由滑块高亮，不再外显一句话描述（2026-11-03 移除）
    const standardBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '标准模式',
    );
    expect(standardBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).not.toContain('处理代码、文件和资料');

    // 契约 325：模式附翼必须**中性色** —— 生效项用 text-ink（不是引擎强调色），
    // 未生效项 text-ink-soft；生效态只由滑块高亮承载，严禁给模式胶囊打 accent。
    const ptcBtnForColor = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'PTC 模式',
    );
    expect(standardBtn?.classList.contains('text-ink'), '生效模式胶囊必须是中性色 text-ink').toBe(true);
    expect(standardBtn?.classList.contains('text-accent'), '模式胶囊不得使用 accent 色').toBe(false);
    expect(ptcBtnForColor?.classList.contains('text-ink-soft'), '未生效模式胶囊应为 text-ink-soft').toBe(true);
    expect(ptcBtnForColor?.classList.contains('text-accent'), '未生效模式胶囊同样不得使用 accent 色').toBe(false);

    // 点击切换模式
    const ptcBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('PTC 模式'));
    expect(ptcBtn).toBeDefined();
    await act(async () => {
      ptcBtn?.click();
    });
    expect(onSelectPreset).toHaveBeenCalledWith('ptc');
  });

  it('切换到 ptc 模式时高亮 PTC 胶囊（不再外显描述）', async () => {
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="dsh"
          onSelect={vi.fn()}
          agentPreset="ptc"
          dshPresets={MOCK_DSH_PRESETS}
          onSelectPreset={vi.fn()}
        />,
      );
    });

    const ptcBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'PTC 模式',
    );
    expect(ptcBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(host.textContent).not.toContain('批量调用工具');
  });

  it('父级未传生效值时不自作主张解析 roster 默认（不预选任何模式）', async () => {
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="dsh"
          onSelect={vi.fn()}
          dshPresets={MOCK_DSH_PRESETS}
          onSelectPreset={vi.fn()}
        />,
      );
    });

    // 预设项仍列出（用户可点选），但没有选中项就不预选任何模式 ——
    // 默认值必须由父级用 resolveEffectiveDshPreset 算出后显式传入。
    expect(host.textContent).toContain('标准模式');
    expect(
      Array.from(host.querySelectorAll('button')).filter((b) => b.getAttribute('aria-pressed') === 'true'),
    ).toHaveLength(0);
  });

  it('模式附翼不渲染一句话说明小字（仅模式胶囊，模式名自解释）', async () => {
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="dsh"
          onSelect={vi.fn()}
          agentPreset="standard"
          dshPresets={MOCK_DSH_PRESETS}
          onSelectPreset={vi.fn()}
        />,
      );
    });

    expect(host.textContent).toContain('标准模式');
    expect(host.textContent).not.toContain('处理代码、文件和资料');
  });

  it('DSH 模式附翼常驻渲染金色小鲸鱼图标与「模式」标签，模式胶囊紧凑排布', async () => {
    const onSelectPreset = vi.fn();
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="dsh"
          onSelect={vi.fn()}
          agentPreset="standard"
          dshPresets={MOCK_DSH_PRESETS}
          onSelectPreset={onSelectPreset}
        />,
      );
    });

    // 左侧「模式」标签与鲸鱼图标常驻（同构复用，契约 265）
    const label = Array.from(host.querySelectorAll('span')).find(
      (s) => s.textContent === '模式' && s.children.length === 0,
    );
    expect(label).toBeDefined();
    const dshIcon = host.querySelector('svg');
    expect(dshIcon).not.toBeNull();

    const standardBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '标准模式',
    ) as HTMLButtonElement;
    expect(standardBtn).toBeDefined();
    expect(standardBtn.className).toContain('text-[12px]');
    expect(standardBtn.className).toContain('px-2.5');

    // 引擎网格按钮满宽且居中（w-full justify-center），保证三列均匀居中对齐且滑块等宽
    const dshBtn = Array.from(host.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('DSH'),
    ) as HTMLButtonElement;
    expect(dshBtn?.className).toContain('w-full');
    expect(dshBtn?.className).toContain('justify-center');

    await act(async () => {
      standardBtn.click();
    });
    expect(onSelectPreset).toHaveBeenCalledWith('standard');
  });

  it('disabled=true 时引擎与模式胶囊全部禁用且不触发回调', async () => {
    const onSelect = vi.fn();
    const onSelectPreset = vi.fn();
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="dsh"
          onSelect={onSelect}
          agentPreset="standard"
          dshPresets={MOCK_DSH_PRESETS}
          onSelectPreset={onSelectPreset}
          disabled
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every((b) => b.disabled)).toBe(true);
    await act(async () => {
      buttons.forEach((b) => b.click());
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onSelectPreset).not.toHaveBeenCalled();
  });

  it('selectedIds 多选模式：支持多选高亮、达到 maxSelected 禁点未选项、保留已选不可用引擎可取消且不展开 DSH 附翼', async () => {
    const onSelect = vi.fn();
    await act(async () => {
      root.render(
        <EnginePicker
          engines={MOCK_ENGINES}
          engineId="claude"
          selectedIds={['claude', 'kimi']}
          maxSelected={2}
          dshPresets={MOCK_DSH_PRESETS}
          onSelect={onSelect}
        />,
      );
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const claudeBtn = buttons.find((b) => (b.textContent ?? '').trim() === 'Claude Code');
    const kimiBtn = buttons.find((b) => (b.textContent ?? '').trim() === 'Kimi Code');
    const dshBtn = buttons.find((b) => (b.textContent ?? '').trim() === 'DSH');
    expect(claudeBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(kimiBtn?.getAttribute('aria-pressed')).toBe('true');
    // 已选中引擎仅靠白底阴影高亮区分，右侧不再额外渲染对号图标
    expect(claudeBtn?.querySelectorAll('svg')).toHaveLength(1);
    expect(kimiBtn?.querySelectorAll('svg')).toHaveLength(1);
    expect(claudeBtn?.querySelector('.lucide-check')).toBeNull();
    expect(kimiBtn?.querySelector('.lucide-check')).toBeNull();
    expect(kimiBtn?.disabled).toBe(false);
    expect(dshBtn?.disabled).toBe(true);
    // 多选模式下不展开 DSH 附翼
    expect(buttons.find((b) => (b.textContent ?? '').trim() === '标准')).toBeUndefined();

    await act(async () => {
      kimiBtn?.click();
      dshBtn?.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('kimi');
  });
});
