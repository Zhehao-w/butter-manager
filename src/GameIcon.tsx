import { type Ref, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type GameIcon } from './api';
import type { Game } from './types';
import { Icon, Modal, engineTone } from './ui';

type Listener = (icon: GameIcon | null) => void;
const memory = new Map<string, GameIcon | null>();
// Base64 data URLs are ASCII. Bound the encoded payload as well as the entry count.
let cachedBytes = 0;
const listeners = new Map<string, Set<Listener>>();
const queue = new Map<string, string>();
const preloads = new Map<string, string>();
const loading = new Map<string, Promise<GameIcon | null>>();
const elements = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

function evict(key: string) {
  cachedBytes -= memory.get(key)?.url.length ?? 0;
  memory.delete(key);
}

function publish(key: string, icon: GameIcon | null) {
  evict(key);
  memory.set(key, icon);
  cachedBytes += icon?.url.length ?? 0;
  while (memory.size > 1024 || cachedBytes > 32 * 1024 * 1024) evict(memory.keys().next().value!);
  listeners.get(key)?.forEach((set) => set(icon));
}

export function clearGameIcons() {
  memory.clear();
  cachedBytes = 0;
  queue.clear();
  preloads.clear();
  loading.clear();
}

function dequeue(key: string) {
  queue.delete(key);
  preloads.delete(key);
}

function pump() {
  while (loading.size < 2 && (queue.size || preloads.size)) {
    const next = queue.size ? queue : preloads;
    const [key, id] = next.entries().next().value!;
    next.delete(key);
    const request = api.gameIcon(id);
    loading.set(key, request);
    void request
      .catch(() => null)
      .then((icon) => {
        if (loading.get(key) !== request) return;
        loading.delete(key);
        publish(key, icon);
        pump();
      });
  }
}

function useGameIcon(game: Game, preload = false) {
  const key = JSON.stringify([
    game.id,
    game.install_path,
    game.engine,
    game.main_executable,
    game.mtool_target_exe,
    game.launch_type,
    game.current_version,
    game.updated_at,
  ]);
  const ref = useRef<HTMLSpanElement>(null);
  const [current, setCurrent] = useState<{ id: string; icon: GameIcon | null }>();
  const id = game.id;
  useEffect(() => {
    const element = ref.current!;
    const update: Listener = (icon) => setCurrent({ id, icon });
    if (typeof IntersectionObserver === 'undefined') return;
    function unsubscribe() {
      const subscribers = listeners.get(key);
      subscribers?.delete(update);
      if (!subscribers?.size) {
        listeners.delete(key);
        dequeue(key);
      }
    }
    elements.set(element, (visible) => {
      if (!visible && !preload) return unsubscribe();
      const subscribers = listeners.get(key) ?? new Set<Listener>();
      if (subscribers.has(update) && memory.has(key)) return;
      listeners.set(key, subscribers);
      subscribers.add(update);
      if (memory.has(key)) {
        const cached = memory.get(key)!;
        memory.delete(key);
        memory.set(key, cached);
        update(cached);
      } else if (!loading.has(key)) {
        dequeue(key);
        (visible ? queue : preloads).set(key, id);
      }
    });
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) elements.get(entry.target)?.(entry.isIntersecting);
      // Enqueue the entire frame before starting work so visible rows always go first.
      pump();
    });
    observer.observe(element);
    return () => {
      observer?.unobserve(element);
      elements.delete(element);
      unsubscribe();
      if (!elements.size) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  }, [key, id, preload]);
  // Keep this game's image in place while a saved edit refreshes its metadata.
  const icon = memory.has(key) ? memory.get(key) : current?.id === id ? current.icon : undefined;
  return { ref, key, icon };
}

function mark(
  game: Game,
  icon: GameIcon | null | undefined,
  large: boolean,
  ref?: Ref<HTMLSpanElement>,
) {
  return (
    <span
      ref={ref}
      className={`game-mark tone-${engineTone(game.engine)}${large ? ' large' : ''}${icon ? ' has-icon' : ''}`}
      aria-hidden="true"
    >
      {icon ? (
        <img src={icon.url} alt="" draggable={false} />
      ) : (
        <Icon name="library" size={large ? 50 : 23} />
      )}
    </span>
  );
}

export function GameMark({
  game,
  large = false,
  preload = false,
}: {
  game: Game;
  large?: boolean;
  preload?: boolean;
}) {
  const { ref, icon } = useGameIcon(game, preload);
  return mark(game, icon, large, ref);
}

const descriptions = {
  custom: '自定义图标',
  exe: '自动识别 · 游戏程序',
  file: '自动识别 · 游戏图片',
};

export function GameIconButton({ game, onSaved }: { game: Game; onSaved: () => void }) {
  const { ref, key, icon } = useGameIcon(game);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<GameIcon | null>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const preview = draft === undefined ? icon : draft;
  function close() {
    setOpen(false);
    setDraft(undefined);
    setError('');
  }
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="game-icon-edit"
        aria-label="更换游戏图标"
        title="更换游戏图标"
        onClick={() => setOpen(true)}
      >
        {mark(game, icon, true, ref)}
        更换图标
      </button>
      {open &&
        createPortal(
          <Modal
            variant="confirm"
            className="game-icon-modal"
            title="更换游戏图标"
            closeIconOnly
            onClose={() => {
              if (!busy) close();
            }}
            footer={
              <div className="confirmation-actions">
                <button type="button" disabled={busy} onClick={close}>
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy || draft === undefined}
                  className="primary"
                  onClick={() =>
                    void run(async () => {
                      if (draft === undefined) return;
                      await api.saveGameIcon(
                        game.id,
                        draft?.source === 'custom' ? draft.url : null,
                      );
                      loading.delete(key);
                      dequeue(key);
                      publish(key, draft);
                      pump();
                      close();
                      onSaved();
                    })
                  }
                >
                  保存图标
                </button>
              </div>
            }
          >
            <div className="game-icon-options">
              {mark(game, preview, true)}
              <strong>
                {preview
                  ? descriptions[preview.source]
                  : preview === null
                    ? '默认引擎图标'
                    : '读取图标中…'}
              </strong>
              <div className="confirmation-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const chosen = await api.chooseGameIcon();
                      if (chosen) setDraft(chosen);
                    })
                  }
                >
                  <Icon name="folder" size={16} />
                  选择图片…
                </button>
                <button
                  type="button"
                  disabled={busy || preview?.source !== 'custom'}
                  onClick={() => void run(async () => setDraft(await api.gameIcon(game.id, true)))}
                >
                  <Icon name="update" size={16} />
                  恢复默认
                </button>
              </div>
              <span className="muted">PNG、JPG、BMP 或 ICO，最大 16 MiB</span>
              {error && <span role="alert">{error}</span>}
            </div>
          </Modal>,
          document.body,
        )}
    </>
  );
}
