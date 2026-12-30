import { waitForEnabledButton } from './testing/interactions';
import { version as appVersion } from '../package.json';
import { resetApiMock } from './testing/apiMock';
import { makeSettings, makeCandidate, makeJob, makeGame } from './testing/fixtures';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api } from './api';
import App from './App';
import { engineQuickGroups } from './gameStatus';
import type { Game, JobPage, ScanCandidate, Settings } from './types';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true }));
const nativeWindow = vi.hoisted(() => ({
  isMaximized: vi.fn().mockResolvedValue(false),
  destroy: vi.fn().mockResolvedValue(undefined),
  onCloseRequested: vi.fn(),
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => nativeWindow }));
vi.mock('./api', async (original) => {
  const { api } = await original<typeof import('./api')>();
  const { createApiMock } = await import('./testing/apiMock');
  return { api: createApiMock(api) };
});

const config: Settings = makeSettings({});
const candidate: ScanCandidate = makeCandidate({
  install_path: 'E:/Butter/游戏',
  suggested_title: '游戏',
  executables: [
    {
      relative_path: 'main-v1.2.exe',
      architecture: 'Unknown',
      score: 100,
      size_bytes: 1,
      modified_ms: 0,
    },
  ],
  warnings: ['不应显示的技术细节'],
  suggested_version: 'v1.2',
  version_source: 'file_name',
  elapsed_ms: 5,
});
const job: JobPage = makeJob({
  id: 'scan',
  root: config.game_root,
  phase: '分析',
  total: 1,
  processed: 1,
  elapsed_ms: 5,
  changes: [candidate],
  next_cursor: 1,
  change_count: 1,
});
const game: Game = makeGame({
  canonical_title: '已登记游戏',
  display_title: '已登记游戏',
  install_path: 'E:/Butter/已登记游戏',
  current_version: 'Final',
  main_executable: '任意.exe',
});

async function openDetail() {
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: game.display_title }));
  return screen.getByRole('dialog', { name: game.display_title });
}

it('quick search can save a confirmed directory without recognized files and keeps other drafts editable', async () => {
  const location = '%USERPROFILE%/AppData/LocalLow/Studio/Project';
  vi.mocked(api.games).mockResolvedValue([game]);
  vi.mocked(api.findSaveLocations).mockResolvedValue([
    {
      path: location,
      reason: 'Player.log 指向当前游戏的安装目录，尚未发现可辨认的存档文件',
      files: [],
      can_add: true,
    },
  ]);
  vi.mocked(api.addSaveLocation)
    .mockRejectedValueOnce(new Error('位置已失效'))
    .mockResolvedValue({ ...game, save_paths: [location] });
  const detail = await openDetail();
  showDetailTab('存档位置');
  fireEvent.click(within(detail).getByRole('button', { name: '快速查找存档' }));
  const add = await within(detail).findByRole('button', { name: '加入位置 ' + location });
  const paths = within(detail).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement;
  fireEvent.change(paths, { target: { value: 'D:/草稿' } });
  fireEvent.click(add);
  await within(detail).findByText(/位置已失效/);
  expect(paths.value).toBe('D:/草稿');
  fireEvent.click(add);
  await within(detail).findByRole('button', { name: '已加入 ' + location });
  expect(api.addSaveLocation).toHaveBeenLastCalledWith(game.id, location);
  expect(paths.value).toBe('D:/草稿\n' + location);
  expect(api.saveGame).not.toHaveBeenCalled();
  expect(api.startGameAnalysis).not.toHaveBeenCalled();
  fireEvent.change(paths, { target: { value: location } });
  expect(
    (within(detail).getByRole('button', { name: '保存资料' }) as HTMLButtonElement).disabled,
  ).toBe(true);
});

describe('library organization', () => {
  it('keeps manual organization changes when a completed scan synchronization returns later', async () => {
    const tagged = { ...game, tags: [{ id: 'tag', name: '汉化' }] };
    let finishSync!: (games: Game[]) => void;
    vi.mocked(api.games).mockResolvedValue([tagged]);
    vi.mocked(api.syncScanMetadata).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSync = resolve;
        }),
    );
    vi.mocked(api.setFavorite).mockResolvedValue({ ...tagged, favorite: true });
    vi.mocked(api.setPlayStatuses).mockResolvedValue([
      { ...tagged, favorite: true, play_status: 'COMPLETED' },
    ]);
    render(<App />);
    await waitForEnabledButton('扫描目录');
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    await waitFor(() => expect(api.syncScanMetadata).toHaveBeenCalledOnce());
    goLibrary();
    await waitForEnabledButton(`收藏 ${game.display_title}`);
    fireEvent.click(screen.getByRole('button', { name: `收藏 ${game.display_title}` }));
    await screen.findByRole('button', { name: `取消收藏 ${game.display_title}` });
    await waitForEnabledButton('批量选择');
    fireEvent.click(screen.getByRole('button', { name: '批量选择' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前筛选结果' }));
    fireEvent.click(screen.getByRole('button', { name: '批量标记为已通关' }));
    await screen.findByText('已选 0 个');
    await waitForEnabledButton('结束选择');
    fireEvent.click(screen.getByRole('button', { name: '结束选择' }));
    await act(async () => {
      finishSync([{ ...game, engine: 'Unity' }]);
    });
    expect(screen.getByRole('button', { name: `取消收藏 ${game.display_title}` })).toBeTruthy();
    const row = screen.getByRole('row', { name: new RegExp(game.display_title) });
    expect(row.textContent).toContain('已通关');
    expect(row.textContent).toContain('汉化');
    vi.mocked(api.setPlayStatuses).mockResolvedValueOnce([{ ...tagged, play_status: 'PLAYING' }]);
    fireEvent.click(within(row).getByRole('button', { name: /修改游玩状态/ }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(within(row).getByRole('button', { name: '正在玩' }));
    fireEvent.click(within(row).getByRole('button', { name: '正在玩' }));
    await waitFor(() =>
      expect(within(row).getByRole('button', { name: /修改游玩状态/ }).textContent).toBe('正在玩'),
    );
    expect(api.setPlayStatuses).toHaveBeenLastCalledWith([game.id], 'PLAYING');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(row.textContent).toContain('Unity');
  });
  it('blocks favorites and batch edits until a successful launch request finishes', async () => {
    let finishLaunch!: (value: Game) => void;
    vi.mocked(api.games).mockResolvedValue([{ ...game, favorite: true }]);
    vi.mocked(api.play).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishLaunch = resolve;
        }),
    );
    vi.mocked(api.setFavorite).mockResolvedValue(game);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: `启动 ${game.display_title}` }));
    const favorite = screen.getByRole('button', { name: `取消收藏 ${game.display_title}` });
    expect((favorite as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(favorite);
    expect(api.setFavorite).not.toHaveBeenCalled();
    await waitForEnabledButton('批量选择');
    fireEvent.click(screen.getByRole('button', { name: '批量选择' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '全选当前筛选结果' }));
    expect(
      (screen.getByRole('button', { name: '批量标记为已通关' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((screen.getByRole('button', { name: '批量收藏' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('button', { name: '批量收藏' }));
    expect(api.setFavorites).not.toHaveBeenCalled();
    await act(async () => {
      finishLaunch({ ...game, play_status: 'PLAYING', last_launched_at: '2026-10-18T00:00:00Z' });
    });
    expect(
      (screen.getByRole('button', { name: '批量标记为已通关' }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '结束选择' }));
    await waitForEnabledButton(`取消收藏 ${game.display_title}`);
    fireEvent.click(screen.getByRole('button', { name: `取消收藏 ${game.display_title}` }));
    await screen.findByRole('button', { name: `收藏 ${game.display_title}` });
    expect(api.setFavorite).toHaveBeenCalledExactlyOnceWith(game.id, false);
    expect(screen.getByRole('row', { name: new RegExp(game.display_title) }).textContent).toContain(
      '正在玩',
    );
  });
  it.each(['list', 'grid'] as const)(
    'keeps every %s favorite disabled when another launch fails but one request remains',
    async (layout) => {
      const other = makeGame({ id: 'other', display_title: 'Other', favorite: true });
      const idle = makeGame({ id: 'idle', display_title: 'Idle' });
      let finishLaunch!: (value: Game) => void;
      vi.mocked(api.games).mockResolvedValue([game, other, idle]);
      vi.mocked(api.play).mockImplementation((id) =>
        id === game.id
          ? new Promise((resolve) => {
              finishLaunch = resolve;
            })
          : Promise.reject(new Error('synthetic launch gate failure')),
      );
      vi.mocked(api.setFavorite).mockResolvedValue({ ...idle, favorite: true });
      render(<App />);
      await screen.findByRole('button', { name: game.display_title });
      if (layout === 'grid') fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
      fireEvent.click(screen.getByRole('button', { name: `启动 ${game.display_title}` }));
      const favorites = () =>
        [game, other, idle].map(
          (value) =>
            screen.getByRole('button', {
              name: `${value.favorite ? '取消收藏' : '收藏'} ${value.display_title}`,
            }) as HTMLButtonElement,
        );
      expect(favorites().every((button) => button.disabled)).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '收藏 Idle' }));
      expect(api.setFavorite).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '启动 Other' }));
      await screen.findByText('Error: synthetic launch gate failure');
      expect(favorites().every((button) => button.disabled)).toBe(true);
      expect(api.setFavorite).not.toHaveBeenCalled();
      await act(async () => {
        finishLaunch({ ...game, play_status: 'PLAYING' });
      });
      await waitFor(() => expect(favorites().every((button) => !button.disabled)).toBe(true));
      fireEvent.click(screen.getByRole('button', { name: '收藏 Idle' }));
      await screen.findByRole('button', { name: '取消收藏 Idle' });
      expect(api.setFavorite).toHaveBeenCalledExactlyOnceWith(idle.id, true);
    },
  );
  it.each(['list', 'grid'] as const)(
    'saves favorites in %s without opening details or launching and keeps failed changes',
    async (layout) => {
      const favorite = { ...game, favorite: true };
      vi.mocked(api.setFavorite)
        .mockResolvedValueOnce(favorite)
        .mockRejectedValueOnce(new Error('synthetic favorite failure'));
      render(<App />);
      await screen.findByRole('button', { name: game.display_title });
      if (layout === 'grid') fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
      fireEvent.click(screen.getByRole('button', { name: `收藏 ${game.display_title}` }));
      const remove = await screen.findByRole('button', { name: `取消收藏 ${game.display_title}` });
      expect(api.setFavorite).toHaveBeenLastCalledWith(game.id, true);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.play).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '收藏' }));
      expect(screen.getByRole('button', { name: game.display_title })).toBeTruthy();
      await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(remove);
      await screen.findByText('Error: synthetic favorite failure');
      expect(screen.getByRole('button', { name: `取消收藏 ${game.display_title}` })).toBeTruthy();
    },
  );

  it('keeps new tag input in the detail dirty guard and saves pending input with the existing form', async () => {
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({
      ...game,
      ...edit,
      tags: (edit.tags ?? []).map((tag, index) => ({ ...tag, id: `tag-${index}` })),
    }));
    const modal = await openDetail();
    fireEvent.change(within(modal).getByLabelText('新标签'), { target: { value: '汉化' } });
    fireEvent.click(within(modal).getByRole('button', { name: '关闭弹窗' }));
    const confirmation = screen.getByRole('dialog', { name: '放弃未保存修改？' });
    fireEvent.click(within(confirmation).getByRole('button', { name: '继续编辑' }));
    fireEvent.click(within(modal).getByRole('button', { name: '保存资料' }));
    await waitFor(() => expect(api.saveGame).toHaveBeenCalledOnce());
    expect(vi.mocked(api.saveGame).mock.calls[0][0].tags).toEqual([{ id: '', name: '汉化' }]);
    await waitFor(() =>
      expect(
        (within(modal).getByRole('button', { name: '保存资料' }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    expect((within(modal).getByLabelText('新标签') as HTMLInputElement).value).toBe('');
    expect(within(modal).getByRole('button', { name: '移除标签 汉化' })).toBeTruthy();
  });

  it('renames tags across games and removes deleted tag filters without touching game files', async () => {
    let finishLaunch!: (value: Game) => void;
    vi.mocked(api.play).mockImplementation(
      () => new Promise<Game>((resolve) => (finishLaunch = resolve)),
    );
    let tags = [{ id: 'tag', name: '汉化' }];
    let library = [
      { ...game, tags, favorite: true },
      makeGame({ id: 'other', display_title: 'Other' }),
    ];
    vi.mocked(api.games).mockImplementation(async () => library);
    vi.mocked(api.libraryTags).mockImplementation(async () => tags);
    vi.mocked(api.renameTag).mockImplementation(async (id, name) => {
      tags = [{ id, name }];
      library = library.map((value) => (value.id === game.id ? { ...value, tags } : value));
    });
    vi.mocked(api.deleteTag).mockImplementation(async () => {
      tags = [];
      library = library.map((value) => ({ ...value, tags: [] }));
    });
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    fireEvent.click(screen.getByRole('button', { name: `启动 ${game.display_title}` }));
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '筛选游戏' })).getByLabelText('汉化'),
    );
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(screen.queryByRole('button', { name: 'Other' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }));
    fireEvent.click(screen.getByRole('button', { name: '管理标签' }));
    const manager = screen.getByRole('dialog', { name: '管理标签' });
    const rename = within(manager).getByRole('button', { name: '重命名标签 汉化' });
    const deleteTag = within(manager).getByRole('button', { name: '删除标签 汉化' });
    expect((rename as HTMLButtonElement).disabled).toBe(true);
    expect((deleteTag as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(rename);
    fireEvent.click(deleteTag);
    expect(api.renameTag).not.toHaveBeenCalled();
    expect(api.deleteTag).not.toHaveBeenCalled();
    await act(async () => finishLaunch({ ...library[0], play_status: 'PLAYING' }));
    await waitFor(() => expect((rename as HTMLButtonElement).disabled).toBe(false));
    expect((deleteTag as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(manager).getByRole('button', { name: '重命名标签 汉化' }));
    const renameDialog = screen.getByRole('dialog', { name: '重命名标签' });
    const nameInput = within(renameDialog).getByRole<HTMLInputElement>('textbox', {
      name: '标签名称',
    });
    expect(document.activeElement).toBe(nameInput);
    expect(nameInput.selectionEnd).toBe('汉化'.length);
    fireEvent.change(nameInput, { target: { value: '剧情向' } });
    vi.mocked(api.libraryTags).mockRejectedValueOnce(new Error('读取标签失败'));
    fireEvent.click(within(renameDialog).getByRole('button', { name: '保存名称' }));
    await waitFor(() => expect(api.renameTag).toHaveBeenCalledWith('tag', '剧情向'));
    expect((await within(manager).findByRole('alert')).textContent).toContain(
      '修改已保存，标签列表刷新失败',
    );
    expect(screen.queryByRole('dialog', { name: '重命名标签' })).toBeNull();
    fireEvent.click(within(manager).getByRole('button', { name: '重试刷新' }));
    const remove = await within(manager).findByRole('button', { name: '删除标签 剧情向' });
    expect(api.renameTag).toHaveBeenCalledTimes(1);
    await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(remove);
    const deleteDialog = screen.getByRole('dialog', { name: '删除标签？' });
    expect(within(deleteDialog).getByText(/从 1 个游戏移除此标记/)).toBeTruthy();
    fireEvent.click(within(deleteDialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '删除标签？' })).toBeNull();
    expect(api.deleteTag).not.toHaveBeenCalled();
    fireEvent.click(remove);
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '删除标签？' })).getByRole('button', {
        name: '确认删除标签',
      }),
    );
    await waitFor(() =>
      expect(within(manager).queryByRole('button', { name: '删除标签 剧情向' })).toBeNull(),
    );
    expect(within(manager).getAllByRole('button', { name: /关闭/ })).toHaveLength(1);
    fireEvent.click(within(manager).getByRole('button', { name: '关闭弹窗' }));
    const filters = screen.getByRole('dialog', { name: '筛选游戏' });
    expect(within(filters).queryByRole('checkbox', { name: '剧情向' })).toBeNull();
    fireEvent.click(within(filters).getByRole('button', { name: '完成' }));
    expect(await screen.findByRole('button', { name: 'Other' })).toBeTruthy();
    expect(api.deleteFiles).not.toHaveBeenCalled();
    expect(api.removeGame).not.toHaveBeenCalled();
  });

  it.each(['关闭弹窗', 'Escape'])(
    'returns from tag management with %s without applying or losing the filter draft',
    async (action) => {
      vi.mocked(api.games).mockResolvedValue([
        { ...game, favorite: true },
        makeGame({ id: 'other', display_title: 'Other' }),
      ]);
      render(<App />);
      await screen.findByRole('button', { name: game.display_title });
      fireEvent.click(screen.getByRole('button', { name: '筛选' }));
      const filters = screen.getByRole('dialog', { name: '筛选游戏' });
      const body = within(filters).getByRole('region', { name: '筛选内容' });
      body.scrollTop = 240;
      fireEvent.click(within(filters).getByLabelText('只看收藏'));
      fireEvent.click(within(filters).getByRole('button', { name: '管理标签' }));
      const manager = screen.getByRole('dialog', { name: '管理标签' });
      expect(filters.hasAttribute('data-modal-covered')).toBe(true);
      expect(manager.hasAttribute('data-modal-covered')).toBe(false);
      if (action === 'Escape')
        fireEvent(manager, new Event('cancel', { bubbles: true, cancelable: true }));
      else fireEvent.click(within(manager).getByRole('button', { name: action }));
      expect(screen.queryByRole('dialog', { name: '管理标签' })).toBeNull();
      expect(screen.getByRole('dialog', { name: '筛选游戏' })).toBe(filters);
      expect(filters.hasAttribute('data-modal-covered')).toBe(false);
      expect(body.scrollTop).toBe(240);
      expect((within(filters).getByLabelText('只看收藏') as HTMLInputElement).checked).toBe(true);
      expect(screen.getByRole('button', { name: 'Other' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '筛选' }).getAttribute('aria-pressed')).toBe(
        'false',
      );
      fireEvent.click(within(filters).getByRole('button', { name: '完成' }));
      expect(screen.queryByRole('button', { name: 'Other' })).toBeNull();
      expect(screen.getByRole('button', { name: '筛选 (1)' }).getAttribute('aria-pressed')).toBe(
        'true',
      );
    },
  );

  it('selects existing tags directly and preserves detail edits through tag renames and deletion', async () => {
    let tags = [
      { id: 'a', name: '汉化' },
      { id: 'b', name: '剧情向' },
    ];
    let saved = { ...game, tags: tags.slice(0, 1) };
    vi.mocked(api.games).mockImplementation(async () => [saved]);
    vi.mocked(api.libraryTags).mockImplementation(async () => tags);
    vi.mocked(api.renameTag).mockImplementation(async (id, name) => {
      tags = tags.map((tag) => (tag.id === id ? { ...tag, name } : tag));
      saved = {
        ...saved,
        tags: saved.tags.map((tag) => tags.find((value) => value.id === tag.id)!),
      };
    });
    vi.mocked(api.deleteTag).mockImplementation(async (id) => {
      tags = tags.filter((tag) => tag.id !== id);
      saved = { ...saved, tags: saved.tags.filter((tag) => tag.id !== id) };
    });
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...saved, ...edit }));
    const detail = await openDetail();
    const choices = within(detail).getByRole('group', { name: '选择标签' });
    const option = within(choices).getByRole('button', { name: '剧情向' });
    expect(option.closest('details')).toBeNull();
    fireEvent.click(option);
    fireEvent.change(within(detail).getByLabelText('新标签'), { target: { value: '待整理' } });
    fireEvent.click(within(detail).getByRole('button', { name: '添加' }));
    fireEvent.change(within(detail).getByLabelText('显示名称'), {
      target: { value: '未保存的名称' },
    });
    fireEvent.click(within(detail).getByRole('button', { name: '管理标签' }));
    const manager = screen.getByRole('dialog', { name: '管理标签' });
    fireEvent.click(within(manager).getByRole('button', { name: '重命名标签 汉化' }));
    const renameDialog = screen.getByRole('dialog', { name: '重命名标签' });
    const nameInput = within(renameDialog).getByRole<HTMLInputElement>('textbox', {
      name: '标签名称',
    });
    fireEvent.change(nameInput, { target: { value: '中文' } });
    fireEvent(renameDialog, new Event('cancel', { bubbles: true, cancelable: true }));
    const discard = screen.getByRole('dialog', { name: '放弃标签名称修改？' });
    fireEvent.click(within(discard).getByRole('button', { name: '继续编辑' }));
    expect(nameInput.value).toBe('中文');
    fireEvent.click(within(renameDialog).getByRole('button', { name: '保存名称' }));
    await within(manager).findByRole('button', { name: '删除标签 中文' });
    await within(detail).findByRole('button', { name: '移除标签 中文' });
    const remove = within(manager).getByRole('button', { name: '删除标签 剧情向' });
    await waitFor(() => expect((remove as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(remove);
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '删除标签？' })).getByRole('button', {
        name: '确认删除标签',
      }),
    );
    await waitFor(() =>
      expect(within(detail).queryByRole('button', { name: '移除标签 剧情向' })).toBeNull(),
    );
    await waitFor(() =>
      expect(
        (within(manager).getByRole('button', { name: '重命名标签 中文' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    fireEvent.click(within(manager).getByRole('button', { name: '关闭弹窗' }));
    expect(screen.getByRole('dialog', { name: game.display_title })).toBe(detail);
    expect((within(detail).getByLabelText('显示名称') as HTMLInputElement).value).toBe(
      '未保存的名称',
    );
    expect(within(detail).getByRole('button', { name: '移除标签 待整理' })).toBeTruthy();
    expect(api.saveGame).not.toHaveBeenCalled();
    fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
    await waitFor(() => expect(api.saveGame).toHaveBeenCalledOnce());
    expect(vi.mocked(api.saveGame).mock.calls[0][0]).toMatchObject({
      display_title: '未保存的名称',
      tags: [
        { id: 'a', name: '中文' },
        { id: '', name: '待整理' },
      ],
    });
  });

  it.each(['list', 'grid'] as const)(
    'batch-favorites %s games with failure retry, view changes and favorite filtering',
    async (layout) => {
      const library = [
        { ...game, play_status: 'PLAYING' as const, tags: [{ id: 'tag', name: '汉化' }] },
        makeGame({ id: 'other', display_title: 'Other', favorite: true }),
        makeGame({ id: 'idle', display_title: 'Idle' }),
      ];
      vi.mocked(api.games).mockResolvedValue(library);
      vi.mocked(api.setFavorites).mockImplementation(async (ids, favorite) =>
        library
          .filter((value) => ids.includes(value.id))
          .map((value) => ({
            ...value,
            favorite,
            play_status: 'UNPLAYED',
            tags: [],
          })),
      );
      let rejectSave!: (reason: Error) => void;
      vi.mocked(api.setFavorites).mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectSave = reject;
          }),
      );
      render(<App />);
      await screen.findByRole('button', { name: game.display_title });
      if (layout === 'grid') fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
      fireEvent.click(screen.getByRole('button', { name: '批量选择' }));
      const all = screen.getByRole('checkbox', { name: '全选当前筛选结果' }) as HTMLInputElement;
      if (layout === 'list') expect(all.closest('th')?.textContent).toContain('游戏');
      const checkbox = screen.getByRole('checkbox', { name: `选择 ${game.display_title}` });
      fireEvent.click(checkbox);
      expect(all.indeterminate).toBe(true);
      expect(checkbox.closest('[data-library-game]')?.classList.contains('is-batch-selected')).toBe(
        true,
      );
      fireEvent.click(all);
      expect(screen.getByText('已选 3 个')).toBeTruthy();
      expect(screen.queryByRole('combobox', { name: '批量目标状态' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '批量收藏' }));
      for (const button of within(screen.getByRole('group', { name: '批量操作' })).getAllByRole(
        'button',
      )) {
        expect((button as HTMLButtonElement).disabled).toBe(true);
      }
      fireEvent.click(screen.getByRole('button', { name: '批量收藏' }));
      expect(api.setFavorites).toHaveBeenCalledOnce();
      await act(async () => rejectSave(new Error('synthetic favorite batch failure')));
      await screen.findByText('Error: synthetic favorite batch failure');
      expect(screen.getByText('已选 3 个')).toBeTruthy();
      await waitForEnabledButton('批量收藏');
      fireEvent.click(screen.getByRole('button', { name: '批量收藏' }));
      await screen.findByText('已选 0 个');
      expect(new Set(vi.mocked(api.setFavorites).mock.lastCall?.[0])).toEqual(
        new Set(library.map((value) => value.id)),
      );
      expect(vi.mocked(api.setFavorites).mock.lastCall?.[1]).toBe(true);
      await waitForEnabledButton('结束选择');
      fireEvent.click(screen.getByRole('button', { name: '结束选择' }));
      for (const value of library)
        expect(
          screen.getByRole('button', { name: `取消收藏 ${value.display_title}` }),
        ).toBeTruthy();
      const item = screen
        .getByRole('button', { name: game.display_title })
        .closest<HTMLElement>(layout === 'list' ? 'tr' : '.game-card')!;
      expect(within(item).getByText('正在玩')).toBeTruthy();
      expect(within(item).getByText('汉化')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '收藏' }));
      fireEvent.click(screen.getByRole('button', { name: '批量选择' }));
      fireEvent.click(screen.getByRole('checkbox', { name: '全选当前筛选结果' }));
      fireEvent.click(
        screen.getByRole('button', { name: layout === 'list' ? '卡片视图' : '列表视图' }),
      );
      expect(screen.getByText('已选 3 个')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '批量取消收藏' }));
      await screen.findByText('已选 0 个');
      expect(new Set(vi.mocked(api.setFavorites).mock.lastCall?.[0])).toEqual(
        new Set(library.map((value) => value.id)),
      );
      expect(vi.mocked(api.setFavorites).mock.lastCall?.[1]).toBe(false);
      expect(screen.queryByRole('button', { name: game.display_title })).toBeNull();
      expect(api.play).not.toHaveBeenCalled();
      expect(api.deleteFiles).not.toHaveBeenCalled();
    },
  );
  it.each(['list', 'grid'] as const)(
    'bulk-selects all %s results beyond the viewport and clears selections when filtering',
    async (layout) => {
      mockLibraryViewport();
      const library = Array.from({ length: 120 }, (_, index) =>
        makeGame({ id: `id-${index}`, display_title: `Game ${index}` }),
      );
      vi.mocked(api.games).mockResolvedValue(library);
      vi.mocked(api.setPlayStatuses).mockImplementation(async (ids, status) =>
        library
          .filter((value) => ids.includes(value.id))
          .map((value) => ({ ...value, play_status: status })),
      );
      render(<App />);
      await screen.findByRole('button', { name: 'Game 0' });
      if (layout === 'grid') fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
      fireEvent.click(screen.getByRole('button', { name: '批量选择' }));
      expect(screen.getAllByRole('checkbox', { name: /^选择 Game/ }).length).toBeLessThan(120);
      fireEvent.click(screen.getByRole('checkbox', { name: '全选当前筛选结果' }));
      expect(screen.getByText('已选 120 个')).toBeTruthy();
      fireEvent.change(screen.getByRole('combobox', { name: '游戏排序' }), {
        target: { value: 'name-desc' },
      });
      expect(screen.getByText('已选 120 个')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '批量标记为已通关' }));
      await waitFor(() => expect(api.setPlayStatuses).toHaveBeenCalledOnce());
      expect(new Set(vi.mocked(api.setPlayStatuses).mock.calls[0][0])).toEqual(
        new Set(library.map((value) => value.id)),
      );
      expect(vi.mocked(api.setPlayStatuses).mock.calls[0][1]).toBe('COMPLETED');
      await screen.findByText('已选 0 个');
      await waitFor(() =>
        expect(
          (screen.getByRole('checkbox', { name: '全选当前筛选结果' }) as HTMLInputElement).disabled,
        ).toBe(false),
      );
      fireEvent.click(screen.getByRole('checkbox', { name: '全选当前筛选结果' }));
      fireEvent.change(screen.getByPlaceholderText('搜索游戏（名称、别名、路径）'), {
        target: { value: 'Game 119' },
      });
      expect(screen.getByText('已选 0 个')).toBeTruthy();
      fireEvent.click(screen.getByRole('checkbox', { name: '全选当前筛选结果' }));
      vi.mocked(api.setPlayStatuses).mockRejectedValueOnce(new Error('synthetic batch failure'));
      fireEvent.click(screen.getByRole('button', { name: '批量标记为已通关' }));
      await screen.findByText('Error: synthetic batch failure');
      expect(screen.getByText('已选 1 个')).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.play).not.toHaveBeenCalled();
    },
  );
});

