// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AdminCustomAcpStoreSnapshot,
  CustomAcpDiscoveryResult,
  CustomAcpProbeResult,
} from '@shared/customAcp';
import { useCustomAcpStore } from '../store/customAcpStore';
import { useToastStore } from '../store/toastStore';
import { SettingsCustomAcp } from './SettingsCustomAcp';

describe('SettingsCustomAcp 自动发现、一键添加与文件浏览', () => {
  let container: HTMLDivElement;
  let root: Root;

  const emptySnap: AdminCustomAcpStoreSnapshot = {
    profiles: [],
    groupAnchor: {},
    encryptionAvailable: true,
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useCustomAcpStore.setState({
      snapshot: emptySnap,
      loaded: true,
      loading: false,
      loadError: null,
      discovered: [],
      discovering: false,
      discoverScannedAt: null,
      discoverError: null,
      probingId: null,
      lastProbeById: {},
    });
    useToastStore.setState({ active: null });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (window as { cyberslots?: unknown }).cyberslots;
    vi.restoreAllMocks();
  });

  it('挂载自动调用 discover，展示已发现 CLI，一键添加带默认 env 并自动握手测试', async () => {
    const discoveryResult: CustomAcpDiscoveryResult = {
      scannedAt: Date.now(),
      items: [
        {
          id: 'cline',
          label: 'Cline',
          kind: 'popular',
          commandName: 'cline',
          commandPath: '/usr/local/bin/cline',
          resolvedPath: '/usr/local/bin/cline',
          args: ['--acp'],
          defaultEnv: { CLINE_SESSION_BACKEND_MODE: 'local' },
          colorToken: 'cyan',
          runnable: true,
          alreadyAdded: false,
        },
        {
          id: 'codebuddy',
          label: 'CodeBuddy Code',
          kind: 'popular',
          commandName: 'codebuddy',
          commandPath: 'C:\\npm\\codebuddy.cmd',
          suggestedPath: 'C:\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy',
          args: ['--acp'],
          colorToken: 'blue',
          runnable: false,
          issue: 'shim-unwrapped-rejected',
          alreadyAdded: false,
        },
      ],
    };
    const addedSnap: AdminCustomAcpStoreSnapshot = {
      ...emptySnap,
      profiles: [
        {
          id: 'cline',
          label: 'Cline',
          enabled: true,
          command: '/usr/local/bin/cline',
          args: ['--acp'],
          envMeta: [{ key: 'CLINE_SESSION_BACKEND_MODE', isSet: true }],
          icon: { kind: 'monogram', text: 'CL', colorToken: 'cyan' },
          configRevision: 1,
          status: 'unverified',
        },
      ],
    };
    const probeRes: CustomAcpProbeResult = {
      profileId: 'cline',
      mode: 'handshake',
      status: 'initialized',
      protocolVersion: 1,
      agentName: 'Cline ACP',
      checkedAt: Date.now(),
    };

    const customAcpDiscover = vi.fn().mockResolvedValue(discoveryResult);
    const customAcpUpsert = vi.fn().mockResolvedValue(addedSnap);
    const customAcpProbe = vi.fn().mockResolvedValue(probeRes);
    const customAcpPickExecutable = vi.fn().mockResolvedValue('/opt/bin/codebuddy');

    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue(emptySnap),
        customAcpDiscover,
        customAcpUpsert,
        customAcpProbe,
        customAcpPickExecutable,
      },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(customAcpDiscover).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Cline');
    expect(container.textContent).toContain('CodeBuddy Code');

    const buttons = [...container.querySelectorAll('button')];
    const quickAddBtn = buttons.find((b) => b.textContent?.trim() === '一键添加');
    expect(quickAddBtn).toBeDefined();

    await act(async () => {
      quickAddBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(customAcpUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'cline',
        command: '/usr/local/bin/cline',
        args: ['--acp'],
        envPatch: { set: { CLINE_SESSION_BACKEND_MODE: 'local' } },
      }),
    );
    expect(customAcpProbe).toHaveBeenCalledWith('cline', 'handshake');

    // shim 被拒的候选点「选择真实文件」打开表单并预填 suggestedPath，点「浏览…」可覆盖回填路径
    const pickBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '选择真实文件');
    expect(pickBtn).toBeDefined();
    await act(async () => {
      pickBtn!.click();
    });
    const prefilledInputs = [...container.querySelectorAll('input')];
    expect(prefilledInputs.some((i) => i.value === 'C:\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy')).toBe(true);
    const browseBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '浏览…');
    expect(browseBtn).toBeDefined();
    await act(async () => {
      browseBtn!.click();
    });
    expect(customAcpPickExecutable).toHaveBeenCalledTimes(1);
    const inputs = [...container.querySelectorAll('input')];
    expect(inputs.some((i) => i.value === '/opt/bin/codebuddy')).toBe(true);
  });

  it('已配置卡片展示 session 探针返回的模型数与思考深度档数徽章', async () => {
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        profiles: [
          {
            id: 'qoder-cli',
            label: 'Qoder CLI',
            enabled: true,
            command: 'qoderclicn',
            args: ['--acp'],
            envMeta: [],
            icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' },
            configRevision: 1,
            status: 'session-ready',
          },
        ],
      },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [],
      lastProbeById: {
        'qoder-cli': {
          profileId: 'qoder-cli',
          mode: 'session',
          status: 'session-ready',
          modelCount: 3,
          currentModel: 'model-a',
          effortOptions: ['low', 'medium', 'high'],
          currentEffort: 'medium',
          checkedAt: Date.now(),
        },
      },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });

    expect(container.textContent).toContain('3 个模型');
    expect(container.textContent).toContain('3 档思考深度');
  });

  it('编辑表单支持自定义默认模型与默认思考深度并渲染徽章', async () => {
    const updatedSnap: AdminCustomAcpStoreSnapshot = {
      ...emptySnap,
      profiles: [
        {
          id: 'qoder-cli',
          label: 'Qoder CLI',
          enabled: true,
          command: 'qoderclicn',
          args: ['--acp'],
          defaultModel: 'custom-m1',
          defaultEffort: 'high',
          envMeta: [],
          icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' },
          configRevision: 1,
          status: 'session-ready',
        },
      ],
    };
    const customAcpUpsert = vi.fn().mockResolvedValue(updatedSnap);
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue(emptySnap),
        customAcpUpsert,
      },
    });
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        profiles: [
          {
            id: 'qoder-cli',
            label: 'Qoder CLI',
            enabled: true,
            command: 'qoderclicn',
            args: ['--acp'],
            envMeta: [],
            icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' },
            configRevision: 1,
            status: 'session-ready',
          },
        ],
      },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [],
      lastProbeById: {
        'qoder-cli': {
          profileId: 'qoder-cli',
          mode: 'session',
          status: 'session-ready',
          availableModels: [{ id: 'custom-m1', name: 'Custom M1' }],
          effortOptions: ['low', 'high'],
          checkedAt: Date.now(),
        },
      },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    const editBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑');
    await act(async () => {
      editBtn!.click();
    });
    const modelInput = container.querySelector('input[placeholder*="留空跟随 CLI 默认；验证会话后可选"]') as HTMLInputElement;
    const effortInput = container.querySelector('input[placeholder="留空跟随 CLI 默认"]') as HTMLInputElement;
    expect(modelInput).toBeTruthy();
    expect(effortInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(modelInput, 'custom-m1');
      modelInput.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(effortInput, 'high');
      effortInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(customAcpUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'qoder-cli',
        defaultModel: 'custom-m1',
        defaultEffort: 'high',
      }),
    );
    expect(container.textContent).toContain('默认：custom-m1');
    expect(container.textContent).toContain('默认档：high');
  });

  it('可清空附加系统提示，safeStorage 不可用时仍可删除既有环境变量', async () => {
    const customAcpUpsert = vi.fn().mockResolvedValue(emptySnap);
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpList: vi.fn().mockResolvedValue(emptySnap), customAcpUpsert },
    });
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        encryptionAvailable: false,
        profiles: [{
          id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
          systemPrompt: 'OLD-SYSTEM-PROMPT', envMeta: [{ key: 'OLD_SECRET', isSet: true }],
          icon: { kind: 'monogram', text: 'QC', colorToken: 'violet' }, configRevision: 1, status: 'session-ready',
        }],
      },
      loaded: true,
      lastProbeById: {},
    });
    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    const editBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑')!;
    await act(async () => {
      editBtn.click();
    });
    expect(container.textContent).toContain('OLD_SECRET');
    const deleteEnvBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '删除')!;
    await act(async () => {
      deleteEnvBtn.click();
    });
    const promptArea = [...container.querySelectorAll('textarea')].find((el) => el.value === 'OLD-SYSTEM-PROMPT')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(promptArea, '');
      promptArea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存')!;
    await act(async () => {
      saveBtn.click();
    });
    expect(customAcpUpsert).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: '',
      envPatch: { remove: ['OLD_SECRET'] },
    }));
  });

  it('编辑或同 ID 重建后，迟到的旧探针不会重新写回模型缓存', async () => {
    const deferred = Promise.withResolvers<CustomAcpProbeResult>();
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpProbe: vi.fn().mockReturnValue(deferred.promise) },
    });
    const baseProfile = {
      id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
      envMeta: [], icon: { kind: 'monogram' as const, text: 'QC', colorToken: 'violet' as const },
      generation: 'generation-old', configRevision: 1, status: 'session-ready' as const,
    };
    useCustomAcpStore.setState({
      snapshot: { ...emptySnap, profiles: [baseProfile] },
      loaded: true,
      lastProbeById: {},
    });
    const probing = useCustomAcpStore.getState().probe('qoder-cli', 'session');
    useCustomAcpStore.setState((state) => ({
      snapshot: {
        ...state.snapshot,
        profiles: [{ ...baseProfile, generation: 'generation-new', command: 'other-cli' }],
      },
    }));
    deferred.resolve({ profileId: 'qoder-cli', mode: 'session', status: 'session-ready', currentModel: 'stale-model', checkedAt: Date.now() });
    await probing;
    expect(useCustomAcpStore.getState().lastProbeById['qoder-cli']).toBeUndefined();
  });

  it('慢 load 不会倒灌已删除 Profile，同 revision 不同 generation 的探针也会失效', async () => {
    const profile = {
      id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
      envMeta: [], icon: { kind: 'monogram' as const, text: 'QC', colorToken: 'violet' as const },
      generation: 'generation-old', configRevision: 1, status: 'session-ready' as const,
    };
    const deferred = Promise.withResolvers<AdminCustomAcpStoreSnapshot>();
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockReturnValue(deferred.promise),
        customAcpDelete: vi.fn().mockResolvedValue({ ...emptySnap, profiles: [] }),
      },
    });
    const loading = useCustomAcpStore.getState().load();
    await useCustomAcpStore.getState().remove('qoder-cli');
    deferred.resolve({ ...emptySnap, profiles: [profile] });
    await loading;
    expect(useCustomAcpStore.getState().snapshot.profiles).toEqual([]);

    useCustomAcpStore.setState({
      snapshot: { ...emptySnap, profiles: [profile] },
      lastProbeById: {
        'qoder-cli': { profileId: 'qoder-cli', mode: 'session', status: 'session-ready', currentModel: 'stale', checkedAt: 1 },
      },
    });
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpList: vi.fn().mockResolvedValue({ ...emptySnap, profiles: [{ ...profile, generation: 'generation-new' }] }) },
    });
    await useCustomAcpStore.getState().load();
    expect(useCustomAcpStore.getState().lastProbeById['qoder-cli']).toBeUndefined();
  });

  it('主进程推送先到时，慢 load 不会覆盖订阅快照', async () => {
    const profile = {
      id: 'qoder-cli', label: 'Qoder CLI', enabled: true, command: 'qoderclicn', args: ['--acp'],
      envMeta: [], icon: { kind: 'monogram' as const, text: 'QC', colorToken: 'violet' as const },
      generation: 'generation-old', configRevision: 1, status: 'unverified' as const,
    };
    const deferred = Promise.withResolvers<AdminCustomAcpStoreSnapshot>();
    let pushed: ((snapshot: AdminCustomAcpStoreSnapshot) => void) | undefined;
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockReturnValue(deferred.promise),
        onCustomAcpUpdated: vi.fn().mockImplementation((cb) => {
          pushed = cb;
          return () => undefined;
        }),
      },
    });
    const loading = useCustomAcpStore.getState().load();
    useCustomAcpStore.getState().subscribe();
    const latest = { ...emptySnap, profiles: [{ ...profile, generation: 'generation-new', status: 'session-ready' as const }] };
    pushed!(latest);
    deferred.resolve({ ...emptySnap, profiles: [profile] });
    await loading;
    expect(useCustomAcpStore.getState().snapshot.profiles[0]?.generation).toBe('generation-new');
    expect(useCustomAcpStore.getState().snapshot.profiles[0]?.status).toBe('session-ready');
  });

  it('无内存探针缓存时仍展示持久化退出码、stderr 摘要、ABI 失配提示与 detectedNodeRuntime，且编辑表单可保存 nodeRuntime', async () => {
    const updatedSnap: AdminCustomAcpStoreSnapshot = {
      ...emptySnap,
      profiles: [
        {
          id: 'mcode',
          label: 'MiniMax Code',
          enabled: true,
          command: 'C:\\Users\\me\\.minimax-code\\mcode.cmd',
          nodeRuntime: 'C:\\Users\\me\\.minimax-code\\runtime\\node.exe',
          args: ['acp'],
          envMeta: [],
          icon: { kind: 'monogram', text: 'MC', colorToken: 'rose' },
          configRevision: 2,
          status: 'unverified',
        },
      ],
    };
    const customAcpUpsert = vi.fn().mockResolvedValue(updatedSnap);
    const customAcpPickExecutable = vi.fn().mockResolvedValue('C:\\Users\\me\\.minimax-code\\runtime\\node.exe');
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue(emptySnap),
        customAcpUpsert,
        customAcpPickExecutable,
      },
    });
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        profiles: [
          {
            id: 'mcode',
            label: 'MiniMax Code',
            enabled: true,
            command: 'C:\\Users\\me\\.minimax-code\\mcode.cmd',
            args: ['acp'],
            envMeta: [],
            icon: { kind: 'monogram', text: 'MC', colorToken: 'rose' },
            configRevision: 1,
            status: 'spawn-failed',
            lastError: 'ACP stdout stream ended',
            lastExitCode: 1,
            lastStderrSummary: 'NODE_MODULE_VERSION 127 requires NODE_MODULE_VERSION 149',
          },
        ],
      },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [
        {
          id: 'mcode-new',
          label: 'MiniMax New',
          kind: 'popular',
          commandName: 'mcode',
          commandPath: 'C:\\Users\\me\\.minimax-code\\mcode.cmd',
          resolvedPath: 'C:\\Users\\me\\.minimax-code\\node_modules\\@minimax-ai\\code\\cli.js',
          detectedNodeRuntime: 'C:\\Users\\me\\.minimax-code\\runtime\\node.exe',
          args: ['acp'],
          colorToken: 'rose',
          runnable: true,
          alreadyAdded: false,
        },
      ],
      lastProbeById: {},
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });

    expect(container.textContent).toContain('退出码：1');
    expect(container.textContent).toContain('NODE_MODULE_VERSION 127');
    expect(container.textContent).toContain('检测到原生模块 Node ABI 不匹配');
    expect(container.textContent).toContain('检测到随附运行时：C:\\Users\\me\\.minimax-code\\runtime\\node.exe');

    // 点编辑并通过 Node.js 运行时旁的浏览按钮填入路径后保存
    const editBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑');
    expect(editBtn).toBeDefined();
    await act(async () => {
      editBtn!.click();
    });
    const browseBtns = [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '浏览…');
    expect(browseBtns.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      browseBtns[1]!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
    });
    expect(customAcpUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'mcode',
        nodeRuntime: 'C:\\Users\\me\\.minimax-code\\runtime\\node.exe',
      }),
    );
  });

  it('load 与 discover 失败时展示明确告警与重试按钮而非假空态，重试成功后恢复正常', async () => {
    const customAcpList = vi
      .fn()
      .mockRejectedValueOnce(new Error('list ipc failed'))
      .mockResolvedValueOnce(emptySnap);
    const customAcpDiscover = vi
      .fn()
      .mockRejectedValueOnce(new Error('discover ipc failed'))
      .mockResolvedValueOnce({ items: [], scannedAt: Date.now() });

    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpList, customAcpDiscover },
    });

    useCustomAcpStore.setState({
      snapshot: emptySnap,
      loaded: false,
      loading: false,
      loadError: null,
      discovered: [],
      discovering: false,
      discoverScannedAt: null,
      discoverError: null,
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain('无法加载自定义 ACP 配置');
    expect(container.textContent).toContain('list ipc failed');
    expect(container.textContent).not.toContain('尚未配置任何自定义 ACP 引擎。');
    expect(container.textContent).toContain('自动检测本机 ACP CLI 失败');
    expect(container.textContent).toContain('discover ipc failed');
    expect(container.textContent).not.toContain('未在本机检测到新的预设 ACP CLI');

    // 点击两个告警条中的重试按钮，均应清错并恢复到真实空态
    const retryBtns = [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '重试');
    expect(retryBtns).toHaveLength(2);
    for (const btn of retryBtns) {
      await act(async () => {
        btn.click();
      });
    }
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain('无法加载自定义 ACP 配置');
    expect(container.textContent).not.toContain('自动检测本机 ACP CLI 失败');
    expect(container.textContent).toContain('尚未配置任何自定义 ACP 引擎。');
    expect(container.textContent).toContain('未在本机检测到新的预设 ACP CLI');
  });

  it('storeCorrupt 为 true 时顶部显示只读告警且列表区不显示矛盾的「尚未配置」文案', async () => {
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue({ ...emptySnap, storeCorrupt: true }),
        customAcpDiscover: vi.fn().mockResolvedValue({ items: [], scannedAt: Date.now() }),
      },
    });
    useCustomAcpStore.setState({
      snapshot: { ...emptySnap, storeCorrupt: true },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [],
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });

    expect(container.textContent).toContain('custom-acp-profiles.json 解析失败或来自更新版本');
    expect(container.textContent).toContain('配置文件当前处于只读保护状态');
    expect(container.textContent).not.toContain('尚未配置任何自定义 ACP 引擎。');
    const addBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('添加自定义 ACP 引擎'));
    expect(addBtn?.disabled).toBe(true);
  });

  it('慢 load 失败不会覆盖主进程已推送的最新快照或注入过期错误', async () => {
    const deferred = Promise.withResolvers<AdminCustomAcpStoreSnapshot>();
    let pushed: ((snapshot: AdminCustomAcpStoreSnapshot) => void) | undefined;
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockReturnValue(deferred.promise),
        onCustomAcpUpdated: vi.fn().mockImplementation((cb) => {
          pushed = cb;
          return () => undefined;
        }),
      },
    });

    const loading = useCustomAcpStore.getState().load();
    useCustomAcpStore.getState().subscribe();
    pushed!(emptySnap);
    deferred.reject(new Error('stale list timeout'));
    await loading;

    expect(useCustomAcpStore.getState().loaded).toBe(true);
    expect(useCustomAcpStore.getState().loadError).toBeNull();
  });

  it('一键添加遇 Harness 禁用探针时提示已添加（非错误），禁用探针按钮且后续添加跳过重复探针', async () => {
    const first = {
      id: 'cline',
      label: 'Cline',
      kind: 'popular' as const,
      commandName: 'cline',
      commandPath: '/usr/local/bin/cline',
      args: ['--acp'],
      colorToken: 'cyan' as const,
      runnable: true,
      alreadyAdded: false,
    };
    const second = {
      id: 'grok',
      label: 'Grok Build',
      kind: 'popular' as const,
      commandName: 'grok',
      commandPath: '/usr/local/bin/grok',
      args: ['agent', 'stdio'],
      colorToken: 'slate' as const,
      runnable: true,
      alreadyAdded: false,
    };
    const profileFor = (c: typeof first | typeof second) => ({
      id: c.id,
      label: c.label,
      enabled: true,
      command: c.commandPath,
      args: c.args,
      envMeta: [],
      icon: { kind: 'monogram' as const, text: 'CL', colorToken: c.colorToken },
      configRevision: 1,
      status: 'unverified' as const,
    });
    const customAcpUpsert = vi
      .fn()
      .mockResolvedValueOnce({ ...emptySnap, profiles: [profileFor(first)] })
      .mockResolvedValueOnce({ ...emptySnap, profiles: [profileFor(first), profileFor(second)] });
    const customAcpProbe = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "Error invoking remote method 'custom-acp:probe': HarnessIsolationError: [CS_HARNESS_DENIED] Harness blocked custom-acp:probe: operation is disabled in Harness mode",
        ),
      );
    const customAcpDiscover = vi.fn().mockResolvedValue({ items: [first, second], scannedAt: Date.now() });

    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpList: vi.fn().mockResolvedValue(emptySnap), customAcpDiscover, customAcpUpsert, customAcpProbe },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const addFirst = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '一键添加')!;
    await act(async () => {
      addFirst.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(customAcpProbe).toHaveBeenCalledTimes(1);
    const firstToast = useToastStore.getState().active;
    expect(firstToast?.kind).toBe('info');
    expect(firstToast?.message).toBe('已添加「Cline」（离线隔离测试模式不执行自动握手探测）');
    expect(container.textContent).toContain('离线测试模式已禁用外部探针');

    const handshakeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '握手测试')!;
    const sessionBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '验证会话')!;
    expect(handshakeBtn.disabled).toBe(true);
    expect(sessionBtn.disabled).toBe(true);

    // 第二个候选再次一键添加时不再重复调用已被拒的 custom-acp:probe
    const addSecond = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '一键添加')!;
    await act(async () => {
      addSecond.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(customAcpProbe).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().active?.kind).toBe('info');
    expect(useToastStore.getState().active?.message).toBe('已添加「Grok Build」（离线隔离测试模式不执行自动握手探测）');
  });

  it('一键添加后遇非 Harness 探针异常时以 warn 明确说明已添加，并剥离 IPC 前缀', async () => {
    const candidate = {
      id: 'cline',
      label: 'Cline',
      kind: 'popular' as const,
      commandName: 'cline',
      commandPath: '/usr/local/bin/cline',
      args: ['--acp'],
      colorToken: 'cyan' as const,
      runnable: true,
      alreadyAdded: false,
    };
    const customAcpUpsert = vi.fn().mockResolvedValue({
      ...emptySnap,
      profiles: [{
        id: 'cline', label: 'Cline', enabled: true, command: '/usr/local/bin/cline', args: ['--acp'],
        envMeta: [], icon: { kind: 'monogram' as const, text: 'CL', colorToken: 'cyan' as const },
        configRevision: 1, status: 'unverified' as const,
      }],
    });
    const customAcpProbe = vi
      .fn()
      .mockRejectedValue(new Error("Error invoking remote method 'custom-acp:probe': Error: probe channel crashed"));

    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue(emptySnap),
        customAcpDiscover: vi.fn().mockResolvedValue({ items: [candidate], scannedAt: Date.now() }),
        customAcpUpsert,
        customAcpProbe,
      },
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const addBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '一键添加')!;
    await act(async () => {
      addBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('warn');
    expect(toast?.message).toBe('已添加「Cline」，但自动握手探测失败：probe channel crashed');
    const handshakeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '握手测试')!;
    expect(handshakeBtn.disabled).toBe(false);
  });

  it('手动点击握手测试遇 Harness 拒绝时给出 info 模式提示并禁用探针按钮，且只读态一键添加禁用样式对齐', async () => {
    const customAcpProbe = vi
      .fn()
      .mockRejectedValue(
        new Error(
          "Error invoking remote method 'custom-acp:probe': HarnessIsolationError: [CS_HARNESS_DENIED] Harness blocked custom-acp:probe: operation is disabled in Harness mode",
        ),
      );
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: { customAcpProbe },
    });
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        profiles: [{
          id: 'codebuddy', label: 'CodeBuddy Code', enabled: true, command: 'codebuddy', args: ['--acp'],
          envMeta: [], icon: { kind: 'monogram' as const, text: 'CC', colorToken: 'blue' as const },
          configRevision: 1, status: 'unverified' as const,
        }],
      },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [],
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    const handshakeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '握手测试')!;
    await act(async () => {
      handshakeBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(useToastStore.getState().active?.kind).toBe('info');
    expect(useToastStore.getState().active?.message).toBe('当前离线隔离测试模式不支持启动外部 CLI 探针');
    expect(handshakeBtn.disabled).toBe(true);
    expect(container.textContent).toContain('离线测试模式已禁用外部探针');

    // 只读态一键添加按钮的禁用态样式与顶部添加按钮保持一致（cursor-not-allowed + opacity-45）
    useCustomAcpStore.setState({
      snapshot: { ...emptySnap, storeCorrupt: true },
      loaded: true,
      discoverScannedAt: Date.now(),
      discovered: [{
        id: 'cline', label: 'Cline', kind: 'popular', commandName: 'cline', commandPath: '/usr/local/bin/cline',
        args: ['--acp'], colorToken: 'cyan', runnable: true, alreadyAdded: false,
      }],
    });
    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    const quickAddBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '一键添加')!;
    expect(quickAddBtn.disabled).toBe(true);
    expect(quickAddBtn.className).toContain('disabled:cursor-not-allowed');
    expect(quickAddBtn.className).toContain('disabled:opacity-45');
  });

  it('常用预设在自动发现与一键添加中使用内置品牌图标，且已有字母徽章预设可一键切回内置图标', async () => {
    const grokProfile = {
      id: 'grok',
      label: 'Grok Build',
      enabled: true,
      command: '/usr/local/bin/grok',
      args: ['agent', 'stdio'],
      envMeta: [],
      icon: { kind: 'monogram' as const, text: 'GB', colorToken: 'slate' as const },
      configRevision: 1,
      status: 'unverified' as const,
    };
    const customAcpUpsert = vi.fn().mockResolvedValue({ ...emptySnap, profiles: [grokProfile] });
    Object.defineProperty(window, 'cyberslots', {
      configurable: true,
      value: {
        customAcpList: vi.fn().mockResolvedValue({ ...emptySnap, profiles: [grokProfile] }),
        customAcpDiscover: vi.fn().mockResolvedValue({
          scannedAt: Date.now(),
          items: [{
            id: 'codebuddy',
            label: 'CodeBuddy Code',
            kind: 'popular',
            commandName: 'codebuddy',
            commandPath: '/usr/local/bin/codebuddy',
            args: ['--acp'],
            colorToken: 'blue',
            runnable: true,
            alreadyAdded: false,
          }],
        }),
        customAcpUpsert,
        customAcpProbe: vi.fn().mockResolvedValue({
          profileId: 'codebuddy',
          mode: 'handshake',
          status: 'initialized',
          checkedAt: Date.now(),
        }),
      },
    });
    useCustomAcpStore.setState({
      snapshot: {
        ...emptySnap,
        profiles: [grokProfile],
      },
      loaded: true,
      discoverScannedAt: null,
      discovered: [],
    });

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 发现列表的 CodeBuddy Code 渲染 SVG 品牌图标而非字母徽章 span
    const codebuddyRow = [...container.querySelectorAll('div')].find(
      (d) => d.textContent?.includes('CodeBuddy Code') && d.textContent?.includes('/usr/local/bin/codebuddy'),
    );
    expect(codebuddyRow?.querySelector('svg[viewBox="0 0 21 21"]')).toBeTruthy();

    // 一键添加写入 kind: 'preset'（同时保留 text 兼容旧版降级）
    const quickAdd = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '一键添加')!;
    await act(async () => {
      quickAdd.click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(customAcpUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'codebuddy',
        icon: { kind: 'preset', presetId: 'codebuddy', text: 'CC', colorToken: 'blue' },
      }),
    );

    // 已有 monogram 的 Grok Build 打开编辑后可一键切回「内置品牌图标」
    const editBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '编辑')!;
    await act(async () => {
      editBtn.click();
    });
    const presetModeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '内置品牌图标')!;
    expect(presetModeBtn).toBeDefined();
    await act(async () => {
      presetModeBtn.click();
    });
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存')!;
    await act(async () => {
      saveBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(customAcpUpsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'grok',
        icon: { kind: 'preset', presetId: 'grok', text: 'GB', colorToken: 'slate' },
      }),
    );
  });

  it('安全提示卡使用中性样式、重新扫描成功后原地显示对勾反馈、删除采用单按钮原地二次确认', async () => {
    vi.useFakeTimers();
    try {
      const customAcpDiscover = vi
        .fn()
        .mockResolvedValueOnce({ scannedAt: Date.now(), items: [] })
        .mockRejectedValueOnce(new Error('scan failed'));
      const customAcpDelete = vi.fn().mockResolvedValue(emptySnap);
      Object.defineProperty(window, 'cyberslots', {
        configurable: true,
        value: { customAcpDiscover, customAcpDelete },
      });
      useCustomAcpStore.setState({
        snapshot: {
          ...emptySnap,
          profiles: [{
            id: 'qoder', label: 'Qoder', enabled: true, command: 'qoder', args: ['--acp'],
            envMeta: [], icon: { kind: 'monogram', text: 'QD', colorToken: 'blue' },
            configRevision: 1, status: 'unverified',
          }],
        },
        loaded: true,
        discoverScannedAt: Date.now(),
        discovered: [],
      });

      await act(async () => {
        root.render(<SettingsCustomAcp />);
      });

      // 1. 安全提示卡采用中性底色与图标，不再使用 warn 报错/告警色
      const notice = container.querySelector('[data-testid="custom-acp-security-notice"]');
      expect(notice).not.toBeNull();
      expect(notice!.className).toContain('bg-bg-panel/80');
      expect(notice!.className).not.toContain('bg-warn');
      expect(notice!.querySelector('svg')?.getAttribute('class') ?? '').not.toContain('text-warn');

      // 2. 点击「重新扫描」成功后原地变「已扫描」+ 对勾；1.5s 内紧接着再次扫描失败立即清掉旧成功态
      const rescanBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '重新扫描')!;
      await act(async () => {
        rescanBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(customAcpDiscover).toHaveBeenCalledTimes(1);
      expect(rescanBtn.textContent?.trim()).toBe('已扫描');
      expect(rescanBtn.querySelector('svg.lucide-check, svg.text-ok')).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(200);
        rescanBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(customAcpDiscover).toHaveBeenCalledTimes(2);
      expect(rescanBtn.textContent?.trim()).toBe('重新扫描');
      expect(rescanBtn.querySelector('svg.text-ok')).toBeNull();

      // 3. 删除按钮原地二次确认：首击仅原地切换为「再点一次确认删除」，不出现「取消」按钮；3s 超时自动复归；再次两击完成删除
      const delBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '删除')!;
      await act(async () => {
        delBtn.click();
      });
      expect(delBtn.textContent?.trim()).toBe('再点一次确认删除');
      expect(delBtn.getAttribute('data-armed')).toBe('true');
      expect([...container.querySelectorAll('button')].some((b) => b.textContent?.trim() === '取消')).toBe(false);
      expect(customAcpDelete).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(3000);
      });
      expect(delBtn.textContent?.trim()).toBe('删除');
      expect(delBtn.getAttribute('data-armed')).toBeNull();

      await act(async () => {
        delBtn.click();
      });
      await act(async () => {
        delBtn.click();
        await Promise.resolve();
      });
      expect(customAcpDelete).toHaveBeenCalledWith('qoder');
    } finally {
      vi.useRealTimers();
    }
  });

  it('仅发现 VS Code copilot-shim 转发器时不计入已检测数量、不允许一键添加，点「选择真实 CLI」仅打开空路径表单且不保存/握手', async () => {
    const { useCustomAcpStore } = await import('../store/customAcpStore');
    const customAcpUpsert = vi.fn();
    const customAcpProbe = vi.fn();
    useCustomAcpStore.setState({
      loaded: true,
      loading: false,
      discovering: false,
      discoverScannedAt: Date.now(),
      discoverError: null,
      loadError: null,
      snapshot: {
        storeCorrupt: false,
        encryptionAvailable: true,
        groupAnchor: {},
        profiles: [],
      },
      discovered: [
        {
          id: 'qoder-cli',
          label: 'Qoder CLI',
          kind: 'popular',
          commandName: 'qoderclicn',
          commandPath: 'C:\\Users\\me\\AppData\\Roaming\\npm\\qoderclicn.cmd',
          args: ['--acp'],
          colorToken: 'violet',
          runnable: true,
          alreadyAdded: false,
        },
        {
          id: 'copilot',
          label: 'GitHub Copilot',
          kind: 'popular',
          commandName: 'copilot',
          commandPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\copilot-shim\\copilot.exe',
          suggestedPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin\\copilot-shim\\copilot.exe',
          args: ['--acp'],
          colorToken: 'slate',
          // 即使上游传 runnable: true，deprioritizedForwarder 仍必须阻断计数与一键添加
          runnable: true,
          deprioritizedForwarder: true,
          alreadyAdded: false,
        },
      ],
    });
    vi.stubGlobal('window', Object.assign(window, {
      api: {
        ...(window as unknown as { api?: Record<string, unknown> }).api,
        customAcpList: vi.fn(async () => useCustomAcpStore.getState().snapshot),
        customAcpDiscover: vi.fn(async () => ({ items: useCustomAcpStore.getState().discovered, scannedAt: Date.now() })),
        customAcpUpsert,
        customAcpProbe,
      },
    }));

    await act(async () => {
      root.render(<SettingsCustomAcp />);
    });

    // 标题计数徽标应为 1（仅 Qoder CLI），不计入 copilot-shim
    const titleSpan = [...container.querySelectorAll('span')].find((el) => el.textContent?.trim() === '本机已检测到');
    expect(titleSpan?.nextElementSibling?.textContent?.trim()).toBe('1');

    // 展示依赖缺失文案与官方安装页链接，且不展示「运行 copilot」误导提示或「一键添加」
    expect(container.textContent).toContain('仅发现 VS Code 转发器，未发现独立 GitHub Copilot CLI');
    expect(container.textContent).toContain('npm i -g @github/copilot');
    expect(container.textContent).toContain('https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli');
    expect(container.textContent).not.toContain('终端运行 copilot');

    const selectBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '选择真实 CLI');
    expect(selectBtn).toBeDefined();
    expect(container.textContent).not.toContain('无法安全解包');

    await act(async () => {
      selectBtn!.click();
    });

    // 仅打开手动配置表单，不预填 shim 路径，不保存、不启用、不自动握手
    const cmdInput = container.querySelector('input[placeholder="输入裸命令（如 codebuddy）、绝对路径，或点击浏览"]') as HTMLInputElement | null;
    expect(cmdInput).not.toBeNull();
    expect(cmdInput!.value).toBe('');
    expect(customAcpUpsert).not.toHaveBeenCalled();
    expect(customAcpProbe).not.toHaveBeenCalled();
  });
});
