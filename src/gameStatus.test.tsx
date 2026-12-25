import { supportedEngines, engineLabel } from './engines';
import React from 'react';
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  EngineQuickFilters,
  engineQuickGroups,
  LibraryFilters,
  emptyFilters,
  matchesFilters,
} from './gameStatus';
import { useLibraryLayout, useSavedSort } from './preferences';

import { makeGame } from './testing/fixtures';
const statusGame = makeGame({ id: 'g', engine: 'Unity', install_path: 'D:/Games/Game' });
describe('library status and preferences', () => {
  it('combines favorites and all selected tag IDs with existing engine, mode and play filters', () => {
    const game = {
      ...statusGame,
      favorite: true,
      tags: [
        { id: 'a', name: '汉化' },
        { id: 'b', name: '剧情向' },
      ],
    };
    const filters = {
      ...emptyFilters(),
      favoritesOnly: true,
      tags: ['a', 'b'],
      engines: ['Unity'],
      statuses: ['UNPLAYED' as const],
    };
    expect(matchesFilters(game, filters)).toBe(true);
    expect(matchesFilters({ ...game, favorite: false }, filters)).toBe(false);
    expect(matchesFilters({ ...game, tags: game.tags.slice(0, 1) }, filters)).toBe(false);
    expect(matchesFilters({ ...game, engine: 'Godot' }, filters)).toBe(false);
    expect(matchesFilters({ ...game, play_status: 'COMPLETED' }, filters)).toBe(false);
    expect(matchesFilters({ ...game, tags: [], favorite: false }, emptyFilters())).toBe(true);
  });
  it('ranks five engine types by total counts, keeping all remaining types and Unknown in Other', () => {
    const games = [
      'Unity',
      'Unity',
      "Ren'Py",
      'HTML',
      'Godot',
      'QSP',
      'KiriKiri',
      'RPG Maker MV',
      'RPG Maker MZ',
      ...Array<string>(8).fill('Unknown'),
    ].map((engine, index) => ({ ...statusGame, id: String(index), engine }));
    const { popular, otherCount } = engineQuickGroups(games);
    expect(popular[0]).toEqual({ engine: 'Unity', count: 2 });
    expect(popular).toHaveLength(5);
    expect(popular.some((group) => group.engine === 'Unknown')).toBe(false);
    expect(otherCount).toBe(11);
    expect(engineQuickGroups([...games].reverse())).toEqual({ popular, otherCount });
    const onChange = vi.fn();
    const { rerender } = render(
      <EngineQuickFilters games={games} engines={[]} other={false} onChange={onChange} />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons[0].textContent).toBe('Unity');
    expect(buttons).toHaveLength(6);
    expect(buttons.at(-1)?.textContent).toBe('其他');
    fireEvent.click(buttons.at(-1)!);
    expect(onChange).toHaveBeenLastCalledWith(
      [...new Set(games.map((g) => g.engine))].filter(
        (engine) => !popular.some((p) => p.engine === engine),
      ),
      true,
    );
    const changed = [
      ...games,
      ...Array.from({ length: 4 }, (_, index) => ({
        ...statusGame,
        id: `new-${index}`,
        engine: 'QSP',
      })),
    ];
    rerender(<EngineQuickFilters games={changed} engines={[]} other={true} onChange={onChange} />);
    expect(screen.getAllByRole('button')[0].textContent).toBe('QSP');
    expect(screen.getAllByRole('button').at(-1)?.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'QSP' }));
    expect(onChange).toHaveBeenLastCalledWith(['QSP'], false);
    rerender(
      <EngineQuickFilters games={changed} engines={['QSP']} other={false} onChange={onChange} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'QSP' }));
    expect(onChange).toHaveBeenLastCalledWith([], false);
  });
  it('keeps an empty Other capsule last and does not mark a multi-engine filter as a single selection', () => {
    render(
      <EngineQuickFilters
        games={[statusGame]}
        engines={['Unity', 'QSP']}
        other={false}
        onChange={vi.fn()}
      />,
    );
    expect(
      screen.getAllByRole('button').map((button) => button.getAttribute('aria-pressed')),
    ).toEqual(['false', 'false']);
    expect((screen.getByRole('button', { name: '其他' }) as HTMLButtonElement).disabled).toBe(true);
    expect(engineQuickGroups([])).toEqual({ popular: [], otherCount: 0 });
  });
  it('combines groups with AND and alternatives within each group with OR', () => {
    const filters = {
      statuses: ['PLAYING', 'COMPLETED'] as const,
      engines: ['Unity', 'QSP'],
      modes: ['MTool'],
    };
    expect(
      matchesFilters(
        { ...statusGame, play_status: 'PLAYING', launch_type: 'MTOOL' },
        { ...filters, statuses: [...filters.statuses] },
      ),
    ).toBe(true);
    expect(
      matchesFilters(
        { ...statusGame, play_status: 'COMPLETED', launch_type: 'MTOOL' },
        { ...filters, statuses: [...filters.statuses] },
      ),
    ).toBe(true);
    expect(
      matchesFilters(
        { ...statusGame, play_status: 'PLAYING' },
        { ...filters, statuses: [...filters.statuses] },
      ),
    ).toBe(false);
    expect(
      matchesFilters(
        { ...statusGame, play_status: 'PLAYING', engine: 'HTML', launch_type: 'MTOOL' },
        { ...filters, statuses: [...filters.statuses] },
      ),
    ).toBe(false);
  });
  it('shows active filters and clears them without changing anything else', () => {
    const { result } = renderHook(() => {
      const [value, setValue] = React.useState(emptyFilters);
      return { value, setValue };
    });
    const { rerender } = render(
      <LibraryFilters
        games={[
          statusGame,
          { ...statusGame, id: 'unknown', engine: 'Unknown' },
          { ...statusGame, id: 'kiri', engine: 'KiriKiri' },
          { ...statusGame, id: 'wolf', engine: 'WOLF RPG Editor' },
        ]}
        value={result.current.value}
        onChange={result.current.setValue}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    const dialog = screen.getByRole('dialog', { name: '筛选游戏' });
    const engines = within(within(dialog).getByRole('group', { name: '游戏引擎' })).getAllByRole(
      'checkbox',
    );
    expect(new Set(engines.map((input) => input.closest('label')?.textContent))).toEqual(
      new Set(supportedEngines.map(engineLabel)),
    );
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '正在玩' }));
    expect(result.current.value).toEqual(emptyFilters());
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    rerender(
      <LibraryFilters
        games={[statusGame]}
        value={result.current.value}
        onChange={result.current.setValue}
      />,
    );
    expect(screen.getByRole('button', { name: '筛选 (1)' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: '筛选 (1)' }));
    const reopened = screen.getByRole('dialog', { name: '筛选游戏' });
    expect(
      (within(reopened).getByRole('checkbox', { name: '正在玩' }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(within(reopened).getByRole('button', { name: '清空筛选' }));
    expect(result.current.value.statuses).toEqual(['PLAYING']);
    fireEvent.click(within(reopened).getByRole('button', { name: '完成' }));
    expect(result.current.value).toEqual(emptyFilters());
  });
  it.each(['取消', '关闭弹窗', 'Escape'])(
    'discards draft changes with %s and restores applied filters when reopened',
    (action) => {
      const onChange = vi.fn();
      const value = { statuses: ['COMPLETED' as const], engines: ['Unity'], modes: [] };
      render(<LibraryFilters games={[statusGame]} value={value} onChange={onChange} />);
      fireEvent.click(screen.getByRole('button', { name: '筛选 (2)' }));
      const dialog = screen.getByRole('dialog', { name: '筛选游戏' });
      fireEvent.click(within(dialog).getByRole('button', { name: '清空筛选' }));
      fireEvent.click(within(dialog).getByRole('checkbox', { name: '正在玩' }));
      if (action === 'Escape')
        fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }));
      else fireEvent.click(within(dialog).getByRole('button', { name: action }));
      expect(onChange).not.toHaveBeenCalled();
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '筛选 (2)' }));
      const reopened = screen.getByRole('dialog', { name: '筛选游戏' });
      expect(
        (within(reopened).getByRole('checkbox', { name: '已通关' }) as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        (within(reopened).getByRole('checkbox', { name: 'Unity' }) as HTMLInputElement).checked,
      ).toBe(true);
      expect(
        (within(reopened).getByRole('checkbox', { name: '正在玩' }) as HTMLInputElement).checked,
      ).toBe(false);
    },
  );
  it('combines the styled favorite and Bakin filters with tags while preserving custom engine choices', () => {
    const onChange = vi.fn();
    const tags = Array.from({ length: 40 }, (_, i) => ({ id: `tag-${i}`, name: `标签 ${i}` }));
    render(
      <LibraryFilters
        games={[statusGame, { ...statusGame, id: 'custom', engine: 'Custom Runtime' }]}
        value={emptyFilters()}
        onChange={onChange}
        tags={tags}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '筛选' }));
    const dialog = screen.getByRole('dialog', { name: '筛选游戏' });
    const body = within(dialog).getByRole('region', { name: '筛选内容' });
    expect(within(body).getByRole('checkbox', { name: 'Custom Runtime' })).toBeTruthy();
    const favorite = within(body).getByRole('checkbox', { name: '只看收藏' });
    const bakin = within(body).getByRole('checkbox', { name: 'Bakin' });
    expect(favorite.closest('label')?.classList.contains('filter-option')).toBe(true);
    expect(bakin.closest('label')?.title).toBe('RPG Developer Bakin');
    fireEvent.click(favorite);
    expect(favorite.closest('label')?.classList.contains('selected')).toBe(true);
    fireEvent.click(bakin);
    fireEvent.click(within(body).getByRole('checkbox', { name: '标签 39' }));
    const done = within(dialog).getByRole('button', { name: '完成' });
    expect(body.contains(done)).toBe(false);
    fireEvent.click(done);
    const filters = onChange.mock.calls[0][0];
    expect(filters).toEqual({
      ...emptyFilters(),
      favoritesOnly: true,
      engines: ['RPG Developer Bakin'],
      tags: ['tag-39'],
    });
    expect(
      matchesFilters(
        { ...statusGame, engine: 'RPG Developer Bakin', favorite: true, tags: [tags[39]] },
        filters,
      ),
    ).toBe(true);
    expect(
      matchesFilters(
        { ...statusGame, engine: 'RPG Developer Bakin', favorite: false, tags: [tags[39]] },
        filters,
      ),
    ).toBe(false);
  });
  it('uses the Bakin label and appearance in quick filters', () => {
    const onChange = vi.fn();
    render(
      <EngineQuickFilters
        games={[{ ...statusGame, engine: 'RPG Developer Bakin' }]}
        engines={[]}
        other={false}
        onChange={onChange}
      />,
    );
    const button = screen.getByRole('button', { name: 'Bakin' });
    expect(button.classList.contains('tone-bakin')).toBe(true);
    fireEvent.click(button);
    expect(onChange).toHaveBeenCalledWith(['RPG Developer Bakin'], false);
  });
  it('restores each module sort independently and rejects unknown saved values', () => {
    const allowed = ['name-asc', 'name-desc'] as const;
    const hook = renderHook(() => useSavedSort('library', 'name-asc', allowed));
    act(() => hook.result.current[1]('name-desc'));
    hook.unmount();
    expect(renderHook(() => useSavedSort('library', 'name-asc', allowed)).result.current[0]).toBe(
      'name-desc',
    );
    expect(renderHook(() => useSavedSort('scan', 'name-asc', allowed)).result.current[0]).toBe(
      'name-asc',
    );
    localStorage.setItem('butter-manager.sort.scan', 'invalid');
    expect(renderHook(() => useSavedSort('scan', 'name-asc', allowed)).result.current[0]).toBe(
      'name-asc',
    );
  });
  it('remembers library layout across restarts and falls back for invalid storage', () => {
    const hook = renderHook(useLibraryLayout);
    expect(hook.result.current[0]).toBe('list');
    act(() => hook.result.current[1]('grid'));
    hook.unmount();
    const reopened = renderHook(useLibraryLayout);
    expect(reopened.result.current[0]).toBe('grid');
    act(() => reopened.result.current[1]('list'));
    reopened.unmount();
    expect(renderHook(useLibraryLayout).result.current[0]).toBe('list');
    localStorage.setItem('butter-manager.view.library', 'invalid');
    expect(renderHook(useLibraryLayout).result.current[0]).toBe('list');
  });
});

