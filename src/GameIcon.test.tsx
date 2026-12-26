import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { GameMark, GameIconButton, clearGameIcons } from './GameIcon';
import { makeGame } from './testing/fixtures';

vi.mock('./api', () => ({
  api: { gameIcon: vi.fn(), chooseGameIcon: vi.fn(), saveGameIcon: vi.fn() },
}));
const auto = { source: 'exe' as const, url: 'data:image/png;base64,AAAA' };
const custom = { source: 'custom' as const, url: 'data:image/png;base64,BBBB' };
let notify: IntersectionObserverCallback;
beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: IntersectionObserverCallback) {
        notify = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.mocked(api.gameIcon).mockResolvedValue(auto);
});
afterEach(() => {
  clearGameIcons();
  vi.clearAllMocks();
});

function visible(elements: Element[], isIntersecting = true) {
  act(() =>
    notify(
      elements.map((target) => ({ target, isIntersecting }) as IntersectionObserverEntry),
      {} as IntersectionObserver,
    ),
  );
}
it('loads only visible games, shares requests and skips queued rows scrolled out of view', async () => {
  const { container } = render(
    <>
      {['one', 'one', 'two', 'three', 'four'].map((id, index) => (
        <GameMark key={index} game={makeGame({ id })} />
      ))}
    </>,
  );
  const marks = Array.from(container.querySelectorAll('.game-mark'));
  expect(api.gameIcon).not.toHaveBeenCalled();
  visible(marks.slice(0, 4));
  visible([marks[3]], false);
  await waitFor(() => expect(container.querySelectorAll('img')).toHaveLength(3));
  expect(vi.mocked(api.gameIcon).mock.calls).toEqual([['one'], ['two']]);
});
it('keeps the list unchanged until save, restores the default and refreshes after update', async () => {
  const game = makeGame();
  const saved = vi.fn();
  const { container, rerender } = render(
    <>
      <GameMark game={game} />
      <GameIconButton game={game} onSaved={saved} />
    </>,
  );
  const marks = Array.from(container.querySelectorAll('.game-mark'));
  visible(marks);
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const source = () => marks[0].querySelector('img')?.src;
  await waitFor(() => expect(source()).toBe(auto.url));
  vi.mocked(api.chooseGameIcon).mockResolvedValue(custom);
  vi.mocked(api.saveGameIcon).mockResolvedValue();
  click('更换游戏图标');
  click('选择图片…');
  await screen.findByText('自定义图标');
  expect(source()).toBe(auto.url);
  click('保存图标');
  await waitFor(() => expect(source()).toBe(custom.url));
  expect(api.saveGameIcon).toHaveBeenCalledWith(game.id, custom.url);
  click('更换游戏图标');
  click('恢复默认');
  await screen.findByText('自动识别 · 游戏程序');
  click('保存图标');
  await waitFor(() => expect(source()).toBe(auto.url));
  expect(api.saveGameIcon).toHaveBeenLastCalledWith(game.id, null);
  expect(saved).toHaveBeenCalledTimes(2);
  rerender(<GameMark game={{ ...game, current_version: 'v2' }} />);
  expect(container.querySelector('img')?.src).toBe(auto.url);
  visible([container.querySelector('.game-mark')!]);
  await waitFor(() => expect(api.gameIcon).toHaveBeenCalledTimes(3));
});
