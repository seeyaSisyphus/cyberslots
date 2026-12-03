import { beforeEach, describe, expect, it } from 'vitest';
import { RpcError } from './client';
import { rpcErrorMessage } from './errors';
import { useI18nStore } from '../i18n';

describe('rpcErrorMessage', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
  });
  it('method_not_found 给出版本过旧提示', () => {
    expect(rpcErrorMessage(new RpcError(-32601, 'method_not_found'), '读取失败')).toContain('桌面端版本过旧');
  });
  it('普通错误原样返回', () => {
    expect(rpcErrorMessage(new Error('boom'), '读取失败')).toBe('boom');
    expect(rpcErrorMessage({}, '读取失败')).toBe('读取失败');
  });

  // 主进程 fs.* 的原因码是英文机器码，直接显示给用户毫无意义
  //（实测：点开 AI 正文里的相对引用，预览错误条写着 path_not_absolute）。
  it('★ 已知原因码翻成词典文案，不裸露英文机器码', () => {
    useI18nStore.setState({ locale: 'zh' });
    const notFound = rpcErrorMessage(new Error('file_not_found'), '读取失败', { path: 'tmp/a.md' });
    expect(notFound).not.toContain('file_not_found');
    expect(notFound).toContain('tmp/a.md');

    // path_not_absolute 正是本次缺陷用户看到的那个码，必须被翻译掉。
    const notAbs = rpcErrorMessage(new Error('path_not_absolute'), '读取失败', { path: 'tmp/a.md' });
    expect(notAbs).not.toContain('path_not_absolute');
    expect(notAbs).toContain('tmp/a.md');

    // 带前缀的形态（invalid_params: xxx）按尾段识别，并说明区外拒读的真实原因。
    const prefixed = rpcErrorMessage(new Error('invalid_params: path_outside_workspace'), '读取失败', { path: '/tmp/report.md' });
    expect(prefixed).not.toContain('path_outside_workspace');
    expect(prefixed).toContain('不在当前对话的工作区内');
    expect(prefixed).toContain('/tmp/report.md');
  });

  it('区外错误优先使用主进程回带的原始引用', () => {
    useI18nStore.setState({ locale: 'zh' });
    const err = new RpcError(-32602, 'path_outside_workspace', { path: '/tmp/from-host.md' });
    const text = rpcErrorMessage(err, '读取失败');
    expect(text).toContain('/tmp/from-host.md');
    expect(text).not.toContain('{path}');
  });

  it('缺少路径参数时也不泄露未替换的占位符', () => {
    useI18nStore.setState({ locale: 'zh' });
    const text = rpcErrorMessage(new Error('file_not_found'), '读取失败');
    expect(text).toBe('读取失败');
    expect(text).not.toContain('{path}');
  });

  it('未知原因码仍回落原文（保住诊断线索）', () => {
    useI18nStore.setState({ locale: 'zh' });
    expect(rpcErrorMessage(new Error('some_unknown_reason'), '读取失败')).toBe('some_unknown_reason');
  });

  it('英文界面同样有文案（zh/en 齐备）', () => {
    useI18nStore.setState({ locale: 'en' });
    const en = rpcErrorMessage(new Error('file_not_found'), 'failed', { path: 'tmp/a.md' });
    expect(en).not.toContain('file_not_found');
    expect(en).toContain('tmp/a.md');
    const outside = rpcErrorMessage(new Error('path_outside_workspace'), 'failed', { path: '/tmp/report.md' });
    expect(outside).toContain('outside the current conversation');
    expect(outside).toContain('/tmp/report.md');
  });
});