it('searches tags, excludes independently and resets conflicting selections', () => {
  const tags = [
    { id: 'a', name: '全CG' },
    { id: 'b', name: '机翻' },
    { id: 'c', name: '官中' },
  ];
  const onChange = vi.fn();
  const g = makeGame({ tags: [tags[0]], auto_tag_ids: ['a'] });
  render(<LibraryFilters games={[g]} tags={tags} value={emptyFilters()} onChange={onChange} />);
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  click('筛选');
  click('匹配任一');
  const query = screen.getByLabelText('搜索标签');
  fireEvent.change(query, { target: { value: 'cg' } });
  expect(screen.queryByLabelText('官中')).toBeNull();
  expect(screen.getByText('全CG').dataset.tone).toBe('cg');
  fireEvent.click(screen.getByLabelText('全CG'));
  fireEvent.change(query, { target: { value: '' } });
  fireEvent.click(screen.getByLabelText('官中'));
  fireEvent.click(screen.getByLabelText('机翻'));
  click('排除 机翻');
  expect(screen.getByLabelText('机翻')).toHaveProperty('checked', false);
  click('完成');
  const filters = onChange.mock.calls[0][0];
  expect(matchesFilters(g, filters)).toBe(true);
  expect(matchesFilters({ ...g, tags }, filters)).toBe(false);
  expect(matchesFilters(statusGame, filters)).toBe(false);
  click('筛选');
  click('无标签');
  click('完成');
  expect(matchesFilters(statusGame, onChange.mock.calls[1][0])).toBe(true);
  expect(matchesFilters(g, onChange.mock.calls[1][0])).toBe(false);
});
