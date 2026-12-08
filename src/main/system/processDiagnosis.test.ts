import { describe, expect, it } from 'vitest';
import { setMainLang } from '../i18n';
import {
  attributeByTree,
  buildDiagnosisReport,
  buildProcessRoleSummary,
  buildTopologyProcessGroups,
  detectAppRoot,
  diffUsage,
  parseProcRows,
  summarizeDiagnosis,
  type RawProcRow,
} from './processDiagnosis';

const row = (pid: number, ppid: number, name: string, ws = 0, cpu100ns = 0): RawProcRow => ({
  pid,
  ppid,
  name,
  workingSetBytes: ws,
  cpuTime100ns: cpu100ns,
});

describe('parseProcRows', () => {
  it('解析 CIM 原始大小写字段，并容忍单元素不成数组', () => {
    const rows = parseProcRows({
      ProcessId: 42,
      ParentProcessId: 1,
      Name: 'node.exe',
      WorkingSetSize: '1048576',
      KernelModeTime: '10',
      UserModeTime: 20,
    });
    expect(rows).toEqual([
      { pid: 42, ppid: 1, name: 'node.exe', workingSetBytes: 1048576, cpuTime100ns: 30 },
    ]);
  });

  it('数组形态逐条解析；缺 pid/ppid 的整条丢弃（零值进程会污染归属合计）', () => {
    const rows = parseProcRows([
      { ProcessId: 1, ParentProcessId: 0, Name: 'a.exe', WorkingSetSize: 1, KernelModeTime: 0, UserModeTime: 0 },
      { ParentProcessId: 1, Name: 'missing-pid.exe' },
      { ProcessId: 3, Name: 'missing-ppid.exe' },
      null,
      'junk',
    ]);
    expect(rows.map((r) => r.pid)).toEqual([1]);
  });

  it('负的 CPU 时间钳到 0；空名回落 pid 占位', () => {
    const rows = parseProcRows([{ ProcessId: 7, ParentProcessId: 1, Name: '', WorkingSetSize: -5, KernelModeTime: -9, UserModeTime: -9 }]);
    expect(rows).toEqual([{ pid: 7, ppid: 1, name: 'pid-7', workingSetBytes: 0, cpuTime100ns: 0 }]);
  });

  it('剔除 System Idle Process —— 它累积的是空闲时间，计入外部会虚增外因', () => {
    // 实测事故：一份报告把 Idle 的 59% 记成「其余程序」占用，结论被推向「外部导致」。
    const rows = parseProcRows([
      { ProcessId: 0, ParentProcessId: 0, Name: 'System Idle Process', WorkingSetSize: 8192, KernelModeTime: 5_600_000_000_000, UserModeTime: 0 },
      { ProcessId: 4, ParentProcessId: 0, Name: 'System', WorkingSetSize: 1, KernelModeTime: 10, UserModeTime: 0 },
    ]);
    expect(rows.map((r) => r.name)).toEqual(['System']);
  });
});

describe('attributeByTree', () => {
  it('沿 ppid 递归认领整棵后代树，其余归外部', () => {
    const rows = [
      row(100, 1, 'CyberSlots.exe'), // 本程序主进程
      row(101, 100, 'CyberSlots.exe'), // 渲染进程
      row(102, 100, 'node.exe'), // 引擎 CLI
      row(103, 102, 'node.exe'), // 引擎的子进程
      row(200, 1, 'chrome.exe'), // 别的程序
      row(201, 200, 'chrome.exe'),
    ];
    const { ours, others } = attributeByTree(rows, 100);
    expect(ours.map((r) => r.pid).sort((a, b) => a - b)).toEqual([100, 101, 102, 103]);
    expect(others.map((r) => r.pid).sort((a, b) => a - b)).toEqual([200, 201]);
  });

  it('名同实异：机器上多个同名 node.exe，只认树内的那个', () => {
    const rows = [
      row(100, 1, 'CyberSlots.exe'),
      row(102, 100, 'node.exe'), // 我们的引擎
      row(300, 1, 'node.exe'), // 别的 node（例如别人的构建）
    ];
    const { ours, others } = attributeByTree(rows, 100);
    expect(ours.map((r) => r.pid)).toEqual([100, 102]);
    expect(others.map((r) => r.pid)).toEqual([300]);
  });

  it('父进程先退出留下的悬空孙进程：不算本程序侧（宁可少算不虚报）', () => {
    const rows = [
      row(100, 1, 'CyberSlots.exe'),
      row(999, 55555, 'node.exe'), // 父 55555 已不在采样里
    ];
    const { ours, others } = attributeByTree(rows, 100);
    expect(ours.map((r) => r.pid)).toEqual([100]);
    expect(others.map((r) => r.pid)).toEqual([999]);
  });

  it('PID 复用造出的环不死循环', () => {
    const rows = [row(100, 1, 'CyberSlots.exe'), row(101, 102, 'a.exe'), row(102, 101, 'b.exe')];
    const { ours, others } = attributeByTree(rows, 100);
    expect(ours.map((r) => r.pid)).toEqual([100]);
    expect(others).toHaveLength(2);
  });

  it('rootPid 不在采样里时本程序侧为空', () => {
    const rows = [row(200, 1, 'chrome.exe')];
    const { ours, others } = attributeByTree(rows, 100);
    expect(ours).toEqual([]);
    expect(others.map((r) => r.pid)).toEqual([200]);
  });
});

