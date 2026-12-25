import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type GameIcon } from './api';
import type { Game } from './types';
import { Icon, Modal, engineTone } from './ui';

type Listener = (icon: GameIcon | null) => void;
const memory = new Map<string, GameIcon | null>();
const listeners = new Map<string, Set<Listener>>();
const queue = new Map<string, string>();
const loading = new Map<string, Promise<GameIcon | null>>();
const elements = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

function publish(key: string, icon: GameIcon | null) {
  memory.delete(key);
  memory.set(key, icon);
  if (memory.size > 128) memory.delete(memory.keys().next().value!);
  listeners.get(key)?.forEach((set) => set(icon));
}

export function clearGameIcons() {
  memory.clear();
  queue.clear();
  loading.clear();
}

function pump() {
  while (loading.size < 2 && queue.size) {
    const [key, id] = queue.entries().next().value!;
    queue.delete(key);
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

function useGameIcon(game: Game) {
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
  const [current, setCurrent] = useState<{ key: string; icon: GameIcon | null }>();
  const id = game.id;
  useEffect(() => {
    const element = ref.current!;
    const update: Listener = (icon) => setCurrent({ key, icon });
    if (typeof IntersectionObserver === 'undefined') return;
    function unsubscribe() {
      const subscribers = listeners.get(key);
      subscribers?.delete(update);
      if (!subscribers?.size) {
        listeners.delete(key);
        queue.delete(key);
      }
    }
    elements.set(element, (visible) => {
      if (!visible) return unsubscribe();
      const subscribers = listeners.get(key) ?? new Set<Listener>();
      listeners.set(key, subscribers);
      subscribers.add(update);
      if (memory.has(key)) {
        const cached = memory.get(key)!;
        memory.delete(key);
        memory.set(key, cached);
        update(cached);
      } else if (!loading.has(key)) {
        queue.set(key, id);
        pump();
      }
    });
    observer ??= new IntersectionObserver((entries) => {
      for (const entry of entries) elements.get(entry.target)?.(entry.isIntersecting);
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
  }, [key, id]);
  return { ref, key, icon: current?.key === key ? current.icon : memory.get(key) };
}

function contents(icon: GameIcon | null | undefined, large: boolean) {
  return icon ? (
    <img src={icon.url} alt="" draggable={false} />
  ) : (
    <Icon name="library" size={large ? 50 : 23} />
  );
}

export function GameMark({ game, large = false }: { game: Game; large?: boolean }) {
  const { ref, icon } = useGameIcon(game);
  return (
    <span
      ref={ref}
      className={`game-mark tone-${engineTone(game.engine)}${large ? ' large' : ''}${icon ? ' has-icon' : ''}`}
      aria-hidden="true"
    >
      {contents(icon, large)}
    </span>
  );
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
  const tone = 'tone-' + engineTone(game.engine);
  return (
    <>
      <button
        type="button"
        className="game-icon-edit"
        aria-label="更换游戏图标"
        title="更换游戏图标"
        onClick={() => setOpen(true)}
      >
        <span ref={ref} className={`game-mark large ${tone}${icon ? ' has-icon' : ''}`}>
          {contents(icon, true)}
        </span>
        <span className="game-icon-caption">更换图标</span>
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
                      queue.delete(key);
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
              <span className={`game-mark large ${tone}${preview ? ' has-icon' : ''}`}>
                {contents(preview, true)}
              </span>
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
