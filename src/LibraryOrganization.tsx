import { motionEnabled } from './motion';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from './api';
import { Icon, Modal, SearchField } from './ui';
import { useWindowCloseGuard } from './windowClose';
import type { Game, LibraryTag, PlayStatus } from './types';
import { playLabels } from './gameStatus';

import { appendTag, tagKey } from './tags';
export function FavoriteButton({
  game,
  disabled,
  onChange,
}: {
  game: Game;
  disabled: boolean;
  onChange: () => void;
}) {
  const star = useRef<HTMLSpanElement>(null);
  const previous = useRef({ id: game.id, favorite: game.favorite });
  useEffect(() => {
    const added = game.id === previous.current.id && game.favorite && !previous.current.favorite;
    previous.current = { id: game.id, favorite: game.favorite };
    if (!added || !motionEnabled()) return;
    const animation = star.current?.animate?.(
      [
        { scale: '1' },
        { scale: '1.2', offset: 0.4 },
        { scale: '.96', offset: 0.75 },
        { scale: '1' },
      ],
      { duration: 200, easing: 'ease-out' },
    );
    return () => animation?.cancel();
  }, [game.id, game.favorite]);
  const label = `${game.favorite ? '取消收藏' : '收藏'} ${game.display_title}`;
  return (
    <button
      type="button"
      className={`favorite-button ${game.favorite ? 'is-favorite' : ''}`}
      aria-label={label}
      title={label}
      aria-pressed={game.favorite}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onChange();
      }}
    >
      <span ref={star} className="favorite-star" aria-hidden="true">
        <Icon name="star" size={17} />
        <Icon name="star" size={17} filled />
      </span>
    </button>
  );
}

export function LibrarySelectAll({
  selected,
  total,
  disabled,
  onChange,
}: {
  selected: number;
  total: number;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <input
      type="checkbox"
      aria-label="全选当前筛选结果"
      title={`全选当前筛选结果（${total}）`}
      ref={(element) => {
        if (element) element.indeterminate = selected > 0 && selected < total;
      }}
      checked={total > 0 && selected === total}
      disabled={!total || disabled}
      onChange={(event) => onChange(event.target.checked)}
    />
  );
}

export function LibraryBatchActions({
  selected,
  total,
  disabled,
  waiting,
  busy,
  selectAll,
  onStatus,
  onFavorite,
  onClear,
}: {
  selected: number;
  total: number;
  disabled: boolean;
  waiting: boolean;
  busy: boolean;
  selectAll?: ReactNode;
  onStatus: (status: PlayStatus) => void;
  onFavorite: (favorite: boolean) => void;
  onClear: () => void;
}) {
  const locked = !selected || disabled || waiting;
  const title = waiting ? '启动请求完成后可修改' : !selected ? '请先选择游戏' : undefined;
  return (
    <div className="library-batch-actions" role="group" aria-label="批量操作" aria-busy={busy}>
      {selectAll && <label className="library-select-all">{selectAll}全选</label>}
      <span className="library-selected-count" role="status">
        <span className="library-selected-amount" data-width-label={`已选 ${total} 个`}>
          <span>已选 {selected} 个</span>
        </span>{' '}
        <span className="library-selected-total">/ 共 {total} 个</span>
      </span>
      <div className="library-batch-buttons">
        <div className="play-quick-filters" role="group" aria-label="批量游玩状态">
          <span className="quick-filter-label">标记为</span>
          {(Object.keys(playLabels) as PlayStatus[]).map((status) => (
            <button
              type="button"
              key={status}
              className={`quick-filter-chip play-${status.toLowerCase()}`}
              aria-label={`批量标记为${playLabels[status]}`}
              disabled={locked}
              title={title}
              onClick={() => onStatus(status)}
            >
              <Icon
                name={status === 'UNPLAYED' ? 'library' : status === 'PLAYING' ? 'play' : 'flag'}
                size={14}
              />
              {playLabels[status]}
            </button>
          ))}
        </div>
        <div className="library-batch-favorites" role="group" aria-label="批量收藏">
          <button
            type="button"
            className="batch-favorite-add"
            aria-label="批量收藏"
            disabled={locked}
            title={title}
            onClick={() => onFavorite(true)}
          >
            <Icon name="star" size={14} filled />
            收藏
          </button>
          <button
            type="button"
            aria-label="批量取消收藏"
            disabled={locked}
            title={title}
            onClick={() => onFavorite(false)}
          >
            <Icon name="star" size={14} />
            取消收藏
          </button>
        </div>
      </div>
      <button
        type="button"
        className="library-clear-selection"
        disabled={!selected || disabled}
        onClick={onClear}
      >
        取消选择
      </button>
    </div>
  );
}

// Import drafts use normalized names until new tags have persistent IDs.
type TagSource = { automatic?: Set<string>; autoIds?: string[] };