it('blocks launches in the list, cards and detail while a task is active', async () => {
  vi.mocked(api.job).mockResolvedValue({ ...job, status: 'running' });
  vi.mocked(api.play).mockResolvedValue(game);
  render(<App />);
  await waitForEnabledButton('扫描目录');
  fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
  await waitFor(() => expect(api.job).toHaveBeenCalledWith('scan', 0));
  goLibrary();
  const quickLaunch = () =>
    screen.getByRole<HTMLButtonElement>('button', { name: `启动 ${game.display_title}` });
  expect(quickLaunch().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
  expect(quickLaunch().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: game.display_title }));
  const modal = screen.getByRole('dialog', { name: game.display_title });
  const launch = within(modal).getByRole('button', { name: '启动' });
  expect((launch as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(launch);
  expect(api.play).not.toHaveBeenCalled();
  vi.mocked(api.job).mockResolvedValue({ ...job, changes: [], next_cursor: 1 });
  await waitFor(() => expect((launch as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(launch);
  await waitFor(() => expect(api.play).toHaveBeenCalledOnce());
});
function showDetailTab(name: string) {
  fireEvent.click(screen.getByRole('tab', { name }));
}

function mockLibraryViewport() {
  // jsdom has no layout: provide real viewport and row sizes, keeping the real virtualizer.
  const viewport = { width: 900, height: 320 };
  for (const property of ['offsetWidth', 'clientWidth'] as const)
    vi.spyOn(HTMLElement.prototype, property, 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('library-scroll') || this.classList.contains('scan-scroll')
        ? viewport.width
        : 0;
    });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains('library-scroll') || this.classList.contains('scan-scroll'))
      return viewport.height;
    if (this.classList.contains('virtual-row'))
      return this.querySelector('.game-link')?.textContent === 'Game 0' ? 96 : 64;
    if (this.classList.contains('virtual-card-row')) return 280;
    if (this.classList.contains('scan-virtual-row'))
      return this.querySelector('.override') ? 280 : 150;
    return 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('library-scroll') || this.classList.contains('scan-scroll')
      ? viewport.height
      : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(50000);
  return viewport;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetApiMock(api);
  nativeWindow.destroy.mockResolvedValue(undefined);
  nativeWindow.onCloseRequested.mockResolvedValue(vi.fn());
  vi.mocked(api.saveSettings).mockReset();
  vi.mocked(api.saveGame).mockReset();
  vi.mocked(api.openFolder).mockResolvedValue();
  vi.mocked(api.importRecoveryIssues).mockResolvedValue([]);
  vi.mocked(api.startLibraryCheck).mockResolvedValue('');
  vi.mocked(api.duplicateReviews).mockResolvedValue([]);
  vi.mocked(api.syncScanMetadata).mockResolvedValue([]);
  vi.mocked(api.launchHistory).mockResolvedValue([]);
  vi.mocked(api.settings).mockResolvedValue(config);
  vi.mocked(api.games).mockResolvedValue([game]);
  vi.mocked(api.startScan).mockResolvedValue('scan');
  vi.mocked(api.job).mockResolvedValue(job);
  vi.mocked(api.suggestVersion).mockResolvedValue(['v2.0', 'file_name']);
  vi.mocked(api.register).mockResolvedValue('registration');
});

async function scan() {
  render(<App />);
  await waitForEnabledButton('扫描目录');
  fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
  openScan();
  await screen.findByText('启动文件：main-v1.2.exe');
  await waitForEnabledButton('加入游戏库');
}

function goLibrary() {
  fireEvent.click(
    within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
      name: /^游戏库/,
    }),
  );
}
function openScan() {
  fireEvent.click(
    within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
      name: '游戏整理',
    }),
  );
  fireEvent.click(screen.getByRole('tab', { name: '目录扫描' }));
}
function openConfig(section: 'MTool' | '设置') {
  fireEvent.click(screen.getByRole('button', { name: section }));
}
describe('iteration interactions', () => {
  function systemClose() {
    const event = { preventDefault: vi.fn() };
    act(() => nativeWindow.onCloseRequested.mock.calls.at(-1)![0](event));
    expect(event.preventDefault).toHaveBeenCalledOnce();
  }
  it.each(['titlebar', 'system'])(
    'closes an unchanged window through %s and unregisters its listener',
    async (entry) => {
      const stop = vi.fn();
      nativeWindow.onCloseRequested.mockResolvedValue(stop);
      const { unmount } = render(<App />);
      await screen.findByRole('button', { name: game.display_title });
      if (entry === 'system') systemClose();
      else fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
      await waitFor(() => expect(nativeWindow.destroy).toHaveBeenCalledOnce());
      expect(screen.queryByRole('dialog')).toBeNull();
      unmount();
      expect(stop).toHaveBeenCalledOnce();
    },
  );
  it.each(['settings', 'detail'])(
    'guards both close entry points and preserves unsaved %s on cancel',
    async (page) => {
      render(<App />);
      await screen.findByRole('button', { name: game.display_title });
      if (page === 'settings') openConfig('设置');
      else fireEvent.click(screen.getByRole('button', { name: game.display_title }));
      const input = screen.getByRole('textbox', {
        name: page === 'settings' ? /Game Root/ : '版本',
      });
      fireEvent.change(input, { target: { value: 'Unsaved' } });
      fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
      const popup = screen.getByRole('dialog', { name: '关闭前保存修改？' });
      systemClose();
      expect(screen.getAllByRole('dialog', { name: '关闭前保存修改？' })).toHaveLength(1);
      fireEvent.click(within(popup).getByRole('button', { name: '取消关闭' }));
      expect((input as HTMLInputElement).value).toBe('Unsaved');
      expect(nativeWindow.destroy).not.toHaveBeenCalled();
      systemClose();
      fireEvent.click(
        within(screen.getByRole('dialog', { name: '关闭前保存修改？' })).getByRole('button', {
          name: '放弃并关闭',
        }),
      );
      await waitFor(() => expect(nativeWindow.destroy).toHaveBeenCalledOnce());
      expect(api.saveSettings).not.toHaveBeenCalled();
      expect(api.saveGame).not.toHaveBeenCalled();
    },
  );
  it.each(['settings', 'detail'])(
    'saves dirty %s before closing and retains the draft on save failure',
    async (page) => {
      vi.mocked(api.saveSettings)
        .mockRejectedValueOnce(new Error('fixture save failed'))
        .mockImplementation(async (value) => value);
      vi.mocked(api.saveGame)
        .mockRejectedValueOnce(new Error('fixture save failed'))
        .mockImplementation(async (value) => ({ ...game, ...value }));
      render(<App />);
      await screen.findByRole('button', { name: game.display_title });
      if (page === 'settings') openConfig('设置');
      else fireEvent.click(screen.getByRole('button', { name: game.display_title }));
      const input = screen.getByRole('textbox', {
        name: page === 'settings' ? /Game Root/ : '版本',
      });
      fireEvent.change(input, {
        target: { value: page === 'settings' ? 'D:/Edited' : 'Edited v2' },
      });
      systemClose();
      const popup = screen.getByRole('dialog', { name: '关闭前保存修改？' });
      fireEvent.click(within(popup).getByRole('button', { name: '保存并关闭' }));
      await within(popup).findByRole('alert');
      expect(nativeWindow.destroy).not.toHaveBeenCalled();
      expect((input as HTMLInputElement).value).toBe(
        page === 'settings' ? 'D:/Edited' : 'Edited v2',
      );
      fireEvent.click(within(popup).getByRole('button', { name: '保存并关闭' }));
      await waitFor(() => expect(nativeWindow.destroy).toHaveBeenCalledOnce());
      const save = page === 'settings' ? api.saveSettings : api.saveGame;
      expect(save).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenLastCalledWith(
        expect.objectContaining(
          page === 'settings' ? { game_root: 'D:/Edited' } : { current_version: 'Edited v2' },
        ),
      );
    },
  );
  it('blocks titlebar and system close during a running task, then permits normal close', async () => {
    let complete!: (id: string) => void;
    vi.mocked(api.startScan).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
    systemClose();
    expect(nativeWindow.destroy).not.toHaveBeenCalled();
    expect(api.cancel).not.toHaveBeenCalled();
    await screen.findByText('当前任务或保存操作尚未完成，请稍后关闭窗口。');
    vi.mocked(api.job).mockResolvedValue({ ...job, status: 'running' });
    act(() => complete('scan'));
    await waitFor(() => expect(api.job).toHaveBeenCalledWith('scan', 0));
    fireEvent.click(screen.getByRole('button', { name: '关闭窗口' }));
    systemClose();
    expect(nativeWindow.destroy).not.toHaveBeenCalled();
    expect(api.cancel).not.toHaveBeenCalled();
    vi.mocked(api.job).mockResolvedValue(job);
    openScan();
    await screen.findByText('启动文件：main-v1.2.exe');
    await waitForEnabledButton('加入游戏库');
    expect(api.cancel).not.toHaveBeenCalled();
    systemClose();
    await waitFor(() => expect(nativeWindow.destroy).toHaveBeenCalledOnce());
  });
  it('orders organizing after import and defaults to duplicates without starting either task', async () => {
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    const navigation = within(screen.getByRole('navigation', { name: '主导航' }));
    expect(navigation.getAllByRole('button').map((button) => button.textContent)).toEqual([
      '游戏库1',
      '导入',
      '游戏整理',
      'MTool',
    ]);
    fireEvent.click(navigation.getByRole('button', { name: '游戏整理' }));
    expect(screen.getByRole('tab', { name: '重复检查' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(api.startScan).not.toHaveBeenCalled();
    expect(api.startDuplicateCheck).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: '目录扫描' }));
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: 'retained' },
    });
    fireEvent.click(screen.getByRole('tab', { name: '重复检查' }));
    fireEvent.click(screen.getByRole('tab', { name: '目录扫描' }));
    expect((screen.getByRole('textbox', { name: '搜索扫描结果' }) as HTMLInputElement).value).toBe(
      'retained',
    );
  });
  it('defaults an empty library to directory scanning without starting a task', async () => {
    vi.mocked(api.games).mockResolvedValue([]);
    render(<App />);
    await screen.findByText('从你的游戏目录开始');
    fireEvent.click(screen.getByRole('button', { name: '游戏整理' }));
    expect(screen.getByRole('tab', { name: '目录扫描' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(api.startScan).not.toHaveBeenCalled();
    expect(api.startDuplicateCheck).not.toHaveBeenCalled();
  });
  it('opens the same save editor from the hero action and the retained save tab entry', async () => {
    const detail = await openDetail();
    const actions = detail.querySelector('.detail-actions') as HTMLElement;
    expect(
      within(actions)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['启动', '打开目录', '编辑存档', '分析游戏配置']);
    fireEvent.click(within(actions).getByRole('button', { name: '编辑存档' }));
    const editor = await screen.findByRole('dialog', { name: `编辑存档 · ${game.display_title}` });
    await waitFor(() => expect(api.listEditableSaves).toHaveBeenCalledWith(game.id));
    fireEvent.click(within(editor).getByRole('button', { name: '关闭弹窗' }));
    expect(screen.queryByRole('dialog', { name: `编辑存档 · ${game.display_title}` })).toBeNull();
    showDetailTab('存档位置');
    const panel = within(detail).getByRole('tabpanel', { name: '存档位置' });
    fireEvent.click(within(panel).getByRole('button', { name: '编辑存档' }));
    expect(
      await screen.findByRole('dialog', { name: `编辑存档 · ${game.display_title}` }),
    ).toBeTruthy();
    await waitFor(() => expect(api.listEditableSaves).toHaveBeenCalledTimes(2));
    expect(api.saveGame).not.toHaveBeenCalled();
  });
  it('preserves drafts and scroll across detail tabs, and saves status independently', async () => {
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...game, ...edit }));
    vi.mocked(api.setPlayStatuses).mockResolvedValue([{ ...game, play_status: 'COMPLETED' }]);
    const detail = await openDetail();
    const viewport = within(detail).getByRole('region', { name: '游戏详情内容' });
    expect(
      within(detail)
        .getAllByRole('tabpanel')
        .map((panel) => panel.getAttribute('data-detail-tab')),
    ).toEqual(['basic']);
    fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
      target: { value: '修改标题' },
    });
    fireEvent.click(within(detail).getByRole('radio', { name: '已通关' }));
    await within(detail).findByText('游玩状态已自动保存。');
    expect(api.setPlayStatuses).toHaveBeenCalledWith([game.id], 'COMPLETED');
    viewport.scrollTop = 140;
    showDetailTab('启动配置');
    expect(viewport.scrollTop).toBe(0);
    fireEvent.change(within(detail).getByRole('textbox', { name: /启动文件（/ }), {
      target: { value: 'new.exe' },
    });
    showDetailTab('存档位置');
    fireEvent.change(within(detail).getByRole('textbox', { name: /存档位置/ }), {
      target: { value: '<GAME>/save' },
    });
    viewport.scrollTop = 220;
    showDetailTab('存档位置');
    expect(viewport.scrollTop).toBe(220);
    showDetailTab('别名管理');
    fireEvent.change(within(detail).getByRole('textbox', { name: /别名（/ }), {
      target: { value: '另一个名称' },
    });
    fireEvent.keyDown(within(detail).getByRole('tab', { name: '别名管理' }), { key: 'ArrowRight' });
    expect(
      within(detail).getByRole('tab', { name: '记录与管理' }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(within(detail).queryByRole('textbox', { name: '显示名称' })).toBeNull();
    fireEvent.keyDown(within(detail).getByRole('tab', { name: '记录与管理' }), { key: 'Home' });
    expect(viewport.scrollTop).toBe(140);
    expect(
      (within(detail).getByRole('textbox', { name: '显示名称' }) as HTMLInputElement).value,
    ).toBe('修改标题');
    expect(api.saveGame).not.toHaveBeenCalled();
    fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({
          display_title: '修改标题',
          play_status: 'COMPLETED',
          main_executable: 'new.exe',
          save_paths: ['<GAME>/save'],
          aliases: ['另一个名称'],
        }),
      ),
    );
    await screen.findByText('游戏资料已保存。');
    expect(
      (within(detail).getByRole('radio', { name: '已通关' }) as HTMLInputElement).checked,
    ).toBe(true);
    showDetailTab('存档位置');
    expect(viewport.scrollTop).toBe(220);
    expect(
      (within(detail).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement).value,
    ).toBe('<GAME>/save');
    expect(api.play).not.toHaveBeenCalled();
  });
  it.each(['PLAYING', 'COMPLETED', 'UNPLAYED'] as const)(
    'autosaves detail status %s independently and reloads it after reopening the manager',
    async (status) => {
      let stored: Game = { ...game, play_status: status === 'UNPLAYED' ? 'PLAYING' : 'UNPLAYED' };
      vi.mocked(api.games).mockImplementation(async () => [stored]);
      vi.mocked(api.setPlayStatuses).mockImplementation(async (ids, next) => {
        expect(ids).toEqual([game.id]);
        stored = { ...stored, play_status: next };
        return [stored];
      });
      const view = render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: game.display_title }));
      const detail = screen.getByRole('dialog', { name: game.display_title });
      const label = { PLAYING: '正在玩', COMPLETED: '已通关', UNPLAYED: '未启动' }[status];
      fireEvent.click(within(detail).getByRole('radio', { name: label }));
      await within(detail).findByText('游玩状态已自动保存。');
      expect(
        (within(detail).getByRole('button', { name: '保存资料' }) as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(api.saveGame).not.toHaveBeenCalled();
      expect(api.play).not.toHaveBeenCalled();
      expect(stored).toEqual({ ...game, play_status: status });
      view.unmount();
      render(<App />);
      fireEvent.click(await screen.findByRole('button', { name: game.display_title }));
      const reopened = screen.getByRole('dialog', { name: game.display_title });
      expect(
        (within(reopened).getByRole('radio', { name: label }) as HTMLInputElement).checked,
      ).toBe(true);
      expect(api.setPlayStatuses).toHaveBeenCalledOnce();
      fireEvent.click(within(reopened).getByRole('button', { name: '关闭弹窗' }));
      expect(screen.queryByRole('dialog', { name: game.display_title })).toBeNull();
    },
  );
  it('autosaves only the play status when unrelated detail fields are invalid and remain unsaved', async () => {
    vi.mocked(api.setPlayStatuses).mockResolvedValue([{ ...game, play_status: 'COMPLETED' }]);
    const detail = await openDetail();
    fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
      target: { value: '' },
    });
    showDetailTab('启动配置');
    fireEvent.change(within(detail).getByRole('textbox', { name: '启动参数' }), {
      target: { value: '"unfinished' },
    });
    showDetailTab('基础信息');
    fireEvent.click(within(detail).getByRole('radio', { name: '已通关' }));
    await within(detail).findByText('游玩状态已自动保存。');
    expect(api.setPlayStatuses).toHaveBeenCalledWith([game.id], 'COMPLETED');
    expect(api.saveGame).not.toHaveBeenCalled();
    expect(
      (within(detail).getByRole('textbox', { name: '显示名称' }) as HTMLInputElement).value,
    ).toBe('');
    showDetailTab('启动配置');
    expect(
      (within(detail).getByRole('textbox', { name: '启动参数' }) as HTMLInputElement).value,
    ).toBe('"unfinished');
    fireEvent.click(within(detail).getByRole('button', { name: '关闭弹窗' }));
    expect(await screen.findByText('有未保存的修改')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '放弃并关闭' }));
    fireEvent.click(screen.getByRole('button', { name: game.display_title }));
    const reopened = screen.getByRole('dialog', { name: game.display_title });
    expect(
      (within(reopened).getByRole('radio', { name: '已通关' }) as HTMLInputElement).checked,
    ).toBe(true);
    expect(
      (within(reopened).getByRole('textbox', { name: '显示名称' }) as HTMLInputElement).value,
    ).toBe(game.display_title);
  });
  it('keeps the saved status while a request is pending or fails and allows a retry', async () => {
    let rejectStatus!: (reason: Error) => void;
    vi.mocked(api.setPlayStatuses)
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectStatus = reject;
          }),
      )
      .mockResolvedValueOnce([{ ...game, play_status: 'COMPLETED' }]);
    const detail = await openDetail();
    fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
      target: { value: '尚未保存的名称' },
    });
    fireEvent.click(within(detail).getByRole('radio', { name: '已通关' }));
    await within(detail).findByText('正在保存游玩状态…');
    const unplayed = within(detail).getByRole('radio', { name: '未启动' }) as HTMLInputElement;
    expect(unplayed.checked).toBe(true);
    expect(unplayed.matches(':disabled')).toBe(true);
    for (const name of ['启动', '打开目录', '编辑存档', '分析游戏配置', '保存资料'])
      expect((within(detail).getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(
        false,
      );
    const title = within(detail).getByRole('textbox', { name: '显示名称' });
    expect(title.matches(':disabled')).toBe(false);
    fireEvent.change(title, { target: { value: '保存期间继续编辑' } });
    fireEvent.click(within(detail).getByRole('button', { name: '关闭弹窗' }));
    expect(screen.getByRole('dialog', { name: game.display_title })).toBe(detail);
    rejectStatus(new Error('synthetic status failure'));
    await within(detail).findByText(/synthetic status failure/);
    expect(unplayed.checked).toBe(true);
    expect(unplayed.matches(':disabled')).toBe(false);
    fireEvent.click(within(detail).getByRole('radio', { name: '已通关' }));
    await within(detail).findByText('游玩状态已自动保存。');
    expect(api.setPlayStatuses).toHaveBeenCalledTimes(2);
    expect(api.saveGame).not.toHaveBeenCalled();
    expect(
      (within(detail).getByRole('textbox', { name: '显示名称' }) as HTMLInputElement).value,
    ).toBe('保存期间继续编辑');
  });
  it('waits for status autosave before submitting the remaining form without restoring the old status', async () => {
    let finishStatus!: (games: Game[]) => void;
    let finishSave!: () => void;
    vi.mocked(api.setPlayStatuses).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishStatus = resolve;
        }),
    );
    vi.mocked(api.saveGame).mockImplementation(
      (edit) =>
        new Promise((resolve) => {
          finishSave = () => resolve({ ...game, ...edit });
        }),
    );
    const detail = await openDetail();
    fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
      target: { value: '待保存名称' },
    });
    fireEvent.click(within(detail).getByRole('radio', { name: '已通关' }));
    await within(detail).findByText('正在保存游玩状态…');
    fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
    await within(detail).findByText('正在保存游戏资料…');
    expect(api.saveGame).not.toHaveBeenCalled();
    finishStatus([{ ...game, play_status: 'COMPLETED' }]);
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({ display_title: '待保存名称', play_status: 'COMPLETED' }),
      ),
    );
    expect(within(detail).getByText('正在保存游戏资料…')).toBeTruthy();
    expect(within(detail).queryByText('游玩状态已自动保存。')).toBeNull();
    finishSave();
    await within(detail).findByText('游戏资料已保存。');
    expect(
      (within(detail).getByRole('radio', { name: '已通关' }) as HTMLInputElement).checked,
    ).toBe(true);
  });
  it.each(['启动', '编辑存档'] as const)(
    'waits for the pending status write before %s without disabling unrelated controls',
    async (name) => {
      let finishStatus!: (games: Game[]) => void;
      vi.mocked(api.setPlayStatuses).mockImplementation(
        () =>
          new Promise((resolve) => {
            finishStatus = resolve;
          }),
      );
      vi.mocked(api.play).mockResolvedValue({ ...game, play_status: 'COMPLETED' });
      const detail = await openDetail();
      fireEvent.click(within(detail).getByRole('radio', { name: '已通关' }));
      await within(detail).findByText('正在保存游玩状态…');
      const action = within(detail).getByRole('button', { name });
      expect((action as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(action);
      expect(api.play).not.toHaveBeenCalled();
      expect(api.listEditableSaves).not.toHaveBeenCalled();
      finishStatus([{ ...game, play_status: 'COMPLETED' }]);
      if (name === '启动') await waitFor(() => expect(api.play).toHaveBeenCalledOnce());
      else await waitFor(() => expect(api.listEditableSaves).toHaveBeenCalledWith(game.id));
      expect(api.saveGame).not.toHaveBeenCalled();
    },
  );
  it.each(['status', 'manual'] as const)(
    'shows only results for fast %s saves, keeps repeated success stable and cancels late progress on failure',
    async (mode) => {
      vi.mocked(api.setPlayStatuses).mockImplementation(async (_, status) => [
        { ...game, play_status: status },
      ]);
      vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...game, ...edit }));
      const detail = await openDetail();
      const feedback = detail.querySelector('.detail-feedback') as HTMLElement;
      let attempt = 0;
      const save = () => {
        if (mode === 'status')
          fireEvent.click(
            within(detail).getByRole('radio', { name: ['已通关', '正在玩', '未启动'][attempt++] }),
          );
        else {
          fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
            target: { value: `快速保存${++attempt}` },
          });
          fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
        }
      };
      vi.useFakeTimers();
      try {
        save();
        expect(feedback.textContent).not.toContain('正在保存');
        await act(async () => {});
        const success = mode === 'status' ? '游玩状态已自动保存。' : '游戏资料已保存。';
        expect(feedback.textContent).toBe(success);
        const firstMark = feedback.querySelector('.save-success-mark');
        expect(firstMark).toBeTruthy();
        save();
        expect(feedback.textContent).toBe(success);
        await act(async () => {});
        const secondMark = feedback.querySelector('.save-success-mark');
        expect(secondMark).toBeTruthy();
        expect(secondMark).not.toBe(firstMark);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        expect(feedback.textContent).toBe(success);
        if (mode === 'status')
          vi.mocked(api.setPlayStatuses).mockRejectedValueOnce(new Error('fast save failure'));
        else vi.mocked(api.saveGame).mockRejectedValueOnce(new Error('fast save failure'));
        save();
        expect(feedback.textContent).toBe(success);
        await act(async () => {});
        expect(feedback.textContent).toContain('fast save failure');
        expect(feedback.querySelector('.save-success-mark')).toBeNull();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        expect(feedback.textContent).toContain('fast save failure');
        expect(feedback.textContent).not.toContain('正在保存');
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([
    ['status', 'success'],
    ['status', 'error'],
    ['manual', 'success'],
    ['manual', 'error'],
  ] as const)(
    'delays slow %s save feedback until 300ms and replaces it immediately with %s',
    async (mode, outcome) => {
      let complete!: () => void;
      let fail!: (error: Error) => void;
      vi.mocked(api.setPlayStatuses).mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            complete = () => resolve([{ ...game, play_status: 'COMPLETED' }]);
            fail = reject;
          }),
      );
      vi.mocked(api.saveGame).mockImplementation(
        (edit) =>
          new Promise((resolve, reject) => {
            complete = () => resolve({ ...game, ...edit });
            fail = reject;
          }),
      );
      const detail = await openDetail();
      const feedback = detail.querySelector('.detail-feedback') as HTMLElement;
      vi.useFakeTimers();
      try {
        if (mode === 'status')
          fireEvent.click(within(detail).getByRole('radio', { name: '已通关' }));
        else {
          fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
            target: { value: '慢速保存' },
          });
          fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
          await act(async () => {});
        }
        await act(async () => {
          await vi.advanceTimersByTimeAsync(299);
        });
        expect(feedback.textContent).not.toContain('正在保存');
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(feedback.textContent).toBe(
          mode === 'status' ? '正在保存游玩状态…' : '正在保存游戏资料…',
        );
        await act(async () => {
          if (outcome === 'success') complete();
          else fail(new Error('slow save failure'));
        });
        if (outcome === 'success')
          expect(feedback.textContent).toBe(
            mode === 'status' ? '游玩状态已自动保存。' : '游戏资料已保存。',
          );
        else expect(feedback.textContent).toContain('slow save failure');
        expect(feedback.textContent).not.toContain('正在保存');
        const result = feedback.textContent;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000);
        });
        expect(feedback.textContent).toBe(result);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('applies Other and engine capsules with existing search and status filters', async () => {
    const games = ['Unity', 'Unity', "Ren'Py", 'HTML', 'Godot', 'QSP', 'KiriKiri', 'Unknown'].map(
      (engine, index) => ({ ...game, id: String(index), display_title: `Title ${index}`, engine }),
    );
    vi.mocked(api.games).mockResolvedValue(games);
    render(<App />);
    await screen.findByRole('button', { name: 'Title 0' });
    const quick = within(screen.getByRole('group', { name: '引擎快捷筛选' }));
    const popular = engineQuickGroups(games).popular.map((group) => group.engine);
    fireEvent.click(quick.getByRole('button', { name: '其他' }));
    for (const entry of games)
      expect(!!screen.queryByRole('button', { name: entry.display_title })).toBe(
        !popular.includes(entry.engine),
      );
    expect(screen.getByRole('button', { name: '筛选 (2)' })).toBeTruthy();
    expect(screen.getByText('找到 2 / 8 个游戏')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索游戏或别名' }), {
      target: { value: 'Title 7' },
    });
    expect(screen.getByText('找到 1 / 8 个游戏')).toBeTruthy();
    expect(quick.getByRole('button', { name: 'Unity' })).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索游戏或别名' }), {
      target: { value: '' },
    });
    const all = within(screen.getByRole('group', { name: '快捷筛选' })).getByRole('button', {
      name: '全部',
    });
    expect(all.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(all);
    expect(quick.getByRole('button', { name: '其他' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Title 7' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Title 0' })).toBeTruthy();
    fireEvent.click(quick.getByRole('button', { name: 'Unity' }));
    expect(screen.getByRole('button', { name: 'Title 0' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Title 7' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '筛选 (1)' }));
    const filters = within(screen.getByRole('dialog', { name: '筛选游戏' }));
    fireEvent.click(filters.getByRole('checkbox', { name: '正在玩' }));
    fireEvent.click(filters.getByRole('button', { name: '完成' }));
    fireEvent.click(quick.getByRole('button', { name: 'Unity' }));
    expect(screen.queryByRole('button', { name: 'Title 0' })).toBeNull();
    expect(screen.getByRole('button', { name: '筛选 (1)' })).toBeTruthy();
  });
  it('combines play status shortcuts with engines and keeps the filter dialog in sync', async () => {
    vi.mocked(api.games).mockResolvedValue([
      {
        ...game,
        id: 'unplayed',
        display_title: 'Unplayed Unity',
        engine: 'Unity',
        play_status: 'UNPLAYED',
      },
      {
        ...game,
        id: 'playing',
        display_title: 'Playing Unity',
        engine: 'Unity',
        play_status: 'PLAYING',
      },
      {
        ...game,
        id: 'done',
        display_title: 'Completed Godot',
        engine: 'Godot',
        play_status: 'COMPLETED',
      },
    ]);
    render(<App />);
    await screen.findByRole('button', { name: 'Unplayed Unity' });
    const statuses = within(screen.getByRole('group', { name: '游玩状态快捷筛选' }));
    const engines = within(screen.getByRole('group', { name: '引擎快捷筛选' }));
    const all = within(screen.getByRole('group', { name: '快捷筛选' })).getByRole('button', {
      name: '全部',
    });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(statuses.getByRole('button', { name: '正在玩' }));
    expect(all.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Playing Unity' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Unplayed Unity' })).toBeNull();
    fireEvent.click(engines.getByRole('button', { name: 'Godot' }));
    expect(screen.queryByRole('button', { name: 'Playing Unity' })).toBeNull();
    fireEvent.click(statuses.getByRole('button', { name: '已通关' }));
    expect(screen.getByRole('button', { name: 'Completed Godot' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '筛选 (2)' }));
    const dialog = within(screen.getByRole('dialog', { name: '筛选游戏' }));
    expect((dialog.getByRole('checkbox', { name: '已通关' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect((dialog.getByRole('checkbox', { name: 'Godot' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.queryByRole('button', { name: 'Playing Unity' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Unplayed Unity' })).toBeNull();
    expect(screen.getByText('找到 1 / 3 个游戏')).toBeTruthy();
    fireEvent.click(dialog.getByRole('checkbox', { name: '已通关' }));
    fireEvent.click(dialog.getByRole('checkbox', { name: '未启动' }));
    fireEvent.click(dialog.getByRole('button', { name: '完成' }));
    expect(statuses.getByRole('button', { name: '未启动' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.click(all);
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(engines.getByRole('button', { name: 'Godot' }).getAttribute('aria-pressed')).toBe(
      'false',
    );
    expect(screen.getByRole('button', { name: 'Completed Godot' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Playing Unity' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unplayed Unity' })).toBeTruthy();
    fireEvent.click(engines.getByRole('button', { name: 'Godot' }));
    expect(all.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(all);
    expect(screen.getByRole('button', { name: 'Playing Unity' })).toBeTruthy();
    expect(all.getAttribute('aria-pressed')).toBe('true');
  });
  it('returns to a hidden invalid field without discarding edits in another tab', async () => {
    const detail = await openDetail();
    const title = within(detail).getByRole('textbox', { name: '显示名称' });
    fireEvent.change(title, { target: { value: '' } });
    showDetailTab('别名管理');
    fireEvent.change(within(detail).getByRole('textbox', { name: /别名（/ }), {
      target: { value: '保留的别名' },
    });
    fireEvent.invalid(title);
    expect(
      within(detail).getByRole('tab', { name: '基础信息' }).getAttribute('aria-selected'),
    ).toBe('true');
    await waitFor(() => expect(document.activeElement).toBe(title));
    showDetailTab('别名管理');
    expect(
      (within(detail).getByRole('textbox', { name: /别名（/ }) as HTMLTextAreaElement).value,
    ).toBe('保留的别名');
    fireEvent.click(within(detail).getByRole('button', { name: '关闭弹窗' }));
    expect(screen.getByRole('dialog', { name: '放弃未保存修改？' })).toBeTruthy();
    expect(api.saveGame).not.toHaveBeenCalled();
  });
  it.each([true, false])(
    'allows incomplete scan registration only with an available launch file: %s',
    async (hasFile) => {
      vi.mocked(api.job).mockResolvedValue({
        ...job,
        changes: [
          { ...candidate, status: 'incomplete', executables: hasFile ? candidate.executables : [] },
        ],
      });
      render(<App />);
      await waitForEnabledButton('扫描目录');
      fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
      openScan();
      await screen.findByText('扫描未完整完成');
      const row = screen.getByText(candidate.suggested_title).closest('.scan-item') as HTMLElement;
      const checkbox = within(row).getByRole('checkbox') as HTMLInputElement;
      expect(checkbox.disabled).toBe(!hasFile);
      expect(checkbox.checked).toBe(false);
      if (hasFile) {
        fireEvent.click(checkbox);
        fireEvent.click(screen.getByRole('button', { name: '加入游戏库' }));
        await waitFor(() =>
          expect(api.register).toHaveBeenCalledWith('scan', [
            expect.objectContaining({ executable: 'main-v1.2.exe', exe_override: false }),
          ]),
        );
      } else {
        expect(
          (screen.getByRole('button', { name: '加入游戏库' }) as HTMLButtonElement).disabled,
        ).toBe(true);
        expect(api.register).not.toHaveBeenCalled();
      }
    },
  );
  it.each(['abc1234', 'abc1234（本地修改）', undefined])(
    'shows the embedded build commit %s in About',
    async (commit) => {
      vi.stubGlobal('__BUILD_COMMIT__', commit);
      render(<App />);
      await screen.findByRole('button', { name: '扫描目录' });
      openConfig('设置');
      const about = within(screen.getByRole('region', { name: '关于应用' }));
      expect(about.getByText(`v${appVersion}`)).toBeTruthy();
      expect(about.getByText(`构建 ${commit ?? '未知'}`)).toBeTruthy();
    },
  );
  it('opens the active data directory from About and reports errors without leaving Settings', async () => {
    render(<App />);
    await screen.findByRole('button', { name: '扫描目录' });
    openConfig('设置');
    const about = screen.getByRole('region', { name: '关于应用' });
    const button = within(about).getByRole('button', { name: '打开数据目录' });
    fireEvent.click(button);
    await waitFor(() => expect(api.openDataDirectory).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    vi.mocked(api.openDataDirectory).mockRejectedValueOnce(new Error('无法打开数据目录'));
    fireEvent.click(button);
    await screen.findByText('Error: 无法打开数据目录');
    expect(screen.getByRole('region', { name: '设置页面' })).toBeTruthy();
  });

  it('refreshes automatically detected saves in an untouched open detail without creating unsaved edits', async () => {
    let scanPage: JobPage = {
      ...job,
      status: 'running',
      changes: [],
      next_cursor: 0,
      change_count: 0,
    };
    vi.mocked(api.job).mockImplementation(async () => scanPage);
    vi.mocked(api.syncScanMetadata).mockResolvedValue([{ ...game, save_paths: ['<GAME>/save'] }]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '扫描目录' }));
    await screen.findByRole('status', { name: '扫描目录进度' });
    fireEvent.click(screen.getByRole('button', { name: game.display_title }));
    const detail = screen.getByRole('dialog');
    scanPage = { ...job, changes: [{ ...candidate, registered_id: game.id }] };
    showDetailTab('存档位置');
    await waitFor(() =>
      expect(
        (within(detail).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement).value,
      ).toBe('<GAME>/save'),
    );
    fireEvent.click(within(detail).getByRole('button', { name: '关闭弹窗' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.saveGame).not.toHaveBeenCalled();
  });
  it('scans in place and exposes results through the bottom banner without pushing the page header', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '扫描目录' }));
    const banner = await screen.findByRole('status', { name: '扫描目录进度' });
    expect(banner.closest('.task-banner-rail')).toBeTruthy();
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '扫描游戏列表' })).toBeNull();
    fireEvent.click(within(banner).getByRole('button', { name: '查看扫描结果' }));
    await screen.findByRole('region', { name: '扫描游戏列表' });
    expect(screen.getByText('启动文件：main-v1.2.exe')).toBeTruthy();
  });
  it('keeps the library usable and marks the import recovery entry when a journal is damaged', async () => {
    vi.mocked(api.importRecoveryIssues).mockResolvedValue([
      { record: 'bad.json', message: '记录损坏' },
    ]);
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    const entry = await screen.findByRole('button', { name: /^导入\s*需处理$/ });
    fireEvent.click(entry);
    expect(await screen.findByRole('alert', { name: '导入记录恢复提示' })).toBeTruthy();
    expect(api.games).toHaveBeenCalled();
    expect(api.clearLibrary).not.toHaveBeenCalled();
  });
  it('keeps the hovered game highlighted after closing detail until another row is hovered', async () => {
    const otherGame = { ...game, id: 'other', display_title: '另一款游戏' };
    vi.mocked(api.games).mockResolvedValue([game, otherGame]);
    render(<App />);
    const first = await screen.findByRole('button', { name: game.display_title });
    const second = screen.getByRole('button', { name: otherGame.display_title });
    const firstRow = first.closest('tr')!;
    const secondRow = second.closest('tr')!;

    fireEvent.mouseEnter(firstRow);
    expect(firstRow.classList.contains('selected')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(first);
    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(firstRow.classList.contains('selected')).toBe(true);
    fireEvent.mouseLeave(firstRow);
    expect(firstRow.classList.contains('selected')).toBe(true);

    fireEvent.mouseEnter(secondRow);
    expect(firstRow.classList.contains('selected')).toBe(false);
    expect(secondRow.classList.contains('selected')).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.focus(first);
    expect(firstRow.classList.contains('selected')).toBe(true);
    expect(secondRow.classList.contains('selected')).toBe(false);
  });

  it('edits local QSP configuration in the existing detail and guards unsaved changes', async () => {
    const qsp: Game = {
      ...game,
      engine: 'QSP',
      launch_type: 'EXTERNAL_PLAYER',
      main_executable: 'qspgui.exe',
      external_player: { player_type: 'QSP', scope: 'GAME_LOCAL', game_file: 'game.qsp' },
    };
    vi.mocked(api.games).mockResolvedValue([qsp]);
    vi.mocked(api.choosePlayerFile).mockResolvedValue('彼女の冒険.qsp');
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...qsp, ...edit }));
    await openDetail();
    showDetailTab('启动配置');
    expect((screen.getByRole('combobox', { name: 'QSP 播放器' }) as HTMLInputElement).value).toBe(
      'qspgui.exe',
    );
    fireEvent.click(screen.getByRole('button', { name: '更改 QSP 文件…' }));
    await waitFor(() =>
      expect(
        (screen.getByRole('combobox', { name: 'QSP 主游戏文件' }) as HTMLInputElement).value,
      ).toBe('彼女の冒険.qsp'),
    );
    expect(api.choosePlayerFile).toHaveBeenCalledWith(game.install_path, 'qsp');
    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(screen.getByRole('dialog', { name: '放弃未保存修改？' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({
          launch_type: 'EXTERNAL_PLAYER',
          main_executable: 'qspgui.exe',
          working_directory: '.',
          external_player: { player_type: 'QSP', scope: 'GAME_LOCAL', game_file: '彼女の冒険.qsp' },
        }),
      ),
    );
  });
  it.each(['DIRECT', 'MTOOL'] as const)(
    'does not claim QSP files were detected after an unsaved QSP choice followed by %s',
    async (mode) => {
      vi.mocked(api.games).mockResolvedValue([
        {
          ...game,
          engine: 'Unity',
          launch_type: mode,
          working_directory: 'custom',
          mtool_target_exe: mode === 'MTOOL' ? 'Other.exe' : null,
          mtool_loader: 'loaders/custom.dll',
        },
      ]);
      const detail = await openDetail();
      showDetailTab('启动配置');
      const launchMode = within(detail).getByRole('combobox', { name: '启动方式' });
      expect(within(detail).queryByText(/目录中发现 .qsp 文件/)).toBeNull();
      fireEvent.change(launchMode, { target: { value: 'EXTERNAL_PLAYER' } });
      expect(within(detail).getByRole('combobox', { name: 'QSP 主游戏文件' })).toBeTruthy();
      fireEvent.change(launchMode, { target: { value: mode } });
      expect(within(detail).queryByText(/目录中发现 .qsp 文件/)).toBeNull();
      expect(within(detail).queryByRole('button', { name: '使用 QSP 启动' })).toBeNull();
      expect(within(detail).getByRole('button', { name: '保存资料' })).toHaveProperty(
        'disabled',
        true,
      );
      expect(api.startGameAnalysis).not.toHaveBeenCalled();
      expect(api.choosePlayerFile).not.toHaveBeenCalled();
      expect(api.saveGame).not.toHaveBeenCalled();
      expect(api.play).not.toHaveBeenCalled();
    },
  );
  it('offers an explicit QSP setup after analyzing an existing direct-launch game', async () => {
    vi.mocked(api.startGameAnalysis).mockResolvedValue('qsp-analysis');
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      id: 'qsp-analysis',
      kind: 'analysis',
      status: 'completed',
      changes: [
        {
          ...candidate,
          registered_id: game.id,
          engine: 'QSP',
          qsp: {
            game_files: ['Girls Life 0.9.5.qsp', 'mod/addedflavour.qsp'],
            players: ['Qqsp-1.9.0-win64/Qqsp.exe'],
            recommended_player: 'Qqsp-1.9.0-win64/Qqsp.exe',
          },
        },
      ],
      next_cursor: 1,
      change_count: 1,
    });
    await openDetail();
    expect(screen.queryByRole('combobox', { name: 'QSP 播放器' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'QSP 主游戏文件' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '分析游戏配置' }));
    showDetailTab('启动配置');
    fireEvent.click(await screen.findByRole('button', { name: '使用 QSP 启动' }));
    expect((screen.getByRole('combobox', { name: 'QSP 播放器' }) as HTMLInputElement).value).toBe(
      'Qqsp-1.9.0-win64/Qqsp.exe',
    );
    expect(
      (screen.getByRole('combobox', { name: 'QSP 主游戏文件' }) as HTMLInputElement).value,
    ).toBe('');
    showDetailTab('基础信息');
    expect((screen.getByRole('combobox', { name: /游戏引擎/ }) as HTMLSelectElement).value).toBe(
      'QSP',
    );
    showDetailTab('启动配置');
    fireEvent.change(screen.getByRole('combobox', { name: '启动方式' }), {
      target: { value: 'DIRECT' },
    });
    expect(screen.getByRole('button', { name: '使用 QSP 启动' })).toBeTruthy();
    expect(api.saveGame).not.toHaveBeenCalled();
    expect(api.play).not.toHaveBeenCalled();
  });
  it('scan registration passes the local QSP config and does not suggest association launch', async () => {
    const qsp = {
      ...candidate,
      engine: 'QSP',
      executables: [],
      qsp: { game_files: ['游戏.qsp'], players: [], recommended_player: null },
    };
    vi.mocked(api.job).mockResolvedValue({ ...job, changes: [qsp] });
    render(<App />);
    await waitForEnabledButton('扫描目录');
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    openScan();
    await screen.findByRole('combobox', { name: 'QSP 主游戏文件' });
    expect(
      (screen.getByRole('combobox', { name: 'QSP 主游戏文件' }) as HTMLInputElement).value,
    ).toBe('游戏.qsp');
    fireEvent.click(screen.getByRole('button', { name: '加入游戏库' }));
    await waitFor(() =>
      expect(api.register).toHaveBeenCalledWith('scan', [
        expect.objectContaining({
          executable: null,
          external_player: { player_type: 'QSP', scope: 'GAME_LOCAL', game_file: '游戏.qsp' },
        }),
      ]),
    );
  });
  it('uses only sidebar page navigation and opens scan results without starting a scan', async () => {
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    openScan();
    expect(screen.getByRole('region', { name: '扫描结果页面' })).toBeTruthy();
    expect(screen.getByText('扫描本地游戏目录')).toBeTruthy();
    expect(api.startScan).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: '加入游戏库' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByRole('button', { name: '返回游戏库' })).toBeNull();
    openConfig('MTool');
    expect(screen.getByRole('region', { name: 'MTool页面' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: '设置分类' })).toBeNull();
    openConfig('设置');
    const settingsPage = screen.getByRole('region', { name: '设置页面' });
    expect(within(settingsPage).getByRole('region', { name: '关于应用' })).toBeTruthy();
    expect(within(settingsPage).getByText('开源图标：Lucide · 许可说明')).toBeTruthy();
    expect(
      within(settingsPage).getByText('依赖组件：TanStack Virtual / 存档编解码 · 许可说明'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: '设置' }).closest('.sidebar-bottom')).toBeTruthy();
    expect(
      within(screen.getByRole('navigation', { name: '主导航' })).queryByRole('button', {
        name: '设置',
      }),
    ).toBeNull();
    const sidebar = screen.getByRole('complementary');
    expect(within(settingsPage).queryByRole('region', { name: '外观设置' })).toBeNull();
    expect(sidebar.querySelector('.brand img')?.getAttribute('src')).toContain('app-icon-new');
    expect(sidebar.querySelector('.sidebar-art img')?.getAttribute('src')).toContain(
      'character-new',
    );
    expect(within(sidebar).getByText('by Zhehao-w')).toBeTruthy();
    expect(within(sidebar).getByText(`v${appVersion}`).className).toBe('sidebar-version');
    expect(sidebar.querySelectorAll('img')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: '关于' })).toBeNull();
    expect(screen.queryByRole('region', { name: '关于页面' })).toBeNull();
    expect(screen.getByRole('button', { name: '保存设置' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '返回游戏库' })).toBeNull();
    goLibrary();
    expect(screen.getByRole('button', { name: game.display_title })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '补充引擎/版本' })).toBeNull();
  });

  it('searches and sorts scans while retaining hidden selections and manual edits', async () => {
    const newGame = {
      ...candidate,
      install_path: 'E:/Butter/new',
      suggested_title: '新游戏 [无码]',
      folder_tags: { title: '新游戏', tags: ['无码'] },
      directory_modified_ms: 100,
    };
    const oldGame = {
      ...candidate,
      install_path: 'E:/Butter/old',
      suggested_title: '已入库游戏',
      directory_modified_ms: 200,
      registered_id: game.id,
      suggested_version: 'v9.9',
    };
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      changes: [oldGame, newGame],
      next_cursor: 2,
      change_count: 2,
      total: 2,
      processed: 2,
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '扫描目录' }));
    openScan();
    await screen.findByText('新游戏');
    const rows = () =>
      Array.from(
        screen.getByRole('region', { name: '扫描游戏列表' }).querySelectorAll('.scan-item'),
      );
    expect(rows()[0].textContent).toContain('新游戏');
    expect(within(rows()[0] as HTMLElement).getByText('无码')).toBeTruthy();
    expect(rows()[1].textContent).toContain('入库版本：Final');
    expect(
      within(rows()[1] as HTMLElement).queryByRole('button', { name: '更改启动文件' }),
    ).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: '新游戏版本' }), {
      target: { value: 'Manual' },
    });
    fireEvent.click(screen.getByRole('button', { name: '未入库' }));
    expect(screen.getByRole('button', { name: '未入库' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(rows().length).toBe(1);
    expect(rows()[0].textContent).toContain('新游戏');
    fireEvent.click(screen.getByRole('button', { name: '全不选' }));
    expect(screen.getByText('已选 0 项')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 1 项')).toBeTruthy();
    goLibrary();
    openScan();
    expect(screen.getByRole('button', { name: '未入库' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: 'old' },
    });
    expect(screen.getByText('没有匹配的扫描结果')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '未入库' }));
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: '' },
    });
    expect(rows().length).toBe(2);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: 'old' },
    });
    expect(rows().length).toBe(1);
    expect(screen.getByText('已选 1 项（当前显示 0 项）')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: '' },
    });
    expect((screen.getByRole('textbox', { name: '新游戏版本' }) as HTMLInputElement).value).toBe(
      'Manual',
    );
    fireEvent.change(screen.getByRole('combobox', { name: '扫描结果排序' }), {
      target: { value: 'modified-desc' },
    });
    expect(rows()[0].textContent).toContain('已入库游戏');
    fireEvent.change(screen.getByRole('combobox', { name: '扫描结果排序' }), {
      target: { value: 'unregistered-first' },
    });
    expect(rows()[0].textContent).toContain('新游戏');
    expect(
      (within(rows()[0] as HTMLElement).getByRole('checkbox') as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: '无匹配' },
    });
    expect(screen.getByText('没有匹配的扫描结果')).toBeTruthy();
    goLibrary();
    openScan();
    expect((screen.getByRole('textbox', { name: '搜索扫描结果' }) as HTMLInputElement).value).toBe(
      '无匹配',
    );
  });
  it('colors games by engine and saves a manually chosen engine with a picked save folder', async () => {
    vi.mocked(api.games).mockResolvedValue([
      game,
      { ...game, id: 'second', display_title: '另一个游戏', engine: 'Unknown' },
      { ...game, id: 'unity', display_title: 'Unity游戏', engine: 'Unity' },
    ]);
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...game, ...edit }));
    vi.mocked(api.chooseSaveDirectory).mockResolvedValue('D:/Saves/游戏');
    render(<App />);
    const first = await screen.findByRole('button', { name: game.display_title });
    const firstIcon = first.closest('tr')!.querySelector('.game-mark')!;
    const secondIcon = screen
      .getByRole('button', { name: '另一个游戏' })
      .closest('tr')!
      .querySelector('.game-mark')!;
    expect(firstIcon.className).toBe(secondIcon.className);
    expect(firstIcon.classList.contains('tone-unknown')).toBe(true);
    expect(
      screen
        .getByRole('button', { name: 'Unity游戏' })
        .closest('tr')!
        .querySelector('.game-mark')!
        .classList.contains('tone-unity'),
    ).toBe(true);
    fireEvent.click(first);
    const detail = screen.getByRole('dialog');
    const body = within(detail).getByRole('region', { name: '游戏详情内容' });
    expect(body.contains(within(detail).getByRole('button', { name: '关闭弹窗' }))).toBe(false);
    fireEvent.change(within(detail).getByRole('combobox', { name: /游戏引擎/ }), {
      target: { value: 'QSP' },
    });
    expect(detail.querySelector('.engine-badge')!.classList.contains('tone-qsp')).toBe(true);
    showDetailTab('存档位置');
    fireEvent.click(within(detail).getByRole('button', { name: '添加存档目录…' }));
    await waitFor(() =>
      expect(
        (within(detail).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement).value,
      ).toBe('D:/Saves/游戏'),
    );
    fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({ engine: 'QSP', save_paths: ['D:/Saves/游戏'] }),
      ),
    );
    await screen.findByText('游戏资料已保存。');
    fireEvent.click(within(detail).getByRole('button', { name: '关闭弹窗' }));
    expect(
      screen
        .getByRole('button', { name: game.display_title })
        .closest('tr')!
        .querySelector('.game-mark')!
        .classList.contains('tone-qsp'),
    ).toBe(true);
  });

  it('retains typed save locations when folder browsing is cancelled, repeated or fails', async () => {
    const detail = await openDetail();
    showDetailTab('存档位置');
    const paths = within(detail).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement;
    const browse = within(detail).getByRole('button', { name: '添加存档目录…' });
    fireEvent.change(paths, { target: { value: '<GAME>/save\nD:/Save' } });
    vi.mocked(api.chooseSaveDirectory).mockResolvedValueOnce(null);
    fireEvent.click(browse);
    await waitFor(() => expect((browse as HTMLButtonElement).disabled).toBe(false));
    expect(paths.value).toBe('<GAME>/save\nD:/Save');
    vi.mocked(api.chooseSaveDirectory).mockResolvedValueOnce('D:/Save');
    fireEvent.click(browse);
    await waitFor(() => expect((browse as HTMLButtonElement).disabled).toBe(false));
    expect(paths.value).toBe('<GAME>/save\nD:/Save');
    vi.mocked(api.chooseSaveDirectory).mockRejectedValueOnce('无法选择目录');
    fireEvent.click(browse);
    await within(detail).findByText('无法选择目录');
    expect(paths.value).toBe('<GAME>/save\nD:/Save');
    expect(api.saveGame).not.toHaveBeenCalled();
  });
  it('opens the selected configured save without changing or saving the configuration', async () => {
    const detail = await openDetail();
    showDetailTab('存档位置');
    const paths = within(detail).getByRole('textbox', { name: /存档位置/ });
    const open = within(detail).getByRole('button', { name: '打开存档位置' });
    expect((open as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(paths, { target: { value: '<GAME>/www/save\n%APPDATA%/RenPy/彼女' } });
    fireEvent.click(open);
    await waitFor(() =>
      expect(api.openSaveFolder).toHaveBeenCalledWith(game.id, '<GAME>/www/save'),
    );
    fireEvent.change(within(detail).getByRole('combobox', { name: '打开的存档位置' }), {
      target: { value: '%APPDATA%/RenPy/彼女' },
    });
    fireEvent.click(open);
    await waitFor(() =>
      expect(api.openSaveFolder).toHaveBeenCalledWith(game.id, '%APPDATA%/RenPy/彼女'),
    );
    expect(api.chooseSaveDirectory).not.toHaveBeenCalled();
    expect(api.saveGame).not.toHaveBeenCalled();
    expect((paths as HTMLTextAreaElement).value).toBe('<GAME>/www/save\n%APPDATA%/RenPy/彼女');
  });
  it('integrates bulk path relocation using the library returned by the commit', async () => {
    const migrated = { ...game, install_path: 'D:/Games/已登记游戏' };
    const savedSettings = { ...config, game_root: 'D:/Games' };
    vi.mocked(api.chooseDirectory).mockResolvedValue('D:/Games');
    vi.mocked(api.previewLibraryRelocation).mockResolvedValue({
      token: 'bulk-token',
      old_root: config.game_root,
      new_root: 'D:/Games',
      items: [
        {
          id: game.id,
          title: game.display_title,
          old_path: game.install_path,
          new_path: migrated.install_path,
          reason: null,
        },
      ],
      mtool: {
        old_path: '',
        new_path: null,
        state: 'unchanged',
        reason: '公共 MTool 未配置，设置保持原样',
      },
    });
    vi.mocked(api.applyLibraryRelocation).mockResolvedValue({
      migrated: 1,
      skipped: 0,
      mtool_migrated: false,
      settings: savedSettings,
      games: [migrated],
    });
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    openConfig('设置');
    const page = screen.getByRole('region', { name: '设置页面' });
    const advanced = page.querySelector('.settings-maintenance') as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    fireEvent.click(advanced.querySelector('summary')!);
    const editor = within(page).getByRole('region', { name: '批量迁移游戏库路径' });
    expect(
      (within(editor).getByRole('textbox', { name: '旧游戏库根目录' }) as HTMLInputElement).value,
    ).toBe(config.game_root);
    fireEvent.click(within(editor).getByRole('button', { name: '选择新根目录…' }));
    await waitForEnabledButton('预览迁移', within(editor));
    fireEvent.click(within(editor).getByRole('button', { name: '预览迁移' }));
    fireEvent.click(await within(editor).findByRole('button', { name: '确认迁移' }));
    const modal = screen.getByRole('dialog', { name: '确认迁移游戏库路径？' });
    fireEvent.click(within(modal).getByRole('button', { name: '确认迁移' }));
    await waitFor(() =>
      expect(
        (within(page).getByRole('textbox', { name: /Game Root/ }) as HTMLInputElement).value,
      ).toBe('D:/Games'),
    );
    await waitForEnabledButton('选择新根目录…', within(editor));
    goLibrary();
    const search = screen.getByRole('textbox', { name: '搜索游戏或别名' });
    fireEvent.change(search, { target: { value: migrated.install_path } });
    expect(screen.getByRole('button', { name: game.display_title })).toBeTruthy();
    expect(api.games).toHaveBeenCalledTimes(1);
    expect(api.startLibraryCheck).toHaveBeenCalled();
    expect(api.startScan).not.toHaveBeenCalled();
    expect(api.register).not.toHaveBeenCalled();
  });
  it('omits AppData cleanup for other engines', async () => {
    const detail = await openDetail();
    showDetailTab('存档位置');
    expect(within(detail).queryByRole('button', { name: '清理 AppData 存档' })).toBeNull();
    expect(api.previewRenpyAppdata).not.toHaveBeenCalled();
  });
  it('disables RenPy AppData cleanup when static detection finds no valid directory', async () => {
    vi.mocked(api.games).mockResolvedValue([{ ...game, engine: "Ren'Py" }]);
    const detail = await openDetail();
    showDetailTab('存档位置');
    await within(detail).findByTitle('对应 AppData 存档目录不存在');
    expect(within(detail).queryByText('对应 AppData 存档目录不存在')).toBeNull();
    expect(
      (within(detail).getByRole('button', { name: '清理 AppData 存档' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(api.recycleRenpyAppdata).not.toHaveBeenCalled();
  });
  it.each(['success', 'failure'] as const)(
    'cleans only the confirmed AppData directory: %s',
    async (outcome) => {
      vi.mocked(api.games).mockResolvedValue([{ ...game, engine: "Ren'Py" }]);
      vi.mocked(api.previewRenpyAppdata).mockResolvedValue({
        token: 'appdata-token',
        path: 'C:/Fixture/RenPy/彼女-1234',
        reason: null,
      });
      const detail = await openDetail();
      showDetailTab('存档位置');
      const paths = within(detail).getByRole('textbox', {
        name: /存档位置/,
      }) as HTMLTextAreaElement;
      fireEvent.change(paths, {
        target: { value: '<GAME>/game/saves\n%APPDATA%/RenPy/彼女-1234' },
      });
      await waitForEnabledButton('清理 AppData 存档', within(detail));
      const open = within(detail).getByRole('button', { name: '清理 AppData 存档' });
      const saveActions = open.closest('.save-location-actions');
      expect(saveActions).not.toBeNull();
      expect(
        within(saveActions as HTMLElement).getByRole('button', { name: '编辑存档' }),
      ).toBeTruthy();
      if (outcome === 'success') {
        fireEvent.click(open);
        const cancelDialog = await screen.findByRole('dialog', { name: '清理 AppData 存档？' });
        expect(within(cancelDialog).getByText('C:/Fixture/RenPy/彼女-1234')).toBeTruthy();
        expect(within(cancelDialog).getByText('游戏目录中的存档不受影响。')).toBeTruthy();
        fireEvent.click(within(cancelDialog).getByRole('button', { name: '取消' }));
        expect(api.recycleRenpyAppdata).not.toHaveBeenCalled();
        await waitForEnabledButton('清理 AppData 存档', within(detail));
      }
      fireEvent.click(open);
      const confirm = await screen.findByRole('dialog', { name: '清理 AppData 存档？' });
      if (outcome === 'success') {
        vi.mocked(api.recycleRenpyAppdata).mockResolvedValueOnce(undefined);
        vi.mocked(api.previewRenpyAppdata).mockResolvedValueOnce({
          token: null,
          path: null,
          reason: '对应 AppData 存档目录不存在',
        });
      } else {
        vi.mocked(api.recycleRenpyAppdata).mockRejectedValueOnce('回收失败：目录被占用');
      }
      fireEvent.click(within(confirm).getByRole('button', { name: '移入回收站' }));
      await waitFor(() =>
        expect(api.recycleRenpyAppdata).toHaveBeenCalledExactlyOnceWith(game.id, 'appdata-token'),
      );
      if (outcome === 'success') {
        await within(detail).findByText('AppData 存档已移入回收站。');
        await waitFor(() => expect((open as HTMLButtonElement).disabled).toBe(true));
      } else {
        await within(detail).findByRole('alert');
        expect(within(detail).getByText('回收失败：目录被占用')).toBeTruthy();
        expect(within(detail).queryByText('AppData 存档已移入回收站。')).toBeNull();
        await waitForEnabledButton('清理 AppData 存档', within(detail));
      }
      expect(paths.value).toBe('<GAME>/game/saves\n%APPDATA%/RenPy/彼女-1234');
      expect(api.saveGame).not.toHaveBeenCalled();
      expect(api.deleteFiles).not.toHaveBeenCalled();
    },
  );
  it('switches library layouts without losing a path search and opens the selected card', async () => {
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    const search = screen.getByRole('textbox', { name: '搜索游戏或别名' });
    fireEvent.change(search, { target: { value: game.install_path } });
    expect(search.getAttribute('autocomplete')).toBe('off');
    fireEvent.scroll(screen.getByLabelText('游戏列表'), { target: { scrollTop: 420 } });
    fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
    expect(screen.getByLabelText('游戏列表').scrollTop).toBe(420);
    expect(screen.queryByRole('table')).toBeNull();
    expect((search as HTMLInputElement).value).toBe(game.install_path);
    fireEvent.click(screen.getByRole('button', { name: game.display_title }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    fireEvent.click(screen.getByRole('button', { name: '列表视图' }));
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.getByRole('button', { name: game.display_title })).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: /导入/,
      }),
    );
    goLibrary();
    expect(screen.getByLabelText('游戏列表').scrollTop).toBe(420);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索游戏或别名' }), {
      target: { value: '查询' },
    });
    expect(screen.getByLabelText('游戏列表').scrollTop).toBe(0);
    expect(api.games).toHaveBeenCalledTimes(1);
  });
  it('opens batch import without starting a scan or moving files and preserves library filters', async () => {
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    fireEvent.change(screen.getByRole('textbox', { name: '搜索游戏或别名' }), {
      target: { value: game.display_title },
    });
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: /导入/,
      }),
    );
    const importPage = await screen.findByRole('region', { name: '批量导入游戏' });
    expect(screen.getByRole('button', { name: '添加文件夹' })).toBeTruthy();
    expect(api.startScan).not.toHaveBeenCalled();
    expect(api.register).not.toHaveBeenCalled();
    goLibrary();
    expect(
      (screen.getByRole('textbox', { name: '搜索游戏或别名' }) as HTMLInputElement).value,
    ).toBe(game.display_title);
    expect(screen.getByRole('button', { name: game.display_title })).toBeTruthy();
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: /导入/,
      }),
    );
    expect(await screen.findByRole('region', { name: '批量导入游戏' })).toBe(importPage);
  });
  it('opens MTool settings directly and preserves edits across setting categories before saving', async () => {
    vi.mocked(api.saveSettings).mockImplementation(async (settings) => settings);
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: 'MTool',
      }),
    );
    const modal = screen.getByRole('region', { name: 'MTool页面' });
    fireEvent.change(within(modal).getByRole('textbox', { name: /Shared MTool Root/ }), {
      target: { value: 'E:/Butter/Tool' },
    });
    openConfig('设置');
    fireEvent.change(within(modal).getByRole('textbox', { name: /Game Root/ }), {
      target: { value: 'D:/Games' },
    });
    openConfig('MTool');
    expect(
      (within(modal).getByRole('textbox', { name: /Shared MTool Root/ }) as HTMLInputElement).value,
    ).toBe('E:/Butter/Tool');
    fireEvent.click(within(modal).getByRole('button', { name: '保存设置' }));
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith({
        ...config,
        game_root: 'D:/Games',
        mtool_root: 'E:/Butter/Tool',
      }),
    );
    await waitFor(() =>
      expect(
        (within(modal).getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(
      within(screen.getByRole('navigation', { name: '主导航' }))
        .getByRole('button', { name: 'MTool' })
        .getAttribute('aria-current'),
    ).toBe('page');
  });
  it('remembers independent settings and MTool scroll offsets across sidebar navigation', async () => {
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    openConfig('设置');
    const settingsScroll = () =>
      screen.getByRole('region', { name: /设置页面|MTool页面/ }).querySelector('.settings-scroll')!;
    fireEvent.scroll(settingsScroll(), { target: { scrollTop: 180 } });
    openConfig('MTool');
    expect(settingsScroll().scrollTop).toBe(0);
    fireEvent.scroll(settingsScroll(), { target: { scrollTop: 90 } });
    goLibrary();
    openConfig('设置');
    expect(settingsScroll().scrollTop).toBe(180);
    openConfig('MTool');
    expect(settingsScroll().scrollTop).toBe(90);
    goLibrary();
    openConfig('设置');
    expect(settingsScroll().scrollTop).toBe(180);
  });
  it('edits custom keywords separately from built-ins and saves pending text', async () => {
    vi.mocked(api.saveSettings).mockImplementation(async (settings) => settings);
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    openConfig('设置');
    const card = within(screen.getByRole('region', { name: '自动标签' }));
    fireEvent.click(card.getByRole('button', { name: /内置词库/ }));
    expect(card.getByText('DLC')).toBeTruthy();
    const input = card.getByRole('textbox', { name: '自定义关键词' });
    fireEvent.change(input, { target: { value: '全语音' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.paste(input, {
      clipboardData: { getData: () => 'Live2D，ＬＩＶＥ２Ｄ、ＤＬＣ\n高清 无碼' },
    });
    fireEvent.click(card.getByRole('button', { name: '移除关键词 高清' }));
    fireEvent.change(input, { target: { value: '完整版' } });
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() =>
      expect(api.saveSettings).toHaveBeenCalledWith({
        ...config,
        custom_tag_keywords: ['全语音', 'Live2D', '完整版'],
      }),
    );
    expect(await card.findByRole('button', { name: '移除关键词 完整版' })).toBeTruthy();
  });
  it('moves scan threads into settings, saves the choice and starts scans without a per-scan override', async () => {
    vi.mocked(api.saveSettings).mockImplementation(async (settings) => settings);
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    expect(screen.queryByRole('combobox', { name: /扫描/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const select = within(screen.getByRole('region', { name: '设置页面' })).getByRole('combobox', {
      name: /扫描线程/,
    });
    const save = screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect(save.closest('.page-heading')).toBeTruthy();
    expect(save.form).toBe(select.closest('form'));
    expect((select as HTMLSelectElement).value).toBe('2');
    fireEvent.change(select, { target: { value: '4' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() =>
      expect((screen.getByRole('button', { name: '保存设置' }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(api.saveSettings).toHaveBeenCalledWith({ ...config, scan_workers: 4 });
    expect(
      (await screen.findByText('设置已保存。'))
        .closest('.toast')
        ?.querySelector('.save-success-mark'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect((screen.getByRole('combobox', { name: /扫描线程/ }) as HTMLSelectElement).value).toBe(
      '4',
    );
    goLibrary();
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    openScan();
    await screen.findByText('启动文件：main-v1.2.exe');
    expect(api.startScan).toHaveBeenCalledWith();
  });
  it('accepts a document launch file in details and saves blank version as Unknown', async () => {
    const original = {
      ...game,
      current_version: 'Unknown',
      launch_type: 'MTOOL' as const,
      mtool_target_exe: 'Game.exe',
      mtool_loader: 'loader.dll',
    };
    vi.mocked(api.games).mockResolvedValue([original]);
    vi.mocked(api.chooseLaunchFile).mockResolvedValue('包装/游戏 & test.html');
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...original, ...edit }));
    render(<App />);
    const title = await screen.findByRole('button', { name: game.display_title });
    const versionCell = within(title.closest('tr')!).getAllByRole('cell')[1];
    expect(versionCell.textContent).toBe('-');
    fireEvent.click(versionCell);
    const modal = screen.getByRole('dialog');
    const version = within(modal).getByRole('textbox', { name: '版本' }) as HTMLInputElement;
    expect(version.value).toBe('');
    expect(version.placeholder).toBe('-');
    showDetailTab('启动配置');
    fireEvent.click(within(modal).getByRole('button', { name: '浏览启动文件…' }));
    await waitFor(() =>
      expect(
        (within(modal).getByRole('textbox', { name: /启动文件（/ }) as HTMLInputElement).value,
      ).toBe('包装/游戏 & test.html'),
    );
    showDetailTab('基础信息');
    fireEvent.change(within(modal).getByRole('textbox', { name: '版本' }), {
      target: { value: '' },
    });
    fireEvent.click(within(modal).getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({
          main_executable: '包装/游戏 & test.html',
          working_directory: '包装',
          launch_type: 'DIRECT',
          current_version: 'Unknown',
        }),
      ),
    );
  });
  it('continuously scrolls past 100 games with bounded rendered rows and retains the position on returning', async () => {
    mockLibraryViewport();
    vi.mocked(api.games).mockResolvedValue(
      Array.from({ length: 570 }, (_, i) => ({
        ...game,
        id: String(i),
        display_title: `Game ${i}`,
      })),
    );
    render(<App />);
    await screen.findByRole('button', { name: 'Game 0' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Game 1' }).closest('tr')?.style.transform).toBe(
        'translateY(78px)',
      ),
    );
    expect(screen.queryByRole('navigation', { name: /游戏库.*分页/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Game 120' })).toBeNull();
    const rows = () => within(screen.getByRole('table')).getAllByRole('row');
    expect(rows().length).toBeLessThan(30);
    fireEvent.scroll(screen.getByLabelText('游戏列表'), { target: { scrollTop: 9003 } });
    fireEvent.click(await screen.findByRole('button', { name: 'Game 120' }));
    expect(screen.getByRole('dialog', { name: 'Game 120' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '关闭弹窗' }));
    expect(rows().length).toBeLessThan(30);
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    openScan();
    await screen.findByText('启动文件：main-v1.2.exe');
    goLibrary();
    await screen.findByRole('button', { name: 'Game 120' });
    expect(screen.getByLabelText('游戏列表').scrollTop).toBe(9003);
    fireEvent.scroll(screen.getByLabelText('游戏列表'), { target: { scrollTop: 42678 } });
    await screen.findByRole('button', { name: 'Game 569' });
    expect(rows().length).toBeLessThan(30);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索游戏或别名' }), {
      target: { value: 'Game 569' },
    });
    await screen.findByRole('button', { name: 'Game 569' });
    expect(screen.getByLabelText('游戏列表').scrollTop).toBe(0);
    expect(screen.getByText('找到 1 / 570 个游戏')).toBeTruthy();
  });
  it('virtualizes continuous card rows and adapts column count on resize without pagination', async () => {
    const viewport = mockLibraryViewport();
    vi.mocked(api.games).mockResolvedValue(
      Array.from({ length: 570 }, (_, i) => ({
        ...game,
        id: String(i),
        display_title: `Game ${i}`,
      })),
    );
    render(<App />);
    await screen.findByRole('button', { name: 'Game 0' });
    fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
    const cards = () => within(screen.getByLabelText('游戏卡片')).getAllByRole('article');
    await screen.findByRole('button', { name: 'Game 0' });
    expect(cards().length).toBeLessThan(100);
    fireEvent.scroll(screen.getByLabelText('游戏列表'), { target: { scrollTop: 35 * (288 + 16) } });
    await screen.findByRole('button', { name: 'Game 140' });
    expect(cards().length).toBeLessThan(100);
    viewport.width = 450;
    fireEvent(window, new Event('resize'));
    await waitFor(() =>
      expect(cards()[0].parentElement?.style.gridTemplateColumns).toBe('repeat(2, minmax(0, 1fr))'),
    );
    fireEvent.change(screen.getByRole('textbox', { name: '搜索游戏或别名' }), {
      target: { value: 'Game 140' },
    });
    await screen.findByRole('button', { name: 'Game 140' });
    expect(cards().length).toBe(1);
    expect(screen.getByLabelText('游戏列表').scrollTop).toBe(0);
  });
  it('registers a manually chosen QSP file on the secondary page and stays on the scan page with updated registration status', async () => {
    const documentCandidate = {
      ...candidate,
      executables: [],
      suggested_version: 'Unknown',
      version_source: 'unknown',
    };
    let scanPage = { ...job, changes: [documentCandidate] };
    vi.mocked(api.job).mockImplementation(async (id) =>
      id === 'scan'
        ? scanPage
        : {
            ...job,
            id: 'registration',
            kind: 'register',
            changes: [],
            next_cursor: 0,
            change_count: 0,
            registered_ids: ['qsp'],
          },
    );
    vi.mocked(api.suggestVersion).mockResolvedValue(['Unknown', 'unknown']);
    vi.mocked(api.chooseLaunchFile).mockResolvedValue('游戏.qsp');
    vi.mocked(api.gamesByIds).mockResolvedValue([
      {
        ...game,
        id: 'qsp',
        display_title: 'QSP game',
        engine: 'QSP',
        launch_type: 'EXTERNAL_PLAYER',
        external_player: { player_type: 'QSP', scope: 'GAME_LOCAL', game_file: '游戏.qsp' },
        main_executable: null,
        current_version: 'Unknown',
      },
    ]);
    vi.mocked(api.register).mockImplementation(async () => {
      scanPage = { ...scanPage, changes: [{ ...documentCandidate, registered_id: 'qsp' }] };
      return 'registration';
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '扫描目录' }));
    openScan();
    const results = await screen.findByRole('region', { name: '扫描结果页面' });
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(await within(results).findByRole('button', { name: '更改启动文件' }));
    fireEvent.click(within(results).getByRole('button', { name: '浏览启动文件…' }));
    await screen.findByText('QSP 主游戏文件：游戏.qsp');
    fireEvent.click(within(results).getByRole('button', { name: '加入游戏库' }));
    await screen.findByText('已入库');
    expect(screen.getByRole('region', { name: '扫描结果页面' })).toBeTruthy();
    goLibrary();
    await screen.findByRole('button', { name: 'QSP game' });
    expect(api.register).toHaveBeenCalledWith('scan', [
      expect.objectContaining({
        executable: null,
        external_player: { player_type: 'QSP', scope: 'GAME_LOCAL', game_file: '游戏.qsp' },
        exe_override: true,
        version: 'Unknown',
        version_override: false,
      }),
    ]);
    openScan();
    expect(await screen.findByText('已入库')).toBeTruthy();
    expect(api.startScan).toHaveBeenCalledTimes(1);
  });
  it('bulk-selects all filtered scan results beyond the virtual viewport and preserves overrides and navigation', async () => {
    mockLibraryViewport();
    const all = Array.from({ length: 101 }, (_, i) => ({
      ...candidate,
      install_path: `E:/Butter/game${i}`,
      suggested_title: `Game ${String(i).padStart(3, '0')}`,
    }));
    vi.mocked(api.job).mockImplementation(async (_id, cursor) => ({
      ...job,
      changes: cursor === 0 ? all.slice(0, 100) : cursor === 100 ? all.slice(100) : [],
      next_cursor: cursor === 0 ? 100 : 101,
      change_count: 101,
      total: 101,
      processed: 101,
    }));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '扫描目录' }));
    openScan();
    const scroll = await screen.findByRole('region', { name: '扫描游戏列表' });
    await screen.findByText('显示 101 / 101 项 · 未入库 101 项');
    await screen.findByText('Game 000');
    expect(screen.queryByRole('navigation', { name: /扫描结果.*分页/ })).toBeNull();
    expect(scroll.querySelectorAll('.scan-item').length).toBeLessThan(25);
    fireEvent.click(screen.getByRole('button', { name: '全不选' }));
    expect(screen.getByText('已选 0 项')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 101 项')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: 'Game 00' },
    });
    expect(screen.queryByText('仅当前结果')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '全不选' }));
    expect(screen.getByText('已选 91 项（当前显示 0 项）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 101 项（当前显示 10 项）')).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: '搜索扫描结果' }), {
      target: { value: '' },
    });
    fireEvent.click(
      within(scroll.querySelector('.scan-item') as HTMLElement).getByRole('button', {
        name: '更改启动文件',
      }),
    );
    fireEvent.change(screen.getByRole('textbox', { name: 'Game 000版本' }), {
      target: { value: 'Custom' },
    });
    fireEvent.scroll(scroll, { target: { scrollTop: 16000 } });
    await screen.findByText('Game 100');
    expect(scroll.querySelectorAll('.scan-item').length).toBeLessThan(25);
    goLibrary();
    openScan();
    await screen.findByText('Game 100');
    expect(screen.getByRole('region', { name: '扫描游戏列表' }).scrollTop).toBe(16000);
    fireEvent.scroll(screen.getByRole('region', { name: '扫描游戏列表' }), {
      target: { scrollTop: 0 },
    });
    await screen.findByRole('combobox', { name: '选择候选启动文件' });
    expect((screen.getByRole('textbox', { name: 'Game 000版本' }) as HTMLInputElement).value).toBe(
      'Custom',
    );
    expect(
      (
        within(
          screen
            .getByRole('region', { name: '扫描游戏列表' })
            .querySelector('.scan-item') as HTMLElement,
        ).getByRole('checkbox') as HTMLInputElement
      ).checked,
    ).toBe(true);
    expect(api.startScan).toHaveBeenCalledTimes(1);
  });

  it('bulk selection skips registered games and unresolved launch configurations when registering', async () => {
    const items = [
      candidate,
      {
        ...candidate,
        install_path: 'E:/Butter/registered',
        suggested_title: '已入库',
        registered_id: game.id,
      },
      {
        ...candidate,
        install_path: 'E:/Butter/incomplete',
        suggested_title: '可入库',
        status: 'incomplete',
      },
      {
        ...candidate,
        install_path: 'E:/Butter/tie',
        suggested_title: '同分候选',
        executables: ['A.exe', 'B.exe'].map((relative_path) => ({
          ...candidate.executables[0],
          relative_path,
        })),
      },
      {
        ...candidate,
        install_path: 'E:/Butter/unresolved',
        suggested_title: '未找到启动文件',
        status: 'incomplete',
        executables: [],
      },
      {
        ...candidate,
        install_path: 'E:/Butter/qsp',
        suggested_title: '多个QSP文件',
        qsp: { game_files: ['a.qsp', 'b.qsp'], players: [], recommended_player: null },
        executables: [],
      },
    ];
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      changes: items,
      next_cursor: items.length,
      change_count: items.length,
      total: items.length,
      processed: items.length,
    });
    render(<App />);
    await waitForEnabledButton('扫描目录');
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    openScan();
    await screen.findByText('可入库');
    expect(screen.getByRole('checkbox', { name: '同分候选' })).toMatchObject({
      checked: false,
      disabled: true,
    });
    expect(screen.queryByRole('button', { name: '全不选' })).toBeNull();
    expect(screen.getByRole('button', { name: '全选' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 2 项')).toBeTruthy();
    expect(screen.getByRole('button', { name: '全不选' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    const row = screen.getByText(candidate.suggested_title).closest('.scan-item') as HTMLElement;
    fireEvent.click(within(row).getByRole('checkbox'));
    expect(screen.getByRole('button', { name: '全选' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('已选 1 项')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    fireEvent.click(screen.getByRole('button', { name: '全不选' }));
    expect(screen.getByRole('button', { name: '全选' }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: '全选' }));
    expect(screen.getByText('已选 2 项')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '全选' })).toBeNull();
    expect(
      within(screen.getByRole('group', { name: '批量选择扫描结果' })).getAllByRole('button'),
    ).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '加入游戏库' }));
    await waitFor(() =>
      expect(api.register).toHaveBeenCalledWith('scan', [
        expect.objectContaining({
          install_path: candidate.install_path,
          executable: 'main-v1.2.exe',
          exe_override: false,
        }),
        expect.objectContaining({
          install_path: 'E:/Butter/incomplete',
          executable: 'main-v1.2.exe',
          exe_override: false,
        }),
      ]),
    );
  });

  it('requires exact confirmation, preserves data on cancel/error and clears session preview and settings on success', async () => {
    await scan();
    goLibrary();
    fireEvent.click(screen.getByRole('button', { name: '正在玩' }));
    fireEvent.click(screen.getByRole('button', { name: '批量选择' }));
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const modal = screen.getByRole('region', { name: '设置页面' });
    const maintenance = modal.querySelector<HTMLDetailsElement>('.settings-maintenance')!;
    expect(maintenance.open).toBe(false);
    fireEvent.click(maintenance.querySelector('summary')!);
    fireEvent.click(within(modal).getByRole('button', { name: '清空库…' }));
    const confirm = within(modal).getByRole('button', { name: '确认清空数据库' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(within(modal).getByRole('textbox', { name: '清空确认' }), {
      target: { value: '清空' },
    });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(modal).getByRole('button', { name: '取消清空' }));
    expect(api.clearLibrary).not.toHaveBeenCalled();
    expect(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: /游戏库1/,
      }),
    ).toBeTruthy();
    fireEvent.click(within(modal).getByRole('button', { name: '清空库…' }));
    fireEvent.change(within(modal).getByRole('textbox', { name: '清空确认' }), {
      target: { value: '清空数据库' },
    });
    vi.mocked(api.clearLibrary).mockRejectedValueOnce('任务仍在运行');
    fireEvent.click(within(modal).getByRole('button', { name: '确认清空数据库' }));
    await screen.findByText('任务仍在运行');
    expect(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: /游戏库1/,
      }),
    ).toBeTruthy();
    vi.mocked(api.clearLibrary).mockResolvedValue({
      settings: { ...config, game_root: '', mtool_root: '' },
      warning: null,
    });
    fireEvent.click(within(modal).getByRole('button', { name: '确认清空数据库' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: '设置页面' })).toBeNull());
    expect(api.clearLibrary).toHaveBeenLastCalledWith('清空数据库');
    expect(screen.getByRole('button', { name: '全部' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: game.display_title })).toBeNull();
    expect(screen.queryByText(/查看上次扫描结果/)).toBeNull();
    expect(screen.queryByText('启动文件：main-v1.2.exe')).toBeNull();
    expect((screen.getByRole('button', { name: '扫描目录' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
  it('shows saved times and launch history without reloading the library', async () => {
    const initial = {
      ...game,
      created_at: '2020-01-01T00:00:00.000Z',
      last_launched_at: '2026-01-01T00:00:00.000Z',
      current_version: 'Unknown',
      version_source: 'unknown',
    };
    vi.mocked(api.games).mockResolvedValue([initial]);
    vi.mocked(api.launchHistory).mockResolvedValue([initial.last_launched_at]);
    const modal = await openDetail();
    expect(within(modal).getByText(/入库时间：/)).toBeTruthy();
    expect(within(modal).getByText(/上次运行：/)).toBeTruthy();
    showDetailTab('记录与管理');
    fireEvent.click(within(modal).getByText('运行历史（最近 100 次启动请求）'));
    await waitFor(() => expect(within(modal).getAllByRole('listitem').length).toBe(1));
    fireEvent.click(within(modal).getByRole('button', { name: '关闭弹窗' }));
    expect(screen.queryByRole('button', { name: '补充引擎/版本' })).toBeNull();
    expect(api.games).toHaveBeenCalledTimes(1);
  });

  it('keeps manual EXE, version and selection when preview is hidden and reopened', async () => {
    await scan();
    fireEvent.click(screen.getByRole('button', { name: '更改启动文件' }));
    vi.mocked(api.chooseLaunchFile).mockResolvedValue('包装/new-v2.0.exe');
    let finish!: (value: [string, string]) => void;
    vi.mocked(api.suggestVersion).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: '浏览启动文件…' }));
    await screen.findByText('启动文件：包装/new-v2.0.exe');
    expect(screen.getByRole('button', { name: '加入游戏库' })).toHaveProperty('disabled', true);
    await act(async () => finish(['v2.0', 'file_name']));
    expect(screen.getByRole('textbox', { name: '游戏版本' })).toHaveProperty('value', 'v2.0');
    fireEvent.change(screen.getByRole('textbox', { name: '游戏版本' }), {
      target: { value: 'Final / manual' },
    });
    vi.mocked(api.chooseLaunchFile).mockResolvedValue('test.qsp');
    fireEvent.click(screen.getByRole('button', { name: '浏览启动文件…' }));
    await screen.findByText('QSP 主游戏文件：test.qsp');
    fireEvent.click(screen.getByRole('button', { name: '恢复原启动文件' }));
    expect(screen.getByText('启动文件：包装/new-v2.0.exe')).toBeTruthy();
    goLibrary();
    expect(screen.queryByText('启动文件：包装/new-v2.0.exe')).toBeNull();
    openScan();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('textbox', { name: '游戏版本' }) as HTMLInputElement).value).toBe(
      'Final / manual',
    );
    expect(api.startScan).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('不应显示的技术细节')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '加入游戏库' }));
    await waitFor(() =>
      expect(api.register).toHaveBeenCalledWith('scan', [
        {
          install_path: candidate.install_path,
          executable: '包装/new-v2.0.exe',
          external_player: null,
          exe_override: true,
          version: 'Final / manual',
          version_override: true,
        },
      ]),
    );
  });

  it('opens the bundled notices for each dependency from settings', async () => {
    render(<App />);
    await waitForEnabledButton('设置');
    openConfig('设置');
    for (const [button, content] of [
      [/开源图标：Lucide/, /Feather-derived icons/],
      [/依赖组件：TanStack/, /Unity save codecs/],
    ]) {
      fireEvent.click(screen.getByRole('button', { name: button }));
      const dialog = await screen.findByRole('dialog', { name: /许可说明/ });
      expect(await within(dialog).findByText(content)).toBeTruthy();
      fireEvent.click(within(dialog).getByRole('button', { name: '关闭弹窗' }));
    }
  });
  it('uses the native directory picker inside settings and retains unsaved edits on rejected close', async () => {
    render(<App />);
    await waitForEnabledButton('设置');
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    const modal = screen.getByRole('region', { name: '设置页面' });
    vi.mocked(api.chooseDirectory).mockResolvedValue('D:/Games');
    fireEvent.click(within(modal).getAllByRole('button', { name: '浏览目录…' })[0]);
    await waitFor(() =>
      expect(
        (within(modal).getByRole('textbox', { name: /Game Root/ }) as HTMLInputElement).value,
      ).toBe('D:/Games'),
    );
    // The picker publishes its path before clearing busy; navigation is guarded until it finishes.
    await waitForEnabledButton('保存设置', within(modal));
    goLibrary();
    const confirmation = await screen.findByRole('dialog', { name: '放弃未保存修改？' });
    expect(screen.getByRole('region', { name: '设置页面' })).toBe(modal);
    fireEvent.click(within(confirmation).getByRole('button', { name: '继续编辑' }));
    expect(
      (within(modal).getByRole('textbox', { name: /Game Root/ }) as HTMLInputElement).value,
    ).toBe('D:/Games');
    expect(api.saveSettings).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: /游戏库/,
      }),
    );
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: '放弃未保存修改？' })).getByRole('button', {
        name: '放弃并切换',
      }),
    );
    expect(screen.queryByRole('region', { name: '设置页面' })).toBeNull();
    expect(screen.getByRole('table')).toBeTruthy();
  });

  it.each(['UNPLAYED', 'COMPLETED'] as const)(
    'launches %s directly from its row without opening details or duplicating the request',
    async (status) => {
      vi.mocked(api.games).mockResolvedValue([{ ...game, play_status: status }]);
      let complete!: () => void;
      vi.mocked(api.play).mockImplementation(
        () =>
          new Promise<Game>((resolve) => {
            complete = () =>
              resolve({
                ...game,
                play_status: status === 'COMPLETED' ? status : 'PLAYING',
                last_launched_at: '2026-10-07T12:00:00Z',
              });
          }),
      );
      render(<App />);
      const play = await screen.findByRole('button', { name: `启动 ${game.display_title}` });
      fireEvent.click(play);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.play).toHaveBeenCalledWith(game.id);
      expect((play as HTMLButtonElement).disabled).toBe(true);
      expect(play.textContent).toBe('启动');
      expect(play.getAttribute('data-launch-pending')).toBe('true');
      fireEvent.click(play);
      expect(api.play).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(play.textContent).toBe('启动中'));
      expect(play.getAttribute('data-launch-pending')).toBe('false');
      complete();
      await waitFor(() => expect((play as HTMLButtonElement).disabled).toBe(false));
      const row = play.closest('tr')!;
      expect(within(row).getByText(status === 'COMPLETED' ? '已通关' : '正在玩')).toBeTruthy();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(api.games).toHaveBeenCalledTimes(1);
    },
  );
  it('restores the row launch button after a failed request without changing play status', async () => {
    vi.mocked(api.play).mockRejectedValue('启动文件已被移动');
    render(<App />);
    const play = await screen.findByRole('button', { name: `启动 ${game.display_title}` });
    fireEvent.click(play);
    await screen.findByText('启动文件已被移动');
    expect((play as HTMLButtonElement).disabled).toBe(false);
    expect(
      (screen.getByRole('button', { name: `收藏 ${game.display_title}` }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
    expect(within(play.closest('tr')!).getByText('未启动')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it.each(['library', 'detail'] as const)(
    'keeps a fast %s launch visually stable and cancels its delayed progress indicator',
    async (surface) => {
      vi.mocked(api.play).mockResolvedValue({ ...game, play_status: 'PLAYING' });
      let play: HTMLElement;
      if (surface === 'detail') {
        const modal = await openDetail();
        play = within(modal).getByRole('button', { name: '启动' });
      } else {
        render(<App />);
        play = await screen.findByRole('button', { name: `启动 ${game.display_title}` });
      }
      vi.useFakeTimers();
      try {
        fireEvent.click(play);
        expect(play.textContent).toBe('启动');
        expect((play as HTMLButtonElement).disabled).toBe(true);
        expect(play.getAttribute('data-launch-pending')).toBe('true');
        fireEvent.click(play);
        expect(api.play).toHaveBeenCalledTimes(1);
        await act(async () => {});
        expect((play as HTMLButtonElement).disabled).toBe(false);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
        expect(play.textContent).toBe('启动');
        expect(play.getAttribute('data-launch-pending')).toBe('false');
        expect(api.play).toHaveBeenCalledTimes(1);
        if (surface === 'detail') {
          expect(within(screen.getByRole('dialog')).getByRole('button', { name: '启动' })).toBe(
            play,
          );
          expect(api.saveGame).not.toHaveBeenCalled();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([
    { launch_type: 'DIRECT' as const, main_executable: null },
    {
      launch_type: 'EXTERNAL_PLAYER' as const,
      main_executable: 'qspgui.exe',
      external_player: {
        player_type: 'QSP' as const,
        scope: 'GAME_LOCAL' as const,
        game_file: null,
      },
    },
  ])('disables row Play for an incomplete $launch_type configuration', async (config) => {
    vi.mocked(api.games).mockResolvedValue([{ ...game, ...config }]);
    render(<App />);
    const play = await screen.findByRole('button', { name: `启动 ${game.display_title}` });
    expect((play as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(play);
    expect(api.play).not.toHaveBeenCalled();
  });

  it('keeps detail and library mounted during Play, blocks duplicate launch and shows local feedback', async () => {
    let complete!: () => void;
    vi.mocked(api.play).mockImplementation(
      () =>
        new Promise<Game>((resolve) => {
          complete = () =>
            resolve({
              ...game,
              play_status: 'PLAYING',
              last_launched_at: '2026-10-05T12:00:00.000Z',
            });
        }),
    );
    const modal = await openDetail();
    const list = screen.getByRole('table');
    fireEvent.click(within(modal).getByRole('button', { name: '启动' }));
    const launching = within(modal).getByRole('button', { name: '启动' });
    expect(launching.getAttribute('data-launch-pending')).toBe('true');
    expect((launching as HTMLButtonElement).disabled).toBe(true);
    const completed = within(modal).getByRole('radio', { name: '已通关' });
    expect(completed.matches(':disabled')).toBe(true);
    fireEvent.click(completed);
    expect(api.setPlayStatuses).not.toHaveBeenCalled();
    fireEvent.click(launching);
    expect(api.play).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog')).toBe(modal);
    expect(screen.getByRole('table')).toBe(list);
    expect(screen.queryByText('正在处理…')).toBeNull();
    await waitFor(() => expect(launching.textContent).toBe('启动中…'));
    fireEvent.click(within(modal).getByRole('button', { name: '关闭弹窗' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: game.display_title }));
    const reopened = screen.getByRole('dialog');
    expect(
      (within(reopened).getByRole('button', { name: '启动中…' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    complete();
    await waitForEnabledButton('启动', within(reopened));
    expect(within(reopened).getByRole('radio', { name: '已通关' }).matches(':disabled')).toBe(
      false,
    );
    await waitFor(() => {
      expect(
        (within(reopened).getByRole('radio', { name: '正在玩' }) as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        (within(reopened).getByRole('button', { name: '保存资料' }) as HTMLButtonElement).disabled,
      ).toBe(true);
    });
    expect(api.saveGame).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBe(reopened);
    expect(api.games).toHaveBeenCalledTimes(1);
  });

  it('keeps parameters through analysis and hides them outside direct EXE mode', async () => {
    vi.mocked(api.games).mockResolvedValue([{ ...game, launch_arguments: '-dx11' }]);
    vi.mocked(api.startGameAnalysis).mockResolvedValue('arguments-analysis');
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      id: 'arguments-analysis',
      kind: 'analysis',
      changes: [
        {
          ...candidate,
          registered_id: game.id,
          recommended_launch: {
            main_executable: 'New.exe',
            working_directory: '.',
            launch_type: 'DIRECT',
            launch_arguments: '',
            external_player: null,
            mtool_target_exe: null,
            mtool_loader: null,
          },
        },
      ],
    });
    const modal = await openDetail();
    fireEvent.click(within(modal).getByRole('button', { name: '分析游戏配置' }));
    await within(modal).findByText('已填入分析结果，请检查后保存资料。');
    showDetailTab('启动配置');
    const input = within(modal).getByRole('textbox', { name: '启动参数' }) as HTMLInputElement;
    expect(input.value).toBe('-dx11');
    fireEvent.change(within(modal).getByRole('combobox', { name: '启动方式' }), {
      target: { value: 'MTOOL' },
    });
    expect(within(modal).queryByRole('textbox', { name: '启动参数' })).toBeNull();
    expect(within(modal).queryByText(/仅用于直接启动 EXE/)).toBeNull();
    fireEvent.change(within(modal).getByRole('combobox', { name: '启动方式' }), {
      target: { value: 'EXTERNAL_PLAYER' },
    });
    expect(within(modal).queryByRole('textbox', { name: '启动参数' })).toBeNull();
    fireEvent.change(within(modal).getByRole('combobox', { name: '启动方式' }), {
      target: { value: 'DIRECT' },
    });
    expect(
      (within(modal).getByRole('textbox', { name: '启动参数' }) as HTMLInputElement).value,
    ).toBe('-dx11');
    fireEvent.change(within(modal).getByRole('textbox', { name: /启动文件（相对游戏目录）/ }), {
      target: { value: 'game.html' },
    });
    expect(within(modal).queryByRole('textbox', { name: '启动参数' })).toBeNull();
    expect(api.saveGame).not.toHaveBeenCalled();
  });

  it('uses draft arguments for temporary launch, persists them and clears them explicitly', async () => {
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...game, ...edit }));
    vi.mocked(api.play).mockResolvedValue({ ...game, play_status: 'PLAYING' });
    const modal = await openDetail();
    showDetailTab('启动配置');
    const file = within(modal).getByRole('textbox', {
      name: /启动文件（相对游戏目录）/,
    }) as HTMLInputElement;
    fireEvent.change(file, { target: { value: 'My ' } });
    fireEvent.change(file, { target: { value: file.value + 'Game.exe' } });
    fireEvent.blur(file);
    const input = within(modal).getByRole('textbox', { name: '启动参数' });
    expect(input.getAttribute('placeholder')).toBe('-dx11');
    fireEvent.change(input, { target: { value: '-dx11 --profile "my saves"' } });
    fireEvent.click(within(modal).getByRole('button', { name: '启动' }));
    await waitFor(() =>
      expect(api.play).toHaveBeenCalledWith(
        game.id,
        expect.objectContaining({
          main_executable: 'My Game.exe',
          launch_arguments: '-dx11 --profile "my saves"',
        }),
      ),
    );
    const tab = within(modal).getByRole('tab', { name: '启动配置' });
    expect(tab.querySelector('.detail-dirty-dot')).toBeTruthy();
    expect(api.saveGame).not.toHaveBeenCalled();
    await waitForEnabledButton('保存资料', within(modal));
    fireEvent.click(within(modal).getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({
          main_executable: 'My Game.exe',
          launch_arguments: '-dx11 --profile "my saves"',
        }),
      ),
    );
    await waitForEnabledButton('启动', within(modal));
    expect(tab.querySelector('.detail-dirty-dot')).toBeNull();
    fireEvent.click(within(modal).getByRole('button', { name: '关闭弹窗' }));
    fireEvent.click(await screen.findByRole('button', { name: `启动 ${game.display_title}` }));
    await waitFor(() => expect(vi.mocked(api.play).mock.lastCall).toEqual([game.id]));
    fireEvent.click(screen.getByRole('button', { name: game.display_title }));
    const reopened = screen.getByRole('dialog', { name: game.display_title });
    showDetailTab('启动配置');
    const restored = within(reopened).getByRole('textbox', {
      name: '启动参数',
    }) as HTMLInputElement;
    expect(restored.value).toBe('-dx11 --profile "my saves"');
    fireEvent.change(restored, { target: { value: '"unfinished' } });
    expect(within(reopened).getByRole('alert').textContent).toContain('双引号未闭合');
    expect(restored.checkValidity()).toBe(false);
    fireEvent.change(restored, { target: { value: '' } });
    await waitForEnabledButton('保存资料', within(reopened));
    fireEvent.click(within(reopened).getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(vi.mocked(api.saveGame).mock.lastCall?.[0].launch_arguments).toBe(''),
    );
  });

  it.each(['DIRECT', 'MTOOL', 'EXTERNAL_PLAYER'] as const)(
    'launches unsaved %s configuration without saving, then saves through the fixed hero toolbar',
    async (mode) => {
      vi.mocked(api.startLibraryCheck).mockResolvedValue('draft-paths');
      vi.mocked(api.job).mockResolvedValue({
        ...job,
        id: 'draft-paths',
        kind: 'paths',
        changes: [],
        next_cursor: 0,
        change_count: 0,
        path_checks: [
          {
            id: game.id,
            install_path: game.install_path,
            state: 'missing_launch',
            message: '旧启动文件不存在',
          },
        ],
      });
      vi.mocked(api.play).mockResolvedValue({
        ...game,
        play_status: 'PLAYING',
        last_launched_at: '2026-10-08T12:00:00Z',
      });
      vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...game, ...edit }));
      render(<App />);
      await screen.findByText('启动文件缺失');
      fireEvent.click(await screen.findByRole('button', { name: game.display_title }));
      const detail = screen.getByRole('dialog', { name: game.display_title });
      expect(
        (within(detail).getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled,
      ).toBe(true);
      fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
        target: { value: '未保存标题' },
      });
      showDetailTab('启动配置');
      fireEvent.change(within(detail).getByRole('combobox', { name: '启动方式' }), {
        target: { value: mode },
      });
      if (mode === 'EXTERNAL_PLAYER') {
        fireEvent.change(within(detail).getByRole('combobox', { name: 'QSP 播放器' }), {
          target: { value: '新版/player.exe' },
        });
        fireEvent.change(within(detail).getByRole('combobox', { name: 'QSP 主游戏文件' }), {
          target: { value: '新版/story.qsp' },
        });
      } else {
        fireEvent.change(
          within(detail).getByRole('textbox', { name: /启动文件（相对游戏目录）/ }),
          { target: { value: '新版/new.exe' } },
        );
        if (mode === 'MTOOL')
          fireEvent.change(within(detail).getByRole('combobox', { name: 'MTool loader 选择' }), {
            target: { value: 'loaders/mzHook.dll' },
          });
      }
      fireEvent.click(within(detail).getByText('高级启动选项'));
      fireEvent.change(within(detail).getByRole('textbox', { name: /工作目录/ }), {
        target: { value: '新版' },
      });
      const save = within(detail).getByRole('button', { name: '保存资料' });
      expect(save.closest('.detail-toolbar')).toBeTruthy();
      expect(detail.querySelector('.modal-body')?.contains(save)).toBe(false);
      fireEvent.click(within(detail).getByRole('button', { name: '启动' }));
      await within(detail).findByText('启动请求已发送。');
      expect(api.play).toHaveBeenCalledWith(game.id, {
        engine: mode === 'EXTERNAL_PLAYER' ? 'QSP' : game.engine,
        launch_arguments: '',
        launch_type: mode,
        mtool_strategy: 'INJECT',
        main_executable: mode === 'EXTERNAL_PLAYER' ? '新版/player.exe' : '新版/new.exe',
        working_directory: '新版',
        external_player:
          mode === 'EXTERNAL_PLAYER'
            ? { player_type: 'QSP', scope: 'GAME_LOCAL', game_file: '新版/story.qsp' }
            : null,
        mtool_target_exe: mode === 'MTOOL' ? '新版/new.exe' : null,
        mtool_loader: mode === 'MTOOL' ? 'loaders/mzHook.dll' : null,
      });
      expect(api.saveGame).not.toHaveBeenCalled();
      expect((save as HTMLButtonElement).disabled).toBe(false);
      showDetailTab('基础信息');
      expect(
        (within(detail).getByRole('textbox', { name: '显示名称' }) as HTMLInputElement).value,
      ).toBe('未保存标题');
      await waitFor(() =>
        expect(
          (within(detail).getByRole('radio', { name: '正在玩' }) as HTMLInputElement).checked,
        ).toBe(true),
      );
      fireEvent.click(save);
      await within(detail).findByText('游戏资料已保存。');
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({
          display_title: '未保存标题',
          working_directory: '新版',
          launch_type: mode,
        }),
      );
      expect((save as HTMLButtonElement).disabled).toBe(true);
    },
  );

  it.each([
    { savedPaths: [], draftPath: '' },
    { savedPaths: ['<GAME>/manual'], draftPath: '' },
    { savedPaths: [], draftPath: '<GAME>/draft' },
  ])(
    'shows editor-discovered locations only in an empty detail draft ($savedPaths)',
    async ({ savedPaths, draftPath }) => {
      vi.mocked(api.games).mockResolvedValue([{ ...game, save_paths: savedPaths }]);
      vi.mocked(api.listEditableSaves).mockResolvedValue({
        slots: [],
        warnings: [],
        detected_locations: ['%USERPROFILE%/AppData/LocalLow/fixture/Dice'],
      });
      const modal = await openDetail();
      showDetailTab('存档位置');
      const panel = within(modal).getByRole('tabpanel', { name: '存档位置' });
      if (draftPath)
        fireEvent.change(within(panel).getByRole('textbox', { name: /存档位置/ }), {
          target: { value: draftPath },
        });
      fireEvent.click(within(panel).getByRole('button', { name: '编辑存档' }));
      const editor = await screen.findByRole('dialog', {
        name: `编辑存档 · ${game.display_title}`,
      });
      await waitFor(() => expect(api.listEditableSaves).toHaveBeenCalledWith(game.id));
      fireEvent.click(within(editor).getByRole('button', { name: '关闭弹窗' }));
      expect(
        (within(panel).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement).value,
      ).toBe(
        draftPath ||
          (savedPaths.length
            ? savedPaths.join('\n')
            : '%USERPROFILE%/AppData/LocalLow/fixture/Dice'),
      );
      expect(api.saveGame).not.toHaveBeenCalled();
    },
  );

  it('adds the detected RenPy roaming location to an existing local save draft once', async () => {
    const local = '<GAME>/game/saves';
    const roaming = '%APPDATA%/RenPy/Title-123';
    vi.mocked(api.games).mockResolvedValue([{ ...game, engine: "Ren'Py", save_paths: [local] }]);
    vi.mocked(api.startGameAnalysis).mockResolvedValue('renpy-saves');
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      id: 'renpy-saves',
      kind: 'analysis',
      changes: [
        { ...candidate, registered_id: game.id, engine: "Ren'Py", save_paths: [local, roaming] },
      ],
    });
    const modal = await openDetail();
    showDetailTab('存档位置');
    fireEvent.click(within(modal).getByRole('button', { name: '分析游戏配置' }));
    const paths = within(modal).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement;
    await waitFor(() => expect(paths.value).toBe([local, roaming].join('\n')));
    expect(api.saveGame).not.toHaveBeenCalled();
  });

  it('fills analyzed saves without a launch recommendation and stays on the selected tab', async () => {
    vi.mocked(api.startGameAnalysis).mockResolvedValue('saves-analysis');
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      id: 'saves-analysis',
      kind: 'analysis',
      changes: [
        {
          ...candidate,
          registered_id: game.id,
          recommended_launch: null,
          save_paths: ['%USERPROFILE%/AppData/LocalLow/fixture/Dice'],
        },
      ],
    });
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...game, ...edit }));
    const modal = await openDetail();
    showDetailTab('存档位置');
    fireEvent.click(within(modal).getByRole('button', { name: '分析游戏配置' }));
    await waitFor(() =>
      expect(
        (within(modal).getByRole('textbox', { name: /存档位置/ }) as HTMLTextAreaElement).value,
      ).toBe('%USERPROFILE%/AppData/LocalLow/fixture/Dice'),
    );
    expect(within(modal).getByRole('tab', { name: '存档位置' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(api.saveGame).not.toHaveBeenCalled();
    fireEvent.click(within(modal).getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({
          save_paths: ['%USERPROFILE%/AppData/LocalLow/fixture/Dice'],
        }),
      ),
    );
  });

  it.each(['saved', 'draft', 'during'])(
    'keeps manual save associations before and during game analysis (%s)',
    async (mode) => {
      vi.mocked(api.games).mockResolvedValue([
        { ...game, save_paths: mode === 'saved' ? ['<GAME>/manual'] : [] },
      ]);
      let response: JobPage = {
        ...job,
        id: 'manual-saves-analysis',
        kind: 'analysis',
        status: 'running',
        changes: [],
        next_cursor: 0,
        change_count: 0,
      };
      vi.mocked(api.startGameAnalysis).mockResolvedValue(response.id);
      vi.mocked(api.job).mockImplementation(async () => response);
      const modal = await openDetail();
      showDetailTab('存档位置');
      const paths = within(modal).getByRole('textbox', { name: /存档位置/ });
      if (mode === 'draft') fireEvent.change(paths, { target: { value: '<GAME>/manual' } });
      fireEvent.click(within(modal).getByRole('button', { name: '分析游戏配置' }));
      await within(modal).findByRole('button', { name: '取消任务' });
      if (mode === 'during') fireEvent.change(paths, { target: { value: '<GAME>/manual' } });
      response = {
        ...response,
        status: 'completed',
        changes: [
          {
            ...candidate,
            registered_id: game.id,
            recommended_launch: null,
            save_paths: ['<GAME>/detected'],
          },
        ],
        next_cursor: 1,
        change_count: 1,
      };
      await within(modal).findByText('分析结束，可查看下方详情。');
      expect((paths as HTMLTextAreaElement).value).toBe('<GAME>/manual');
      expect(
        within(modal).getByRole('tab', { name: '存档位置' }).getAttribute('aria-selected'),
      ).toBe('true');
      expect(api.saveGame).not.toHaveBeenCalled();
    },
  );

  it('reports and cancels optional EXE / BAT analysis inside the detail modal', async () => {
    let response: JobPage = {
      ...job,
      id: 'detail-analysis',
      kind: 'analysis',
      root: game.install_path,
      status: 'running',
      processed: 0,
      changes: [],
      next_cursor: 0,
      change_count: 0,
      active: { [game.install_path]: game.install_path },
    };
    vi.mocked(api.startGameAnalysis).mockResolvedValue('detail-analysis');
    vi.mocked(api.job).mockImplementation(() => Promise.resolve(response));
    vi.mocked(api.cancel).mockResolvedValue();
    const modal = await openDetail();
    fireEvent.click(within(modal).getByRole('button', { name: '分析游戏配置' }));
    fireEvent.click(await within(modal).findByRole('button', { name: '取消任务' }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledWith('detail-analysis'));
    response = { ...response, status: 'cancelled', active: {} };
    await within(modal).findByText('分析已取消，原有结果保留。');
    await waitForEnabledButton('分析游戏配置', within(modal));
    response = {
      ...response,
      id: 'detail-analysis-2',
      status: 'completed',
      processed: 1,
      changes: [{ ...candidate, registered_id: game.id }],
      next_cursor: 1,
      change_count: 1,
    };
    vi.mocked(api.startGameAnalysis).mockResolvedValue('detail-analysis-2');
    showDetailTab('基础信息');
    fireEvent.change(within(modal).getByRole('combobox', { name: '游戏引擎' }), {
      target: { value: 'Unity' },
    });
    response.changes = [
      {
        ...candidate,
        registered_id: game.id,
        engine: 'WOLF RPG Editor',
        recommended_launch: {
          main_executable: 'main-v1.2.exe',
          working_directory: '.',
          launch_type: 'DIRECT',
          external_player: null,
          mtool_target_exe: null,
          mtool_loader: null,
        },
      },
    ];
    fireEvent.click(within(modal).getByRole('button', { name: '分析游戏配置' }));
    await within(modal).findByText('已填入分析结果，请检查后保存资料。');
    showDetailTab('启动配置');
    expect(within(modal).getByRole('button', { name: '选用启动文件 main-v1.2.exe' })).toBeTruthy();
    showDetailTab('基础信息');
    expect((within(modal).getByRole('textbox', { name: '版本' }) as HTMLInputElement).value).toBe(
      'Final',
    );
    const engine = within(modal).getByRole('combobox', { name: '游戏引擎' }) as HTMLSelectElement;
    expect(engine.value).toBe('Unity');
    expect(api.saveGame).not.toHaveBeenCalled();
    showDetailTab('启动配置');
    fireEvent.click(within(modal).getByRole('button', { name: '采用此引擎' }));
    expect(engine.value).toBe('WOLF RPG Editor');
    expect(api.saveGame).not.toHaveBeenCalled();
    expect(
      (
        within(modal).getByRole('textbox', {
          name: /^启动文件（相对游戏目录）/,
        }) as HTMLInputElement
      ).value,
    ).toBe('main-v1.2.exe');
  });

  it('fills the analyzed launcher and MTool mode without trusting downloaded BAT paths or saving automatically', async () => {
    const launch = {
      main_executable: 'Game.exe',
      working_directory: '.',
      launch_type: 'MTOOL' as const,
      external_player: null,
      mtool_target_exe: 'Game.exe',
      mtool_loader: null,
    };
    vi.mocked(api.startGameAnalysis).mockResolvedValue('mtool-analysis');
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      id: 'mtool-analysis',
      kind: 'analysis',
      status: 'completed',
      changes: [
        {
          ...candidate,
          registered_id: game.id,
          recommended_launch: launch,
          mtool_detected: true,
          bats: [
            {
              path: 'StartWithTool.bat',
              status: 'supported',
              messages: [],
              recipe: {
                target_exe: 'Wrong.exe',
                loader: 'loaders/wrong.dll',
                observed_root: 'F:/Downloaded/Tool',
                injector: 'loaders/inject.exe',
                runtime: 'nw.exe',
              },
            },
          ],
        },
      ],
      next_cursor: 1,
      change_count: 1,
    });
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({ ...game, ...edit }));
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '分析游戏配置' }));
    await screen.findByText('已填入分析结果，请检查后保存资料。');
    showDetailTab('启动配置');
    expect((screen.getByRole('combobox', { name: '启动方式' }) as HTMLSelectElement).value).toBe(
      'MTOOL',
    );
    expect(
      (screen.getByRole('textbox', { name: /启动文件（相对游戏目录）/ }) as HTMLInputElement).value,
    ).toBe('Game.exe');
    expect(api.saveGame).not.toHaveBeenCalled();
    expect(api.play).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '保存资料' }));
    await waitFor(() => expect(api.saveGame).toHaveBeenCalledWith(expect.objectContaining(launch)));
  });

  it('keeps edits made during analysis and permits explicitly applying the recommendation', async () => {
    vi.mocked(api.games).mockResolvedValue([{ ...game, launch_arguments: '-dx11' }]);
    let response: JobPage = {
      ...job,
      id: 'draft-analysis',
      kind: 'analysis',
      status: 'running',
      changes: [],
      next_cursor: 0,
      change_count: 0,
    };
    vi.mocked(api.startGameAnalysis).mockResolvedValue(response.id);
    vi.mocked(api.job).mockImplementation(async () => response);
    await openDetail();
    fireEvent.click(screen.getByRole('button', { name: '分析游戏配置' }));
    await within(screen.getByRole('dialog')).findByRole('button', { name: '取消任务' });
    showDetailTab('启动配置');
    expect(
      screen.getByRole('textbox', { name: /启动文件（相对游戏目录）/ }).hasAttribute('list'),
    ).toBe(false);
    fireEvent.change(screen.getByRole('textbox', { name: /启动文件（相对游戏目录）/ }), {
      target: { value: 'Manual.exe' },
    });
    response = {
      ...response,
      status: 'completed',
      changes: [
        {
          ...candidate,
          registered_id: game.id,
          executables: [{ ...candidate.executables[0], relative_path: 'bin/Second.exe' }],
          recommended_launch: {
            main_executable: 'New.exe',
            working_directory: '.',
            launch_type: 'DIRECT',
            external_player: null,
            mtool_target_exe: null,
            mtool_loader: null,
          },
        },
      ],
      next_cursor: 1,
      change_count: 1,
    };
    await screen.findByText('分析完成；当前启动配置已修改，可手动使用分析结果。');
    expect(
      (screen.getByRole('textbox', { name: /启动文件（相对游戏目录）/ }) as HTMLInputElement).value,
    ).toBe('Manual.exe');
    fireEvent.click(screen.getByRole('button', { name: '填入推荐配置' }));
    expect(
      (screen.getByRole('textbox', { name: /启动文件（相对游戏目录）/ }) as HTMLInputElement).value,
    ).toBe('New.exe');
    const file = screen.getByRole('textbox', { name: /启动文件（相对游戏目录）/ });
    expect(file.hasAttribute('list')).toBe(false);
    expect(screen.queryByRole('combobox', { name: /启动文件（相对游戏目录）/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '选用启动文件 bin/Second.exe' }));
    expect((file as HTMLInputElement).value).toBe('bin/Second.exe');
    expect((screen.getByRole('textbox', { name: /启动工作目录/ }) as HTMLInputElement).value).toBe(
      'bin',
    );
    expect((screen.getByRole('textbox', { name: '启动参数' }) as HTMLInputElement).value).toBe(
      '-dx11',
    );
    expect(api.saveGame).not.toHaveBeenCalled();
  });

  it('renames the actual directory through maintenance, keeps errors reviewable and refreshes the existing record', async () => {
    const saved = {
      ...game,
      display_title: '新游戏 v2.0',
      canonical_title: '新游戏 v2.0',
      current_version: 'v2.0',
      install_path: 'E:/Butter/新游戏 v2.0',
    };
    vi.mocked(api.renameGameDirectory)
      .mockRejectedValueOnce('目标目录已存在，不会覆盖')
      .mockResolvedValue(saved);
    await openDetail();
    showDetailTab('记录与管理');
    fireEvent.click(screen.getByRole('button', { name: '重命名目录' }));
    const rename = screen.getByRole('dialog', { name: '重命名游戏目录' });
    fireEvent.change(within(rename).getByRole('textbox', { name: '新目录名称' }), {
      target: { value: saved.display_title },
    });
    expect(api.renameGameDirectory).not.toHaveBeenCalled();
    fireEvent.click(within(rename).getByRole('button', { name: '确认重命名' }));
    await within(rename).findByRole('alert');
    expect(within(rename).getByRole('textbox', { name: '新目录名称' })).toHaveProperty(
      'value',
      saved.display_title,
    );
    vi.mocked(api.games).mockResolvedValue([saved]);
    fireEvent.click(within(rename).getByRole('button', { name: '确认重命名' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '重命名游戏目录' })).toBeNull(),
    );
    expect(api.renameGameDirectory).toHaveBeenCalledWith(
      game.id,
      game.install_path,
      saved.display_title,
    );
    expect(screen.getByRole('dialog', { name: saved.display_title })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));
    expect(await screen.findByRole('button', { name: saved.display_title })).toBeTruthy();
    expect(api.removeGame).not.toHaveBeenCalled();
  });

  it('checks paths on startup, filters problems and blocks a missing game launch without deleting it', async () => {
    const other = {
      ...game,
      id: 'other',
      display_title: '可访问游戏',
      install_path: 'E:/Butter/other',
    };
    vi.mocked(api.games).mockResolvedValue([game, other]);
    vi.mocked(api.startLibraryCheck).mockResolvedValue('paths');
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      id: 'paths',
      kind: 'paths',
      changes: [],
      next_cursor: 0,
      change_count: 0,
      path_checks: [
        {
          id: game.id,
          install_path: game.install_path,
          state: 'missing_directory',
          message: '游戏目录不存在',
        },
        {
          id: other.id,
          install_path: other.install_path,
          state: 'available',
          message: '目录和启动文件可访问',
        },
      ],
    });
    render(<App />);
    const badge = await screen.findByText('目录缺失');
    expect(badge.closest('.game-identity-text')?.querySelector('.game-link')?.textContent).toBe(
      game.display_title,
    );
    const filter = screen.getByRole('button', { name: '需处理 (1)' });
    expect(filter.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(filter);
    expect(filter.getAttribute('aria-pressed')).toBe('true');
    const all = within(screen.getByRole('group', { name: '快捷筛选' })).getByRole('button', {
      name: '全部',
    });
    expect(all.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('button', { name: other.display_title })).toBeNull();
    fireEvent.click(all);
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(filter.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: other.display_title })).toBeTruthy();
    fireEvent.click(filter);
    fireEvent.click(filter);
    expect(filter.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(filter);
    expect(screen.queryByRole('button', { name: other.display_title })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: game.display_title }));
    const modal = screen.getByRole('dialog');
    expect(
      (within(modal).getByRole('button', { name: '启动' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(api.play).not.toHaveBeenCalled();
    expect(api.removeGame).not.toHaveBeenCalled();
    expect(api.startScan).not.toHaveBeenCalled();
  });

  it.each(['DIRECT', 'MTOOL'] as const)(
    'rechecks paths after saving a replacement %s launch file instead of retaining a stale missing badge',
    async (mode) => {
      const initial = {
        ...game,
        launch_type: mode,
        mtool_target_exe: 'old.exe',
        mtool_loader: 'loaders/loader.dll',
      };
      const saved =
        mode === 'DIRECT'
          ? { ...initial, main_executable: 'new.exe' }
          : { ...initial, mtool_target_exe: 'new.exe' };
      vi.mocked(api.games).mockResolvedValue([initial]);
      vi.mocked(api.saveGame).mockResolvedValue(saved);
      vi.mocked(api.startLibraryCheck)
        .mockResolvedValueOnce('paths-before')
        .mockResolvedValue('paths-after');
      vi.mocked(api.job).mockImplementation((id) =>
        Promise.resolve({
          ...job,
          id,
          kind: 'paths',
          changes: [],
          next_cursor: 0,
          change_count: 0,
          path_checks: [
            {
              id: game.id,
              install_path: game.install_path,
              state: id === 'paths-before' ? 'missing_launch' : 'available',
              message: '检查结果',
            },
          ],
        }),
      );
      render(<App />);
      await screen.findByText('启动文件缺失');
      fireEvent.click(screen.getByRole('button', { name: game.display_title }));
      const modal = screen.getByRole('dialog');
      showDetailTab('启动配置');
      fireEvent.change(
        within(modal).getByRole('textbox', {
          name: /启动文件（相对游戏目录）/,
        }),
        { target: { value: 'new.exe' } },
      );
      fireEvent.click(within(modal).getByRole('button', { name: '保存资料' }));
      await waitFor(() => expect(api.startLibraryCheck).toHaveBeenCalledTimes(2));
      await waitForEnabledButton('启动', within(modal));
      expect(within(modal).queryByText('启动文件缺失')).toBeNull();
      expect(api.play).not.toHaveBeenCalled();
    },
  );

  it('uses the draft engine and selected EXE for automatic MTool preview and temporary launch', async () => {
    vi.mocked(api.settings).mockResolvedValue({ ...config, mtool_root: 'D:/Tools/MTool' });
    vi.mocked(api.play).mockResolvedValue({ ...game, play_status: 'PLAYING' });
    vi.mocked(api.previewMtoolLaunch).mockImplementation(
      async (_, executable, _loader, _directory, _strategy, engine) => ({
        shared_root: 'D:/Tools/MTool',
        target_exe: executable!,
        architecture: 'x86',
        loader: engine === "Ren'Py" ? 'loaders/PythonHook.dll' : 'loaders/mzHook32.dll',
        runtime: 'MTool.exe',
        working_directory: game.install_path,
      }),
    );
    vi.mocked(api.saveGame).mockResolvedValue({
      ...game,
      engine: "Ren'Py",
      launch_type: 'MTOOL',
      mtool_target_exe: game.main_executable,
    });
    const detail = await openDetail();
    showDetailTab('启动配置');
    fireEvent.change(within(detail).getByRole('combobox', { name: '启动方式' }), {
      target: { value: 'MTOOL' },
    });
    expect(within(detail).getByText('D:/Tools/MTool\\MTool.exe')).toBeTruthy();
    expect(within(detail).queryByRole('textbox', { name: 'MTool target EXE' })).toBeNull();
    const loader = within(detail).getByRole<HTMLSelectElement>('combobox', {
      name: 'MTool loader 选择',
    });
    expect(loader.value).toBe('');
    expect(
      within(loader).getByRole<HTMLOptionElement>('option', {
        name: 'Ren’Py 32 位 · PythonHook.dll',
      }).value,
    ).toBe('loaders/PythonHook.dll');
    expect(
      within(loader).getByRole<HTMLOptionElement>('option', {
        name: 'Ren’Py 64 位 · PythonHook64.dll',
      }).value,
    ).toBe('loaders/PythonHook64.dll');
    await waitFor(() =>
      expect(api.previewMtoolLaunch).toHaveBeenCalledWith(
        game.id,
        game.main_executable,
        null,
        '.',
        'INJECT',
        game.engine,
      ),
    );
    await within(detail).findByText('32 位 · mzHook32.dll', { selector: '[role="status"]' });
    showDetailTab('基础信息');
    fireEvent.change(within(detail).getByRole('combobox', { name: '游戏引擎' }), {
      target: { value: "Ren'Py" },
    });
    showDetailTab('启动配置');
    await within(detail).findByText('32 位 · PythonHook.dll', { selector: '[role="status"]' });
    expect(api.previewMtoolLaunch).toHaveBeenLastCalledWith(
      game.id,
      game.main_executable,
      null,
      '.',
      'INJECT',
      "Ren'Py",
    );
    fireEvent.click(within(detail).getByRole('button', { name: '启动' }));
    await within(detail).findByText('启动请求已发送。');
    expect(api.play).toHaveBeenCalledWith(
      game.id,
      expect.objectContaining({ engine: "Ren'Py", launch_type: 'MTOOL', mtool_loader: null }),
    );
    expect(api.saveGame).not.toHaveBeenCalled();
    await waitForEnabledButton('保存资料', within(detail));
    fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
    await waitFor(() =>
      expect(api.saveGame).toHaveBeenCalledWith(
        expect.objectContaining({
          engine: "Ren'Py",
          launch_type: 'MTOOL',
          main_executable: game.main_executable,
          mtool_target_exe: game.main_executable,
          mtool_loader: null,
          working_directory: '.',
        }),
      ),
    );
  });

  it.each(['save', 'temporary'])(
    'uses the per-game Bakin strategy for %s and hides injection controls',
    async (mode) => {
      vi.mocked(api.previewMtoolLaunch).mockResolvedValue({
        shared_root: 'D:/Shared',
        target_exe: game.main_executable!,
        architecture: 'Unknown',
        loader: '',
        launcher: 'loaders/BakinLauncher.exe',
        mtool_strategy: 'BAKIN',
        runtime: 'MTool.exe',
        working_directory: game.install_path,
      });
      vi.mocked(api.saveGame).mockResolvedValue({
        ...game,
        launch_type: 'MTOOL',
        mtool_strategy: 'BAKIN',
      });
      const detail = await openDetail();
      showDetailTab('启动配置');
      fireEvent.change(within(detail).getByRole('combobox', { name: '启动方式' }), {
        target: { value: 'MTOOL' },
      });
      fireEvent.click(within(detail).getByText('高级启动选项'));
      const directory = within(detail).getByRole('textbox', { name: /工作目录/ });
      fireEvent.change(directory, { target: { value: 'manual-cwd' } });
      const strategy = within(detail).getByRole('combobox', { name: 'MTool 启动策略' });
      fireEvent.change(strategy, { target: { value: 'BAKIN' } });
      expect(directory).toHaveProperty('value', '.');
      fireEvent.change(strategy, { target: { value: 'INJECT' } });
      expect(directory).toHaveProperty('value', 'manual-cwd');
      fireEvent.change(strategy, { target: { value: 'BAKIN' } });
      expect(within(detail).queryByRole('combobox', { name: 'MTool loader 选择' })).toBeNull();
      expect(within(detail).queryByRole('textbox', { name: '启动参数' })).toBeNull();
      await waitFor(() =>
        expect(api.previewMtoolLaunch).toHaveBeenLastCalledWith(
          game.id,
          game.main_executable,
          null,
          '.',
          'BAKIN',
          game.engine,
        ),
      );
      await within(detail).findByText('BakinLauncher.exe · 游戏根目录');
      expect(directory).toHaveProperty('disabled', true);
      if (mode === 'save') {
        fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
        await waitFor(() =>
          expect(api.saveGame).toHaveBeenCalledWith(
            expect.objectContaining({
              mtool_strategy: 'BAKIN',
              launch_type: 'MTOOL',
              working_directory: '.',
            }),
          ),
        );
        expect(api.play).not.toHaveBeenCalled();
      } else {
        fireEvent.click(within(detail).getByRole('button', { name: '启动' }));
        await waitFor(() =>
          expect(api.play).toHaveBeenCalledWith(
            game.id,
            expect.objectContaining({
              mtool_strategy: 'BAKIN',
              launch_type: 'MTOOL',
              working_directory: '.',
            }),
          ),
        );
        expect(api.saveGame).not.toHaveBeenCalled();
      }
    },
  );

  it('opens a separate confirmation popup for unsaved detail edits and Escape retains the draft', async () => {
    const detail = await openDetail();
    fireEvent.change(within(detail).getByRole('textbox', { name: '版本' }), {
      target: { value: 'Unsaved' },
    });
    fireEvent.click(within(detail).getByRole('button', { name: '关闭弹窗' }));
    const popup = screen.getByRole('dialog', { name: '放弃未保存修改？' });
    expect((popup as HTMLDialogElement).open).toBe(true);
    expect(screen.getByRole('dialog', { name: game.display_title })).toBe(detail);
    fireEvent(popup, new Event('cancel', { bubbles: true, cancelable: true }));
    expect(screen.queryByRole('dialog', { name: '放弃未保存修改？' })).toBeNull();
    expect((within(detail).getByRole('textbox', { name: '版本' }) as HTMLInputElement).value).toBe(
      'Unsaved',
    );
    fireEvent.click(within(detail).getByRole('button', { name: '关闭弹窗' }));
    fireEvent.click(
      within(screen.getByRole('dialog', { name: '放弃未保存修改？' })).getByRole('button', {
        name: '放弃并关闭',
      }),
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.saveGame).not.toHaveBeenCalled();
  });

  it('syncs detected MTool defaults for existing records after a completed scan', async () => {
    const changed = {
      ...game,
      tags: [{ id: 'from-folder', name: '全CG' }],
      launch_type: 'MTOOL' as const,
      mtool_target_exe: game.main_executable,
    };
    vi.mocked(api.syncScanMetadata).mockResolvedValue([changed]);
    const completed: JobPage = {
      ...job,
      changes: [{ ...candidate, registered_id: game.id, mtool_detected: true }],
      path_checks: [
        {
          id: game.id,
          install_path: game.install_path,
          state: 'missing_launch',
          message: '旧检查结果',
        },
      ],
    };
    vi.mocked(api.job)
      .mockResolvedValueOnce(completed)
      .mockResolvedValue({
        ...completed,
        path_checks: [
          {
            id: game.id,
            install_path: game.install_path,
            state: 'available',
            message: '目录和启动文件可访问',
          },
        ],
      });
    render(<App />);
    await waitForEnabledButton('扫描目录');
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    openScan();
    await screen.findByText('公共 MTool');
    expect(api.syncScanMetadata).toHaveBeenCalledWith('scan');
    goLibrary();
    expect(within(screen.getByRole('table')).getByText('MTool')).toBeTruthy();
    expect(within(screen.getByRole('table')).getByText('全CG')).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('启动文件缺失')).toBeNull());
    expect(api.job).toHaveBeenLastCalledWith('scan', job.next_cursor);
    expect(api.startLibraryCheck).toHaveBeenCalledTimes(1);
    expect(api.register).not.toHaveBeenCalled();
  });

  it('cancels the unified scan and retains its completed path checks without removing unchecked records', async () => {
    const other = {
      ...game,
      id: 'other',
      display_title: '尚未检查游戏',
      install_path: 'E:/Butter/other',
    };
    vi.mocked(api.games).mockResolvedValue([game, other]);
    vi.mocked(api.startLibraryCheck).mockResolvedValue('');
    let response: JobPage = {
      ...job,
      id: 'scan',
      kind: 'scan',
      status: 'running',
      total: 2,
      processed: 1,
      changes: [],
      next_cursor: 0,
      change_count: 0,
      path_checks: [],
    };
    vi.mocked(api.job).mockImplementation(() => Promise.resolve(response));
    vi.mocked(api.cancel).mockResolvedValue();
    render(<App />);
    await waitForEnabledButton('扫描目录');
    expect(screen.queryByRole('button', { name: '检查目录' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    fireEvent.click(await screen.findByRole('button', { name: '取消任务' }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledWith('scan'));
    response = {
      ...response,
      status: 'cancelled',
      path_checks: [
        {
          id: game.id,
          install_path: game.install_path,
          state: 'missing_launch',
          message: '启动文件不存在',
        },
      ],
    };
    await screen.findByText('启动文件缺失');
    expect(screen.getByRole('button', { name: other.display_title })).toBeTruthy();
    expect(api.removeGame).not.toHaveBeenCalled();
  });

  it('uses completed scan path checks without starting another full library check', async () => {
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      path_checks: [
        {
          id: game.id,
          install_path: game.install_path,
          state: 'missing_launch',
          message: '启动文件不存在',
        },
      ],
    });
    render(<App />);
    await waitForEnabledButton('扫描目录');
    expect(screen.queryByRole('button', { name: '检查目录' })).toBeNull();
    const automaticChecks = vi.mocked(api.startLibraryCheck).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    await screen.findByText('启动文件缺失');
    await waitFor(() => expect(api.syncScanMetadata).toHaveBeenCalledWith('scan'));
    expect(api.startLibraryCheck).toHaveBeenCalledTimes(automaticChecks);
    expect(screen.getByText('完成 · 1 个目录，1 项需处理')).toBeTruthy();
    expect(api.removeGame).not.toHaveBeenCalled();
  });

  it('links a scanned new directory to an explicitly chosen existing identity and clears its import selection', async () => {
    const plan = {
      id: game.id,
      expected_install_path: game.install_path,
      install_path: candidate.install_path,
      main_executable: 'main-v1.2.exe',
      working_directory: '.',
      launch_type: 'DIRECT' as const,
      mtool_target_exe: null,
    };
    const saved = {
      ...game,
      install_path: candidate.install_path,
      main_executable: plan.main_executable,
    };
    vi.mocked(api.previewRelocation).mockResolvedValue(plan);
    vi.mocked(api.relocateGame).mockResolvedValue(saved);
    await scan();
    fireEvent.click(screen.getByRole('button', { name: '关联已有游戏…' }));
    const modal = screen.getByRole('dialog');
    expect(api.previewRelocation).not.toHaveBeenCalled();
    fireEvent.change(within(modal).getByRole('combobox', { name: '已有游戏记录' }), {
      target: { value: game.id },
    });
    await waitForEnabledButton('确认关联目录', within(modal));
    vi.mocked(api.games).mockResolvedValue([saved]);
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      changes: [{ ...candidate, registered_id: game.id }],
    });
    fireEvent.click(within(modal).getByRole('button', { name: '确认关联目录' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await screen.findByText('已入库');
    expect(api.register).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: '加入游戏库' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    goLibrary();
    expect(screen.getByRole('button', { name: game.display_title })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: '主导航' }).textContent).toContain('游戏库1');
  });

  it('requires explicit confirmation to remove only one library record and retains the other game', async () => {
    const other = {
      ...game,
      id: 'other',
      display_title: '保留游戏',
      install_path: 'E:/Butter/other',
    };
    vi.mocked(api.games).mockResolvedValueOnce([game, other]).mockResolvedValue([other]);
    vi.mocked(api.removeGame).mockResolvedValue();
    const modal = await openDetail();
    showDetailTab('记录与管理');
    fireEvent.click(within(modal).getByRole('button', { name: '从库中移除' }));
    const confirmation = screen.getByRole('dialog', { name: `从库中移除：${game.display_title}` });
    expect(api.removeGame).not.toHaveBeenCalled();
    expect(within(confirmation).getByText(/游戏与存档文件保留/)).toBeTruthy();
    expect(confirmation.classList.contains('modal-maintenance')).toBe(true);
    const cancel = within(confirmation).getByRole('button', { name: '取消移除' });
    expect(cancel.closest('.modal-footer')).toBeTruthy();
    fireEvent(confirmation, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog', { name: `从库中移除：${game.display_title}` })).toBeNull();
    expect(screen.getByRole('dialog', { name: game.display_title })).toBe(modal);
    expect(api.removeGame).not.toHaveBeenCalled();
    fireEvent.click(within(modal).getByRole('button', { name: '从库中移除' }));
    const reopened = screen.getByRole('dialog', { name: `从库中移除：${game.display_title}` });
    vi.mocked(api.removeGame).mockRejectedValueOnce('当前任务尚未完成');
    fireEvent.click(within(reopened).getByRole('button', { name: '确认移除记录' }));
    await within(reopened).findByRole('alert');
    expect(screen.getByRole('dialog', { name: `从库中移除：${game.display_title}` })).toBe(
      reopened,
    );
    fireEvent.click(within(reopened).getByRole('button', { name: '确认移除记录' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.removeGame).toHaveBeenCalledWith(game.id);
    expect(screen.queryByRole('button', { name: game.display_title })).toBeNull();
    expect(screen.getByRole('button', { name: other.display_title })).toBeTruthy();
  });

  it('shows folder failures in a modal and removes only the explicitly selected record, keeping failures retryable', async () => {
    const other = {
      ...game,
      id: 'other',
      display_title: '保留游戏',
      install_path: 'E:/Butter/other',
    };
    vi.mocked(api.games).mockResolvedValue([game, other]);
    vi.mocked(api.removeGame)
      .mockRejectedValueOnce(new Error('请先结束当前任务'))
      .mockResolvedValue();
    const detail = await openDetail();
    fireEvent.click(within(detail).getByRole('button', { name: '打开目录' }));
    await waitFor(() => expect(api.openFolder).toHaveBeenCalledWith(game.id));
    expect(screen.queryByRole('dialog', { name: '无法打开游戏目录' })).toBeNull();
    await waitForEnabledButton('打开目录', within(detail));
    vi.mocked(api.openFolder).mockRejectedValue(
      '文件操作失败：The system cannot find the file specified. (os error 2)',
    );
    fireEvent.click(within(detail).getByRole('button', { name: '打开目录' }));
    let errorDialog = await screen.findByRole('dialog', { name: '无法打开游戏目录' });
    expect(within(errorDialog).getByText(game.install_path)).toBeTruthy();
    expect(within(errorDialog).getByText(/游戏与存档文件保留/)).toBeTruthy();
    expect(detail.querySelector('.detail-feedback')?.textContent).not.toContain('os error');
    expect(api.removeGame).not.toHaveBeenCalled();
    fireEvent.click(within(errorDialog).getByRole('button', { name: '返回详情' }));
    expect(screen.queryByRole('dialog', { name: '无法打开游戏目录' })).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: '打开目录' }));
    errorDialog = await screen.findByRole('dialog', { name: '无法打开游戏目录' });
    fireEvent.click(within(errorDialog).getByRole('button', { name: '从库中移除' }));
    expect((await within(errorDialog).findByRole('alert')).textContent).toContain(
      '请先结束当前任务',
    );
    expect(screen.getByRole('dialog', { name: game.display_title })).toBeTruthy();
    await waitForEnabledButton('从库中移除', within(errorDialog));
    vi.mocked(api.games).mockResolvedValue([other]);
    fireEvent.click(within(errorDialog).getByRole('button', { name: '从库中移除' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.removeGame).toHaveBeenCalledWith(game.id);
    expect(screen.queryByRole('button', { name: game.display_title })).toBeNull();
    expect(screen.getByRole('button', { name: other.display_title })).toBeTruthy();
  });

  it('preserves unsaved detail edits and disables removing from the folder error modal', async () => {
    vi.mocked(api.openFolder).mockRejectedValue('文件操作失败：Access is denied. (os error 5)');
    const detail = await openDetail();
    fireEvent.change(within(detail).getByLabelText('显示名称'), {
      target: { value: '未保存名称' },
    });
    fireEvent.click(within(detail).getByRole('button', { name: '打开目录' }));
    const errorDialog = await screen.findByRole('dialog', { name: '无法打开游戏目录' });
    const remove = within(errorDialog).getByRole('button', {
      name: '从库中移除',
    }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    fireEvent.click(remove);
    expect(api.removeGame).not.toHaveBeenCalled();
    fireEvent.click(within(errorDialog).getByRole('button', { name: '返回详情' }));
    expect((within(detail).getByLabelText('显示名称') as HTMLInputElement).value).toBe(
      '未保存名称',
    );
  });

  it('previews relocation before committing and keeps identity and metadata in the existing detail', async () => {
    const path = 'E:/Butter/改名游戏';
    const plan = {
      id: game.id,
      expected_install_path: game.install_path,
      install_path: path,
      main_executable: game.main_executable,
      working_directory: '.',
      launch_type: 'MTOOL' as const,
      mtool_target_exe: null,
      external_player: null,
    };
    const original = { ...game, launch_type: plan.launch_type };
    const saved = { ...original, install_path: path };
    vi.mocked(api.games).mockResolvedValueOnce([original]).mockResolvedValue([saved]);
    vi.mocked(api.chooseDirectory).mockResolvedValue(path);
    vi.mocked(api.previewRelocation).mockResolvedValue(plan);
    vi.mocked(api.relocateGame).mockResolvedValue(saved);
    const modal = await openDetail();
    showDetailTab('记录与管理');
    fireEvent.click(within(modal).getByRole('button', { name: '关联新目录' }));
    await waitForEnabledButton('确认关联目录', within(modal));
    expect(api.previewRelocation).toHaveBeenCalledWith(game.id, path);
    expect(api.relocateGame).not.toHaveBeenCalled();
    const file = within(modal).getByRole('textbox', { name: /新目录启动文件/ });
    const work = within(modal).getByRole('textbox', { name: '启动工作目录' }) as HTMLInputElement;
    fireEvent.change(file, { target: { value: '手动/My ' } });
    fireEvent.change(file, { target: { value: (file as HTMLInputElement).value + 'Game.exe' } });
    fireEvent.blur(file);
    expect(within(modal).getByLabelText('新目录 MTool target EXE')).toHaveProperty(
      'value',
      '手动/My Game.exe',
    );
    expect(work.value).toBe('手动');
    vi.mocked(api.chooseLaunchFile).mockResolvedValue('包装/Game.exe');
    fireEvent.click(within(modal).getByRole('button', { name: '浏览启动文件…' }));
    await waitFor(() => expect(work.value).toBe('包装'));
    await waitForEnabledButton('确认关联目录', within(modal));
    fireEvent.click(within(modal).getByRole('button', { name: '确认关联目录' }));
    await within(modal).findByText('已关联新目录，原有游戏资料保留。');
    expect(api.relocateGame).toHaveBeenCalledWith({
      ...plan,
      main_executable: '包装/Game.exe',
      mtool_target_exe: '包装/Game.exe',
      working_directory: '包装',
    });
    expect(screen.getByRole('dialog')).toBe(modal);
    showDetailTab('基础信息');
    expect((within(modal).getByRole('textbox', { name: '版本' }) as HTMLInputElement).value).toBe(
      game.current_version,
    );
    expect(within(modal).getByText(path)).toBeTruthy();
  });

  it('uses saved MTool configuration, reports validation and disables launch while edits are unsaved', async () => {
    vi.mocked(api.settings).mockResolvedValue({ ...config, mtool_root: 'D:/Tools/MTool' });
    vi.mocked(api.checkMtool).mockResolvedValue([
      {
        label: 'MTool 主程序',
        path: 'D:/Tools/MTool/MTool.exe',
        available: true,
        message: '文件可访问',
      },
    ]);
    vi.mocked(api.runMtool).mockResolvedValue();
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: 'MTool',
      }),
    );
    const page = screen.getByRole('region', { name: 'MTool页面' });
    fireEvent.click(within(page).getByRole('button', { name: '验证 MTool 文件' }));
    await within(page).findByText('MTool 主程序 · 可访问');
    fireEvent.click(within(page).getByRole('button', { name: '运行 MTool' }));
    await within(page).findByText('MTool 启动请求已发送。');
    expect(api.runMtool).toHaveBeenCalledTimes(1);
    expect(api.play).not.toHaveBeenCalled();
    fireEvent.change(within(page).getByRole('textbox', { name: /Shared MTool Root/ }), {
      target: { value: 'D:/Unsaved' },
    });
    expect(
      (within(page).getByRole('button', { name: '运行 MTool' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (within(page).getByRole('button', { name: '验证 MTool 文件' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('reports MTool launch errors without claiming the tool started', async () => {
    vi.mocked(api.settings).mockResolvedValue({ ...config, mtool_root: 'D:/Tools/MTool' });
    vi.mocked(api.runMtool).mockRejectedValue(new Error('MTool.exe 不存在'));
    render(<App />);
    await screen.findByRole('button', { name: game.display_title });
    fireEvent.click(
      within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
        name: 'MTool',
      }),
    );
    const page = screen.getByRole('region', { name: 'MTool页面' });
    fireEvent.click(within(page).getByRole('button', { name: '运行 MTool' }));
    await within(page).findByText(/MTool.exe 不存在/);
    expect(within(page).queryByText('MTool 启动请求已发送。')).toBeNull();
  });

  it('allows cancellation while preview is hidden and retains already completed results', async () => {
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      status: 'running',
      total: 10,
      processed: 1,
      active: { 'E:/Butter/慢游戏': 'E:/Butter/慢游戏/包装' },
    });
    vi.mocked(api.cancel).mockResolvedValue();
    render(<App />);
    await waitForEnabledButton('扫描目录');
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    openScan();
    await screen.findByText('启动文件：main-v1.2.exe');
    goLibrary();
    fireEvent.click(screen.getByRole('button', { name: '取消任务' }));
    await waitFor(() => expect(api.cancel).toHaveBeenCalledWith('scan'));
    vi.mocked(api.job).mockResolvedValue({
      ...job,
      status: 'cancelled',
      changes: [],
      next_cursor: 1,
    });
    await screen.findByText('已取消 · 已完成的结果保留');
    openScan();
    expect(screen.getByText('启动文件：main-v1.2.exe')).toBeTruthy();
    expect(api.startScan).toHaveBeenCalledTimes(1);
  });
});

describe('scan synchronization races', () => {
  async function pendingScan() {
    let finish!: (games: Game[]) => void;
    vi.mocked(api.syncScanMetadata).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<App />);
    await waitForEnabledButton('扫描目录');
    fireEvent.click(screen.getByRole('button', { name: '扫描目录' }));
    await waitFor(() => expect(api.syncScanMetadata).toHaveBeenCalledOnce());
    goLibrary();
    fireEvent.click(screen.getByRole('button', { name: game.display_title }));
    return {
      detail: screen.getByRole('dialog', { name: game.display_title }),
      finish,
    };
  }

  it('submits corrected defaults from an open detail while keeping an unsaved name', async () => {
    vi.mocked(api.saveGame).mockImplementation(async (edit) => ({
      ...game,
      ...edit,
      tags: edit.tags ?? [],
      launch_arguments: edit.launch_arguments ?? '',
      mtool_strategy: edit.mtool_strategy ?? 'INJECT',
    }));
    const { detail, finish } = await pendingScan();
    fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
      target: { value: 'My draft' },
    });
    await act(async () => {
      finish([
        {
          ...game,
          engine: 'RPG Developer Bakin',
          launch_type: 'MTOOL',
          mtool_strategy: 'BAKIN',
          mtool_target_exe: game.main_executable,
        },
      ]);
    });
    expect(
      (within(detail).getByRole('combobox', { name: '游戏引擎' }) as HTMLSelectElement).value,
    ).toBe('RPG Developer Bakin');
    fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
    await waitFor(() => expect(api.saveGame).toHaveBeenCalledOnce());
    expect(vi.mocked(api.saveGame).mock.calls[0][0]).toMatchObject({
      display_title: 'My draft',
      engine: 'RPG Developer Bakin',
      launch_type: 'MTOOL',
      mtool_strategy: 'BAKIN',
    });
  });

  it('keeps a saved title when an older scan response arrives afterwards', async () => {
    vi.mocked(api.saveGame).mockResolvedValue({ ...game, display_title: 'Saved name' });
    const { detail, finish } = await pendingScan();
    fireEvent.change(within(detail).getByRole('textbox', { name: '显示名称' }), {
      target: { value: 'Saved name' },
    });
    fireEvent.click(within(detail).getByRole('button', { name: '保存资料' }));
    await screen.findByRole('dialog', { name: 'Saved name' });
    expect(vi.mocked(api.saveGame).mock.calls[0][0].baseline).toMatchObject({
      id: game.id,
      engine: game.engine,
      display_title: game.display_title,
    });
    await act(async () => {
      finish([{ ...game, engine: 'Unity' }]);
    });
    expect(screen.getByRole('dialog', { name: 'Saved name' })).toBeTruthy();
    expect((screen.getByRole('textbox', { name: '显示名称' }) as HTMLInputElement).value).toBe(
      'Saved name',
    );
  });
});

describe('library sorting', () => {
  it('preserves legacy priority and remembers each group order when toggling or reopening', async () => {
    const library = [
      makeGame({
        id: 'a',
        display_title: 'Game A',
        play_status: 'PLAYING',
        created_at: '2026-11-01',
        last_launched_at: '2026-11-06',
      }),
      makeGame({
        id: 'b',
        display_title: 'Game B',
        play_status: 'UNPLAYED',
        created_at: '2026-11-04',
      }),
      makeGame({
        id: 'c',
        display_title: 'Game C',
        play_status: 'PLAYING',
        created_at: '2026-11-03',
        last_launched_at: '2026-11-05',
      }),
      makeGame({
        id: 'd',
        display_title: 'Game D',
        play_status: 'COMPLETED',
        created_at: '2026-11-02',
      }),
    ];
    vi.mocked(api.games).mockResolvedValue(library);
    localStorage.setItem('butter-manager.sort.library.priority', 'playing');
    const gamesInOrder = (view = '游戏列表') =>
      Array.from(
        screen.getByLabelText(view).querySelectorAll<HTMLElement>('[data-library-game]'),
        (item) => item.dataset.libraryGame,
      );
    const priority = () =>
      screen.getByRole<HTMLSelectElement>('combobox', { name: '正在玩优先排序' });
    const sortOrder = () => screen.getByRole<HTMLSelectElement>('combobox', { name: '游戏排序' });
    const { unmount } = render(<App />);
    await screen.findByRole('button', { name: 'Game A' });
    expect(priority().value).toBe('follow');
    fireEvent.change(sortOrder(), { target: { value: 'added-desc' } });
    expect(gamesInOrder()).toEqual(['c', 'a', 'b', 'd']);
    fireEvent.change(priority(), { target: { value: 'played-desc' } });
    expect(gamesInOrder()).toEqual(['a', 'c', 'b', 'd']);
    fireEvent.change(sortOrder(), { target: { value: 'name-desc' } });
    expect(gamesInOrder()).toEqual(['a', 'c', 'd', 'b']);
    unmount();

    render(<App />);
    await screen.findByRole('button', { name: 'Game A' });
    expect(priority().value).toBe('played-desc');
    expect(sortOrder().value).toBe('name-desc');
    fireEvent.change(priority(), { target: { value: 'none' } });
    expect(gamesInOrder()).toEqual(['d', 'c', 'b', 'a']);
    fireEvent.change(priority(), { target: { value: 'restore' } });
    expect(priority().value).toBe('played-desc');
    expect(gamesInOrder()).toEqual(['a', 'c', 'd', 'b']);
    fireEvent.click(screen.getByRole('button', { name: '卡片视图' }));
    expect(gamesInOrder('游戏卡片')).toEqual(['a', 'c', 'd', 'b']);
  });

  it.each(['list', 'grid'] as const)(
    'keeps the %s viewport and surviving nodes during reordering',
    async (layout) => {
      mockLibraryViewport();
      const library = Array.from({ length: 80 }, (_, index) =>
        makeGame({
          id: `game-${index}`,
          display_title: `Game ${index}`,
          last_launched_at: new Date(1700000000000 - index * 1000).toISOString(),
        }),
      );
      vi.mocked(api.games).mockResolvedValue(library);
      let finish!: (game: Game) => void;
      vi.mocked(api.play).mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      localStorage.setItem('butter-manager.sort.library', 'played-desc');
      localStorage.setItem('butter-manager.view.library', layout);
      render(<App />);
      await screen.findByRole('button', { name: '启动 Game 5' });
      const viewport = screen.getByLabelText('游戏列表');
      viewport.scrollTop = 73;
      fireEvent.scroll(viewport);
      const survivor = viewport.querySelector('[data-library-game="game-4"]');
      const first = () =>
        viewport.querySelector<HTMLElement>('[data-library-game]')?.dataset.libraryGame;
      expect(first()).toBe('game-0');
      fireEvent.click(screen.getByRole('button', { name: '启动 Game 5' }));
      expect(first()).toBe('game-0');
      await act(async () => {
        finish({
          ...library[5],
          last_launched_at: '2026-11-03T12:00:00Z',
          play_status: 'PLAYING',
        });
      });
      await waitFor(() => expect(first()).toBe('game-5'));
      expect(viewport.scrollTop).toBe(73);
      expect(viewport.querySelector('[data-library-game="game-4"]')).toBe(survivor);
    },
  );
});

it('refreshes the affected path after a rollback replaces a missing launch file', async () => {
  vi.mocked(api.games)
    .mockResolvedValueOnce([game])
    .mockResolvedValue([{ ...game, display_title: 'Recovered', main_executable: 'new.exe' }]);
  vi.mocked(api.startLibraryCheck).mockResolvedValueOnce('paths').mockResolvedValue('recheck');
  vi.mocked(api.job).mockImplementation(async (id) =>
    id === 'rollback'
      ? makeJob({ id, kind: 'import_rollback', registered_ids: [game.id] })
      : makeJob({
          id,
          kind: 'paths',
          path_checks: [
            {
              id: game.id,
              install_path: game.install_path,
              state: id === 'paths' ? 'missing_launch' : 'available',
              message: 'original',
            },
          ],
        }),
  );
  vi.mocked(api.importPlans).mockResolvedValue([
    {
      id: 'plan',
      status: 'completed',
      root: config.game_root,
      items: [
        {
          state: 'completed',
          registered_id: game.id,
          bytes: 1,
          files: 1,
          target: game.install_path,
          blockers: [],
          cross_volume: false,
          error: null,
          selection: {
            existing_id: game.id,
            title: 'Updated',
            target_name: 'Updated',
            source: 'D:/Incoming',
            engine: 'Unity',
            executable: 'old.exe',
            version: game.current_version,
            mtool: false,
          },
          update: {
            old_version: 'v1',
            required_bytes: 0,
            quarantine: '',
            saves: [],
            rollback_available: true,
          },
        },
      ],
    },
  ]);
  vi.mocked(api.rollbackVersion).mockResolvedValue('rollback');
  render(<App />);
  await screen.findByText('启动文件缺失');
  fireEvent.click(
    within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', {
      name: /导入/,
    }),
  );
  fireEvent.click(await screen.findByRole('tab', { name: '导入记录 (1)' }));
  for (const name of ['详情', '回退旧版本', '确认回退'])
    fireEvent.click(await screen.findByRole('button', { name }));
  await waitFor(() => expect(api.startLibraryCheck).toHaveBeenLastCalledWith([game.id]));
  goLibrary();
  await waitForEnabledButton('启动 Recovered');
  expect(screen.queryByText('启动文件缺失')).toBeNull();
});