describe('diffUsage', () => {
  it('按整机归一：8 核窗口内吃满 1 核 = 12.5%', () => {
    const before = [row(1, 0, 'a.exe', 1024, 0)];
    const after = [row(1, 0, 'a.exe', 2048, 1e7)]; // 1e7 × 100ns = 1 秒 CPU 时间
    const usage = diffUsage(before, after, 1000, 8);
    expect(usage).toHaveLength(1);
    expect(usage[0]!.cpuPercent).toBe(12.5);
    expect(usage[0]!.memoryBytes).toBe(2048);
  });

  it('采样窗本拍才出现的进程不给估值（无前值可差分）', () => {
    const usage = diffUsage([row(1, 0, 'a.exe', 0, 0)], [row(1, 0, 'a.exe', 0, 0), row(2, 1, 'new.exe', 0, 999)], 1000, 8);
    expect(usage.map((u) => u.pid)).toEqual([1]);
  });

  it('CPU 时间回绕/复用钳到 0，不产生负占用', () => {
    const usage = diffUsage([row(1, 0, 'a.exe', 0, 5e7)], [row(1, 0, 'a.exe', 0, 1e7)], 1000, 8);
    expect(usage[0]!.cpuPercent).toBe(0);
  });

  it('窗口为 0 时不给 NaN/Infinity', () => {
    const usage = diffUsage([row(1, 0, 'a.exe', 0, 0)], [row(1, 0, 'a.exe', 0, 1e7)], 0, 8);
    expect(usage[0]!.cpuPercent).toBe(0);
  });
});

describe('buildDiagnosisReport', () => {
  const base = {
    rootPid: 100,
    cores: 8,
    totalMemoryBytes: 32 * 1024 ** 3,
    thresholdPercent: 80,
    at: 1_700_000_000_000,
  };

  it('本程序侧占大头 → app-dominated', () => {
    const report = buildDiagnosisReport({
      ...base,
      cpuPercent: 90,
      memoryPercent: 90,
      // 本程序 80% CPU / 27GB；全机用了 28.8GB → 份额 > 50%
      appUsage: [
        { pid: 100, ppid: 1, name: 'CyberSlots.exe', cpuPercent: 10, memoryBytes: 2 * 1024 ** 3 },
        { pid: 102, ppid: 100, name: 'node.exe', cpuPercent: 70, memoryBytes: 25 * 1024 ** 3 },
      ],
      externalUsage: [{ pid: 200, ppid: 1, name: 'other.exe', cpuPercent: 5, memoryBytes: 1024 ** 3 }],
    });
    expect(report.verdict).toBe('app-dominated');
    expect(report.app.count).toBe(2);
    expect(report.app.cpuPercent).toBe(80);
    // 明细按 CPU 降序
    expect(report.app.processes[0]!.name).toBe('node.exe');
    expect(report.reason).toContain('本程序侧占整机遇用资源');
  });

  it('别的程序占大头 → external-dominated', () => {
    const report = buildDiagnosisReport({
      ...base,
      cpuPercent: 95,
      memoryPercent: 88,
      appUsage: [{ pid: 100, ppid: 1, name: 'CyberSlots.exe', cpuPercent: 3, memoryBytes: 512 * 1024 ** 2 }],
      externalUsage: [{ pid: 200, ppid: 1, name: 'render.exe', cpuPercent: 85, memoryBytes: 26 * 1024 ** 3 }],
    });
    expect(report.verdict).toBe('external-dominated');
    expect(report.reason).toContain('压力主要来自本程序之外');
  });

  it('本程序侧不占大头即明确回答「不是本程序」——不推给 inconclusive', () => {
    const report = buildDiagnosisReport({
      ...base,
      cpuPercent: 85,
      memoryPercent: 85,
      // 本程序 10% / 全机 85% ≈ 12% 份额，其余都不占大头
      appUsage: [{ pid: 100, ppid: 1, name: 'CyberSlots.exe', cpuPercent: 10, memoryBytes: 1024 ** 3 }],
      externalUsage: [{ pid: 200, ppid: 1, name: 'x.exe', cpuPercent: 20, memoryBytes: 1024 ** 3 }],
    });
    // 用户问的是「是不是本程序造成的」，答案是「不是」就必须直说
    expect(report.verdict).toBe('external-dominated');
    expect(report.reason).toContain('压力主要来自本程序之外');
  });

  it('压根没采到样本 → inconclusive（无依据时不硬套归因）', () => {
    const report = buildDiagnosisReport({
      ...base,
      cpuPercent: 85,
      memoryPercent: 85,
      appUsage: [],
      externalUsage: [],
    });
    expect(report.verdict).toBe('inconclusive');
    expect(report.reason).toContain('不做归因');
  });

  it('内存单侧过半也判 app-dominated（CPU 份额很低时）', () => {
    const report = buildDiagnosisReport({
      ...base,
      cpuPercent: 10,
      memoryPercent: 90,
      appUsage: [{ pid: 100, ppid: 1, name: 'CyberSlots.exe', cpuPercent: 1, memoryBytes: 28 * 1024 ** 3 }],
      externalUsage: [],
    });
    expect(report.verdict).toBe('app-dominated');
  });
});

