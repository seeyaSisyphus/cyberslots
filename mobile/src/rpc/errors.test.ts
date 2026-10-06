import { describe, expect, it } from 'vitest';
import { RpcError } from './client';
import { rpcErrorMessage } from './errors';
import { useI18nStore } from '../i18n';

describe('rpcErrorMessage', () => {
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
    const notFound = rpcErrorMessage(new Error('file_not_found'), '读取失败');
    expect(notFound).not.toContain('file_not_found');
    expect(notFound).not.toBe('读取失败');

    // path_not_absolute 正是本次缺陷用户看到的那个码，必须被翻译掉。
    const notAbs = rpcErrorMessage(new Error('path_not_absolute'), '读取失败');
    expect(notAbs).not.toContain('path_not_absolute');

    // 带前缀的形态（invalid_params: xxx）按尾段识别。
    const prefixed = rpcErrorMessage(new Error('invalid_params: path_outside_workspace'), '读取失败');
    expect(prefixed).not.toContain('path_outside_workspace');
  });

  it('未知原因码仍回落原文（保住诊断线索）', () => {
    useI18nStore.setState({ locale: 'zh' });
    expect(rpcErrorMessage(new Error('some_unknown_reason'), '读取失败')).toBe('some_unknown_reason');
  });

  it('英文界面同样有文案（zh/en 齐备）', () => {
    useI18nStore.setState({ locale: 'en' });
    const en = rpcErrorMessage(new Error('file_not_found'), 'failed');
    expect(en).not.toContain('file_not_found');
    expect(en).not.toBe('failed');
  });
});
