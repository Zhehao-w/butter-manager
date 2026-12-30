import { motionEnabled } from './motion';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { InputHTMLAttributes, ReactNode } from 'react';
import { api } from './api';
import { Icon, Modal, SearchField } from './ui';
import { useWindowCloseGuard } from './windowClose';
import type { Game, LibraryTag, PlayStatus } from './types';
import { playLabels } from './gameStatus';

import { appendTag, tagKey, tagStats, tagTone, type TagSource } from './tags';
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
  onTags,
  onClear,
}: {
  selected: number;
  total: number;
  disabled: boolean;
  waiting: boolean;
  busy: boolean;
  selectAll?: ReactNode;
  onStatus: (status: PlayStatus) => void;
  onTags: () => void;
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
          <button
            type="button"
            aria-label="批量编辑标签"
            title={title}
            disabled={locked}
            onClick={onTags}
          >
            <Icon name="tag" size={14} />
            标签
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

export function GameTags({ tags, ...source }: { tags: (LibraryTag | string)[] } & TagSource) {
  if (!tags.length) return null;
  const names = tags.map((tag) => (typeof tag === 'string' ? tag : tag.name));
  return (
    <span className="game-tags" title={names.join(' · ')} data-count={names.length}>
      {names.slice(0, 2).map((name, index) => (
        <span className="game-tag" data-tone={tagTone(tags[index], source)} key={name}>
          {name}
        </span>
      ))}
      {tags.length > 2 && <span className="game-tag tag-overflow">+{tags.length - 2}</span>}
    </span>
  );
}

export function TagInput({
  canAdd,
  onAdd,
  ...input
}: InputHTMLAttributes<HTMLInputElement> & { canAdd: boolean; onAdd: () => void }) {
  return (
    <div className="tag-editor-input">
      <input
        {...input}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (canAdd) onAdd();
          }
        }}
      />
      <button type="button" disabled={!canAdd} onClick={onAdd}>
        添加
      </button>
    </div>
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
      <TagInput
        aria-label="新标签"
        placeholder={automatic ? '输入新标签，按 Enter 添加' : '输入标签名称'}
        value={value}
        onChange={(event) => onInput(event.target.value)}
        canAdd={!!value.trim() && tags.length < 32}
        onAdd={add}
      />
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
  const { counts: tagCounts } = useMemo(() => tagStats(games), [games]);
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

export function BatchTags({
  games,
  tags,
  locked,
  onApply,
  onClose,
}: {
  games: Game[];
  tags: LibraryTag[];
  locked: boolean;
  onApply: (add: LibraryTag[], remove: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const { counts, autoIds } = useMemo(() => tagStats(games), [games]);
  const [changes, setChanges] = useState(new Map<string, boolean>());
  const [created, setCreated] = useState<LibraryTag[]>([]);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const options = [...created, ...tags];
  const key = tagKey(query);
  const shown = options.filter((t) => tagKey(t.name).includes(key));
  const canCreate = key && !shown.some((t) => tagKey(t.name) === key);
  const busy = locked || saving;
  const idOf = (tag: LibraryTag) => tag.id || 'new:' + tagKey(tag.name);
  function create() {
    if (!canCreate || busy) return;
    if (Array.from(query.trim()).length > 40) {
      setError('每个标签最多 40 个字符。');
      return;
    }
    setError('');
    const tag = { id: '', name: query.trim() };
    setCreated([tag, ...created]);
    setChanges(new Map(changes).set(idOf(tag), true));
    setQuery('');
  }
  function toggle(id: string, count: number) {
    setError('');
    const next = new Map(changes);
    if (!next.has(id)) next.set(id, count !== games.length);
    else if (count > 0 && count < games.length && next.get(id)) next.set(id, false);
    else next.delete(id);
    setChanges(next);
  }
  async function apply() {
    if (busy || !changes.size) return false;
    setSaving(true);
    setError('');
    try {
      await onApply(
        options.filter((t) => changes.get(idOf(t))),
        options.filter((t) => changes.get(idOf(t)) === false).map((t) => t.id),
      );
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    } finally {
      setSaving(false);
    }
  }
  useWindowCloseGuard({ dirty: !!changes.size, busy: saving, save: apply });
  return (
    <Modal
      title="批量编辑标签"
      variant="confirm"
      className="modal-tag-manager batch-tags"
      closeIconOnly
      onClose={() => {
        if (!saving) onClose();
      }}
      footer={
        <div className="filter-actions">
          <span className="muted">
            已选 {games.length} 个游戏 · 变更 {changes.size} 个标签
          </span>
          <div className="filter-actions-end">
            <button disabled={saving} onClick={onClose}>
              取消
            </button>
            <button
              className="primary"
              disabled={!changes.size || busy}
              onClick={() => void apply()}
            >
              应用
            </button>
          </div>
        </div>
      }
    >
      <div className="tag-filter-tools">
        <SearchField
          label="搜索或新建标签"
          placeholder="搜索或新建标签"
          value={query}
          onChange={setQuery}
        />
        <button disabled={busy || !canCreate} onClick={create}>
          新建并选中
        </button>
      </div>
      <p className="muted">横线表示部分游戏拥有。点击可依次切换为全部添加、全部移除或保持原样。</p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="batch-tag-list">
        {shown.map((tag) => {
          const id = idOf(tag),
            count = counts.get(tag.id) ?? 0,
            change = changes.get(id);
          const mixed = change === undefined && count > 0 && count < games.length;
          return (
            <label key={id} title={tag.name} data-changed={change !== undefined}>
              <input
                type="checkbox"
                aria-label={tag.name}
                disabled={busy}
                ref={(input) => {
                  if (input) input.indeterminate = mixed;
                }}
                checked={change ?? count === games.length}
                onChange={() => toggle(id, count)}
              />
              <span
                className="game-tag"
                data-tone={autoIds.has(tag.id) ? tagTone(tag.name, {}) : undefined}
              >
                {tag.name}
              </span>
              <span className="muted">
                {change === undefined
                  ? count + '/' + games.length
                  : change
                    ? '全部添加'
                    : '全部移除'}
              </span>
            </label>
          );
        })}
        {!shown.length && (
          <span className="muted">
            {key ? '未找到标签，可新建并选中。' : '输入名称可新建标签。'}
          </span>
        )}
      </div>
    </Modal>
  );
}