describe('summarizeDiagnosis', () => {
  it('输出结论文本与两侧 Top 明细', () => {
    const report = buildDiagnosisReport({
      rootPid: 100,
      cores: 8,
      totalMemoryBytes: 32 * 1024 ** 3,
      thresholdPercent: 80,
      at: 0,
      cpuPercent: 90,
      memoryPercent: 90,
      appUsage: [{ pid: 102, ppid: 100, name: 'node.exe', cpuPercent: 70, memoryBytes: 25 * 1024 ** 3 }],
      externalUsage: [{ pid: 200, ppid: 1, name: 'other.exe', cpuPercent: 5, memoryBytes: 1024 ** 3 }],
    });
    const text = summarizeDiagnosis(report);
    expect(text).toContain('node.exe#102');
    expect(text).toContain('判据：');
    expect(text).toContain('本程序侧 1 进程');
  });
});

describe('detectAppRoot', () => {
  it('认出应用主进程：父进程不是另一个 CyberSlots.exe 的那个', () => {
    const rows = [
      row(100, 50, 'explorer.exe'),      // 外部父进程
      row(200, 100, 'CyberSlots.exe'),   // 主进程（父是 explorer）
      row(201, 200, 'CyberSlots.exe'),   // 渲染进程（父是主进程）
      row(202, 200, 'CyberSlots.exe'),   // GPU 进程（父是主进程）
      row(300, 200, 'node.exe'),         // 引擎 CLI，在主进程树下
    ];
    const root = detectAppRoot(rows);
    expect(root?.pid).toBe(200);
  });

  it('多实例（两个主进程）取常驻内存最大的那个', () => {
    const rows = [
      row(100, 1, 'explorer.exe'),
      row(200, 100, 'CyberSlots.exe', 1000),
      row(400, 100, 'CyberSlots.exe', 9000), // 另一个实例，内存更大
      row(201, 200, 'CyberSlots.exe'),
      row(401, 400, 'CyberSlots.exe'),
    ];
    expect(detectAppRoot(rows)?.pid).toBe(400);
  });

  it('大小写与路径差异不影响判定（名字按不区分大小写匹配）', () => {
    const rows = [row(100, 50, 'explorer.exe'), row(200, 100, 'CYBERSLOTS.EXE'), row(201, 200, 'cyberslots.exe')];
    expect(detectAppRoot(rows)?.pid).toBe(200);
  });

  it('Windows 启动器已退出但应用子树完整时仍锚定主进程', () => {
    const rows = [
      row(200, 999, 'CyberSlots.exe', 8000),
      row(201, 200, 'CyberSlots.exe', 1000),
      row(202, 200, 'node.exe', 500),
    ];
    expect(detectAppRoot(rows)?.pid).toBe(200);
  });

  it('应用没在跑 → null（调用方须如实说明口径，不得假装知道）', () => {
    expect(detectAppRoot([row(1, 0, 'node.exe'), row(2, 1, 'explorer.exe')])).toBeNull();
    expect(detectAppRoot([])).toBeNull();
  });

  it('主进程缺采样或父进程证据缺失 → fail-closed，不误认 Helper/渲染进程', () => {
    expect(detectAppRoot([row(201, 200, 'CyberSlots.exe')])).toBeNull();
    expect(detectAppRoot([row(201, 200, 'CyberSlots Helper (Renderer)')])).toBeNull();
    expect(detectAppRoot([row(201, 200, 'cyberslots')])).toBeNull();
  });

  it('识别 Linux/AppImage 主程序与 deleted 后缀，并兼容 macOS Helper', () => {
    const rows = [
      row(50, 1, 'bash'),
      row(200, 50, '/tmp/.mount_CyberS123/cyberslots (deleted)', 8000),
      row(201, 200, 'cyberslots', 1000),
      row(202, 200, 'CyberSlots Helper (Renderer)', 2000),
    ];
    expect(detectAppRoot(rows)?.pid).toBe(200);
  });
});