it('edits mixed batch tags, preserves choices on failure and applies only explicit changes', async () => {
  const tag = { id: 'a', name: '全CG' };
  const other = makeGame({ id: 'other', display_title: 'Other' });
  const games = [{ ...game, tags: [tag] }, other];
  vi.mocked(api.games).mockResolvedValue(games);
  vi.mocked(api.libraryTags).mockResolvedValue([tag]);
  vi.mocked(api.editGameTags)
    .mockRejectedValueOnce(new Error('超过上限'))
    .mockResolvedValue(games.map((g) => ({ ...g, tags: [{ id: 'new', name: '剧情' }] })));
  render(<App />);
  await screen.findByRole('button', { name: game.display_title });
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  click('批量选择');
  fireEvent.click(screen.getByRole('checkbox', { name: '全选当前筛选结果' }));
  click('批量编辑标签');
  const modal = within(screen.getByRole('dialog', { name: '批量编辑标签' }));
  const checkbox = modal.getByRole('checkbox', { name: '全CG' });
  expect(checkbox).toHaveProperty('indeterminate', true);
  fireEvent.click(checkbox);
  expect(checkbox).toHaveProperty('checked', true);
  fireEvent.click(checkbox);
  expect(checkbox).toHaveProperty('checked', false);
  fireEvent.change(modal.getByLabelText('搜索或新建标签'), { target: { value: '剧情' } });
  click('新建并选中');
  click('应用');
  await modal.findByText('Error: 超过上限');
  expect(api.editGameTags).toHaveBeenCalledWith(
    expect.arrayContaining([game.id, other.id]),
    [{ id: '', name: '剧情' }],
    ['a'],
  );
  click('应用');
  await screen.findByText('已选 0 个');
  expect(screen.queryByRole('dialog', { name: '批量编辑标签' })).toBeNull();
  expect(screen.getAllByText('剧情')).toHaveLength(2);
});