function tagTone(tag: LibraryTag | string, source: TagSource) {
  const name = tagKey(typeof tag === 'string' ? tag : tag.name);
  if (typeof tag !== 'string' && !source.automatic?.has(name) && !source.autoIds?.includes(tag.id))
    return undefined;
  if (name.endsWith('补丁')) return 'patch';
  if (name === 'dlc') return 'dlc';
  if (name === '后日谈') return 'story';
  if (name.startsWith('全cg')) return 'cg';
  if (name.startsWith('全回想')) return 'replay';
  if (/中文|汉化|翻|官中/.test(name)) return 'translation';
  return 'edition';
}

export function GameTags({ tags, ...source }: { tags: (LibraryTag | string)[] } & TagSource) {
  if (!tags.length) return null;
  const names = tags.map((tag) => (typeof tag === 'string' ? tag : tag.name));
  return (
    <span className="game-tags" title={names.join(' · ')}>
      {names.slice(0, 2).map((name, index) => (
        <span className="game-tag" data-tone={tagTone(tags[index], source)} key={name}>
          {name}
        </span>
      ))}
      {tags.length > 2 && <span className="game-tag tag-overflow">+{tags.length - 2}</span>}
    </span>
  );
}

export function TagEditor({
  tags,
  available,
  value,
  onInput,
  onChange,
  onManageTags,
  disabled,
  automatic,
  autoIds,
}: {
  tags: LibraryTag[];
  available: LibraryTag[];
  value: string;
  onInput: (value: string) => void;
  onChange: (tags: LibraryTag[]) => void;
  onManageTags?: () => void;
  disabled?: boolean;
} & TagSource) {
  const selectedKeys = new Set(tags.map((tag) => tagKey(tag.name)));
  const [query, setQuery] = useState('');
  const search = available.length > 12;
  const filter = search ? tagKey(query) : '';
  const options = available.filter(
    (tag) => !selectedKeys.has(tagKey(tag.name)) && tagKey(tag.name).includes(filter),
  );
  const add = () => {
    if (tags.length >= 32) return;
    onChange(appendTag(tags, value, available));
    onInput('');
  };
  return (
    <fieldset className="tag-editor" disabled={disabled}>
      <legend>{automatic ? '游戏标签' : '自定义标签'}</legend>
      <div className="tag-editor-selected">
        {tags.map((tag, index) => (
          <button
            type="button"
            className="game-tag"
            data-tone={tagTone(tag, { automatic, autoIds })}
            key={tagKey(tag.name)}
            title={`移除标签 ${tag.name}`}
            aria-label={`移除标签 ${tag.name}`}
            onClick={() => onChange(tags.filter((_, i) => i !== index))}
          >
            {automatic?.has(tagKey(tag.name)) && <span className="auto-tag-mark">自动</span>}
            <span>{tag.name}</span>
            <Icon name="close" size={12} />
          </button>
        ))}
        {!tags.length && <span className="muted">尚未添加标签</span>}
      </div>
      <div className="tag-editor-input">
        <input
          aria-label="新标签"
          placeholder={automatic ? '输入新标签，按 Enter 添加' : '输入标签名称'}
          value={value}
          onChange={(event) => onInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              add();
            }
          }}
        />
        <button type="button" disabled={!value.trim() || tags.length >= 32} onClick={add}>
          添加
        </button>
      </div>
      {onManageTags && (
        <div className="tag-editor-actions">
          <span className="muted">
            每个标签最多 40 个字符，每个游戏最多 32 个；保存资料后生效。
          </span>
          <button type="button" onClick={onManageTags}>
            <Icon name="tag" size={14} />
            管理标签
          </button>
        </div>
      )}
      {search && (
        <SearchField
          label="搜索已有标签"
          placeholder="搜索已有标签"
          value={query}
          onChange={setQuery}
        />
      )}
      {filter && !options.length && <span className="muted">没有匹配的可选标签</span>}
      {options.length > 0 && (
        <div className="tag-editor-options" role="group" aria-label="选择标签">
          <span className="tag-editor-label">选择标签</span>
          {options.map((tag) => (
            <button
              type="button"
              key={tag.id || tag.name}
              disabled={tags.length >= 32}
              onClick={() => onChange([...tags, tag])}
            >
              {tag.name}
            </button>
          ))}
        </div>
      )}
    </fieldset>
  );
}

type TagAction =
  { kind: 'rename'; tag: LibraryTag; name: string } | { kind: 'delete'; tag: LibraryTag };