describe('buildTopologyProcessGroups', () => {
  it('groups by tree and executable name without guessing Electron internal roles', () => {
    const groups = buildTopologyProcessGroups([
      row(100, 1, 'cyberslots'),
      row(101, 100, 'cyberslots'),
      row(102, 100, 'node'),
      row(200, 1, 'chrome'),
    ], 100);
    expect(groups.root.map((row) => row.pid)).toEqual([100]);
    expect(groups.sameApplicationName.map((row) => row.pid)).toEqual([101]);
    expect(groups.otherDescendants.map((row) => row.pid)).toEqual([102]);
    expect(groups.external.map((row) => row.pid)).toEqual([200]);
  });
});

describe('buildProcessRoleSummary', () => {
  it('uses exact Electron types and keeps non-Electron descendants separate', () => {
    const summary = buildProcessRoleSummary(
      [
        { pid: 100, type: 'Browser' },
        { pid: 101, type: 'Tab' },
        { pid: 102, type: 'GPU' },
        { pid: 103, type: 'Utility' },
      ],
      [
        { pid: 100, ppid: 1, name: 'CyberSlots', cpuPercent: 1, memoryBytes: 100 },
        { pid: 101, ppid: 100, name: 'CyberSlots', cpuPercent: 2, memoryBytes: 200 },
        { pid: 102, ppid: 100, name: 'CyberSlots', cpuPercent: 3, memoryBytes: 300 },
        { pid: 103, ppid: 100, name: 'CyberSlots', cpuPercent: 4, memoryBytes: 400 },
        { pid: 104, ppid: 100, name: 'node', cpuPercent: 5, memoryBytes: 500 },
      ],
    );
    expect(summary.main.count).toBe(1);
    expect(summary.renderer.processes[0]?.pid).toBe(101);
    expect(summary.gpu.processes[0]?.pid).toBe(102);
    expect(summary.utility.processes[0]?.pid).toBe(103);
    expect(summary.childProcesses.processes.map((row) => row.pid)).toEqual([104]);
  });
});

describe('processDiagnosis (English localization)', () => {
  it('formats verdict rationale and diagnosis summary in English when mainLang is en', () => {
    setMainLang('en');
    try {
      const appReport = buildDiagnosisReport({
        rootPid: 100,
        cores: 4,
        totalMemoryBytes: 16 * 1024 ** 3,
        cpuPercent: 80,
        memoryPercent: 50,
        thresholdPercent: 80,
        appUsage: [{ pid: 100, ppid: 1, name: 'CyberSlots.exe', cpuPercent: 60, memoryBytes: 2 * 1024 ** 3 }],
        externalUsage: [{ pid: 200, ppid: 1, name: 'chrome.exe', cpuPercent: 10, memoryBytes: 1 * 1024 ** 3 }],
        at: 1_700_000_000_000,
      });
      expect(appReport.verdict).toBe('app-dominated');
      expect(appReport.reason).toContain('This app accounts for');
      const summary = summarizeDiagnosis(appReport);
      expect(summary).toContain('Rationale:');
      expect(summary).toContain('App 1 processes');
      expect(summary).toContain('Other processes 1');
    } finally {
      setMainLang('zh');
    }
  });
});