export function TagManager({
  tags,
  games,
  locked,
  onChanged,
  onClose,
}: {
  tags: LibraryTag[];
  games: Game[];
  locked: boolean;
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [action, setAction] = useState<TagAction | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [discard, setDiscard] = useState(false);
  const formId = useId();
  const renameInput = useRef<HTMLInputElement>(null);
  const editing = action?.kind === 'rename' ? action : null;
  const editingId = editing?.tag.id;
  const dirty = !!editing && editing.name !== editing.tag.name;
  const canRename = dirty && !!editing?.name.trim() && !busy && !locked;
  const tagCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const game of games)
      for (const tag of game.tags) counts.set(tag.id, (counts.get(tag.id) ?? 0) + 1);
    return counts;
  }, [games]);
  const affected = action ? (tagCounts.get(action.tag.id) ?? 0) : 0;

  useEffect(() => {
    renameInput.current?.focus();
    renameInput.current?.select();
  }, [editingId]);

  function dismissAction() {
    setAction(null);
    setError('');
    setDiscard(false);
  }
  async function run(mutate: () => Promise<void>) {
    if (busy || locked) return false;
    setBusy(true);
    setError('');
    try {
      await mutate();
      dismissAction();
      await refreshTags();
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function refreshTags() {
    setBusy(true);
    setRefreshError('');
    try {
      await onChanged();
    } catch (reason) {
      setRefreshError(`修改已保存，标签列表刷新失败：${String(reason)}`);
    } finally {
      setBusy(false);
    }
  }
  const rename = () =>
    editing ? run(() => api.renameTag(editing.tag.id, editing.name)) : Promise.resolve(true);
  useWindowCloseGuard({ dirty, busy, save: rename });
  return (
    <>
      <Modal
        title="管理标签"
        variant="confirm"
        className="modal-tag-manager"
        onClose={() => {
          if (!action && !busy) onClose();
        }}
      >
        {refreshError && (
          <div className="error" role="alert">
            <p>{refreshError}</p>
            <button type="button" disabled={busy} onClick={() => void refreshTags()}>
              重试刷新
            </button>
          </div>
        )}
        {tags.length ? (
          <ul className="tag-manager-list" aria-label="游戏库标签">
            {tags.map((tag) => (
              <li className="tag-manager-row" key={tag.id}>
                <span className="tag-manager-icon">
                  <Icon name="tag" size={16} />
                </span>
                <div className="tag-manager-info">
                  <strong title={tag.name}>{tag.name}</strong>
                  <span>{tagCounts.get(tag.id) ?? 0} 个游戏</span>
                </div>
                <div className="tag-manager-actions">
                  <button
                    type="button"
                    disabled={locked || busy || !!refreshError}
                    aria-label={`重命名标签 ${tag.name}`}
                    onClick={() => setAction({ kind: 'rename', tag, name: tag.name })}
                  >
                    重命名
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={locked || busy || !!refreshError}
                    aria-label={`删除标签 ${tag.name}`}
                    onClick={() => setAction({ kind: 'delete', tag })}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <div className="empty">
            <h3>暂无标签</h3>
            <p>可在游戏详情中添加标签。</p>
          </div>
        )}
      </Modal>
      {action && (
        <Modal
          title={editing ? '重命名标签' : '删除标签？'}
          variant="confirm"
          className="modal-tag-action"
          onClose={() => {
            if (busy) return;
            if (dirty) setDiscard(true);
            else dismissAction();
          }}
          footer={
            <div className="confirmation-actions">
              <button type="button" disabled={busy} onClick={dismissAction}>
                取消
              </button>
              {editing ? (
                <button type="submit" form={formId} className="primary" disabled={!canRename}>
                  保存名称
                </button>
              ) : (
                <button
                  type="button"
                  className="danger danger-solid"
                  disabled={busy || locked}
                  onClick={() => void run(() => api.deleteTag(action.tag.id))}
                >
                  确认删除标签
                </button>
              )}
            </div>
          }
        >
          {editing ? (
            <form
              id={formId}
              onSubmit={(event) => {
                event.preventDefault();
                if (canRename) void rename();
              }}
            >
              <label>
                标签名称
                <input
                  ref={renameInput}
                  value={editing.name}
                  onChange={(event) => setAction({ ...editing, name: event.target.value })}
                  disabled={busy || locked}
                />
              </label>
              {affected > 0 && <p className="muted">新名称会同步到 {affected} 个关联游戏。</p>}
            </form>
          ) : (
            <p>
              将删除标签「<strong>{action.tag.name}</strong>」
              {affected > 0 && `，并从 ${affected} 个游戏移除此标记`}。
            </p>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
        </Modal>
      )}
      {discard && (
        <Modal
          title="放弃标签名称修改？"
          variant="confirm"
          onClose={() => setDiscard(false)}
          footer={
            <div className="confirmation-actions">
              <button type="button" onClick={() => setDiscard(false)}>
                继续编辑
              </button>
              <button type="button" className="danger" onClick={dismissAction}>
                放弃修改
              </button>
            </div>
          }
        >
          <p>尚未保存的名称修改将被放弃。</p>
        </Modal>
      )}
    </>
  );
}
