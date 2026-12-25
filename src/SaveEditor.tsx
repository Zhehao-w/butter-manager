import { useExitMotion } from './motion';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SaveFieldList } from './SaveFieldList';
import { SaveComparison } from './SaveComparison';
import { api } from './api';
import { SaveSuccessMark, useDelayedBusy, useNotifications } from './notifications';
import { Icon, Modal, SearchField } from './ui';
import { useWindowCloseGuard } from './windowClose';
import type { Game } from './types';
import type {
  SaveCatalog,
  SaveDocument,
  SaveField,
  SaveChange,
  SaveValue,
} from './saveEditorTypes';

const signatureLabels = {
  local: '本机可信',
  foreign: '外来有效',
  unsigned: '无签名',
  invalid: '签名无效',
  unknown: '无法判断',
};
const categories: Record<string, string> = {
  variables: '变量 / 数值',
  switches: '开关',
  inventory: '背包',
  actors: '角色',
  persistent: 'Persistent',
};
const saveValueText = (value: SaveValue) =>
  Array.isArray(value) ? value.join('\n') : value === null ? 'null none' : String(value);

// Textareas normalize line breaks to LF. Keep each existing separator, including
// mixed Windows/Unix files, and use the first one for additional lines.
function restoreLineBreaks(text: string, original: string) {
  const breaks = original.match(/\r\n?|\n/g) ?? [];
  let index = 0;
  return text.replace(/\r\n?|\n/g, () => breaks[index++] ?? breaks[0] ?? '\n');
}

function highlight(text: string, needle: string) {
  if (!needle) return text;
  const index = text.toLocaleLowerCase().indexOf(needle);
  if (index < 0) return text;
  const end = index + needle.length;
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, end)}</mark>
      {text.slice(end)}
    </>
  );
}

export function SaveEditor({
  game,
  onClose,
  onDetectedLocations,
}: {
  game: Game;
  onClose: () => void;
  onDetectedLocations?: (paths: string[]) => void;
}) {
  const exit = useExitMotion<HTMLDialogElement>(onClose);
  const [catalog, setCatalog] = useState<SaveCatalog>({
    slots: [],
    warnings: [],
    detected_locations: [],
  });
  const detectedCallback = useRef(onDetectedLocations);
  detectedCallback.current = onDetectedLocations;
  const [document, setDocument] = useState<SaveDocument | null>(null);
  const [slotId, setSlotId] = useState('');
  const [category, setCategory] = useState('variables');
  const [search, setSearch] = useState('');
  const [onlyModified, setOnlyModified] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, SaveValue>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [valueEditor, setValueEditor] = useState<SaveField | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const { notice, setToast: setNotice, setSaved } = useNotifications();
  const [password, setPassword] = useState('');
  const passwords = useRef(new Map<string, string>());
  const [pending, setPending] = useState<null | (() => void)>(null);
  const [pendingTrust, setPendingTrust] = useState<null | (() => void)>(null);
  const trusted = useRef(new Map<string, string>());
  function sourceTrusted(doc: SaveDocument) {
    return trusted.current.get(doc.slot.id) === doc.revision;
  }
  const lastNormalSlot = useRef('');
  const externalSlots = useRef<SaveCatalog['slots']>([]);
  const alive = useRef(true);
  const active = useRef(false);
  const [comparing, setComparing] = useState(false);
  const [resultIds, setResultIds] = useState<string[] | null>(null);
  const [located, setLocated] = useState<string | null>(null);
  useEffect(() => {
    if (!located) return;
    const timer = window.setTimeout(() => setLocated(null), 1800);
    return () => window.clearTimeout(timer);
  }, [located]);
  function clearDrafts() {
    setResultIds(null);
    setLocated(null);
    setDrafts({});
    setOnlyModified(false);
  }
  const readSlot = useCallback(
    (id: string) => {
      const knownPassword = passwords.current.get(id);
      return api.readEditableSave(
        game.id,
        id,
        ...(knownPassword === undefined ? [] : [knownPassword]),
      );
    },
    [game.id],
  );
  async function load(id: string) {
    setPassword('');
    clearDrafts();
    setExpanded(new Set());
    setValueEditor(null);
    setSearch('');
    // A failed read must never leave the previous slot editable.
    setSlotId(id);
    setDocument(null);
    if (!id) return;
    const next = await readSlot(id);
    if (!alive.current) return;
    setDocument(next);
    if (next.slot.format === 'RenPy') lastNormalSlot.current = next.slot.id;
    setCategory(next.slot.format === 'Persistent' ? 'persistent' : 'variables');
  }
  async function run(action: () => Promise<void>) {
    if (active.current) return false;
    active.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      return true;
    } catch (reason) {
      if (alive.current) setError(String(reason));
      return false;
    } finally {
      active.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function refresh() {
    const next = await api.listEditableSaves(game.id);
    if (!alive.current) return;
    if (next.detected_locations.length) detectedCallback.current?.(next.detected_locations);
    next.slots = [...next.slots, ...externalSlots.current];
    setCatalog(next);
    await load(next.slots.some((slot) => slot.id === slotId) ? slotId : (next.slots[0]?.id ?? ''));
  }
  useEffect(() => {
    const sessionPasswords = passwords.current;
    alive.current = true;
    void run(refresh);
    return () => {
      alive.current = false;
      sessionPasswords.clear();
      void api.releaseExternalSaves(game.id).catch(() => {});
    };
    // The editor is mounted per game, and its first discovery uses no stale slot selection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [game.id]);
  const dirty = Object.keys(drafts).length > 0;
  const showSaving = useDelayedBusy(busy && dirty);
  function guarded(action: () => void) {
    if (active.current) return;
    if (dirty) setPending(() => action);
    else action();
  }
  function edit(field: SaveField, value: SaveValue) {
    setNotice('');
    setDrafts((current) => {
      const next = { ...current };
      const original = ['boolean', 'null', 'string_set'].includes(field.kind)
        ? field.value
        : String(field.value ?? '');
      if (JSON.stringify(value) === JSON.stringify(original)) delete next[field.id];
      else next[field.id] = value;
      return next;
    });
  }
  async function save() {
    if (!document) return false;
    return run(async () => {
      const changes: SaveChange[] = [];
      for (const field of document.fields) {
        if (!(field.id in drafts)) continue;
        const draft = drafts[field.id];
        if (field.kind === 'number') {
          const value = Number(draft);
          if (
            String(draft).trim() === '' ||
            !Number.isFinite(value) ||
            Math.abs(value) > Number.MAX_SAFE_INTEGER
          )
            throw new Error(`${field.name}：请输入有效数值`);
          changes.push({ id: field.id, value });
        } else changes.push({ id: field.id, value: draft });
      }
      const password = passwords.current.get(document.slot.id);
      const options: [boolean?, string?] = renpy
        ? [sourceTrusted(document)]
        : password === undefined
          ? []
          : [undefined, password];
      const next = await api.applySaveEdits(
        game.id,
        document.slot.id,
        document.revision,
        changes,
        ...options,
      );
      if (!alive.current) return;
      trusted.current.set(next.slot.id, next.revision);
      setDocument(next);
      clearDrafts();
      setSaved('已保存，请回游戏重新读档。');
    });
  }
  async function unlock() {
    if (!document?.password_required) return;
    const id = document.slot.id;
    await run(async () => {
      const next = await api.readEditableSave(game.id, id, password);
      if (!alive.current) return;
      if (next.password_required) throw new Error('此文件尚未解锁');
      passwords.current.set(id, password);
      setDocument(next);
      setPassword('');
      setCategory('variables');
    });
  }
  function needsSourceConfirmation() {
    return (
      !!document && renpy && document.signature?.status !== 'local' && !sourceTrusted(document)
    );
  }
  function trustBeforeWrite(action: () => void) {
    if (needsSourceConfirmation()) setPendingTrust(() => action);
    else action();
  }
  useWindowCloseGuard({
    dirty,
    busy: busy || comparing || !!valueEditor || !!pendingTrust,
    save: async () => {
      if (needsSourceConfirmation()) {
        throw new Error('请先在存档编辑器中确认来源并保存，再关闭窗口。');
      }
      return save();
    },
  });
  async function chooseExternal() {
    await run(async () => {
      const next = await api.chooseExternalRenpySave(game.id);
      if (!next || !alive.current) return;
      externalSlots.current.push(next.slot);
      setCatalog((current) => ({ ...current, slots: [...current.slots, next.slot] }));
      setDocument(next);
      setSlotId(next.slot.id);
      clearDrafts();
      setSearch('');
      setCategory(next.slot.format === 'Persistent' ? 'persistent' : 'variables');
      if (next.slot.format === 'RenPy') lastNormalSlot.current = next.slot.id;
    });
  }
  async function resign() {
    if (!document) return;
    await run(async () => {
      const next = await api.resignRenpySave(
        game.id,
        document.slot.id,
        document.revision,
        sourceTrusted(document),
      );
      if (!alive.current) return;
      trusted.current.set(next.slot.id, next.revision);
      setDocument(next);
      clearDrafts();
      setNotice('已重新签名为本机存档，内容未修改。签名不保证不同游戏版本的兼容性。');
    });
  }
  const comparisonSlots = catalog.slots.filter(
    (slot) => slot.id !== slotId && slot.format === document?.slot.format,
  );
  const renpy = document?.slot.format === 'RenPy' || document?.slot.format === 'Persistent';
  const tabs = useMemo(
    () =>
      renpy
        ? ['variables', 'persistent']
        : [...new Set(document?.fields.map((field) => field.category) ?? [])],
    [document, renpy],
  );
  function categorySlot(tab: string) {
    if (tab === 'variables') {
      const remembered = catalog.slots.find(
        (slot) => slot.id === lastNormalSlot.current && slot.format === 'RenPy',
      );
      if (remembered) return remembered;
    }
    return catalog.slots.find(
      (slot) => slot.format === (tab === 'persistent' ? 'Persistent' : 'RenPy'),
    );
  }
  function chooseCategory(tab: string) {
    if (renpy && tab !== category) {
      const slot = categorySlot(tab);
      if (slot) guarded(() => void run(() => load(slot.id)));
    } else {
      setResultIds(null);
      setLocated(null);
      setOnlyModified(false);
      setCategory(tab);
    }
  }
  const fieldsById = useMemo(
    () => new Map(document?.fields.map((field, index) => [field.id, { field, index }])),
    [document],
  );
  function showDifference(id: string) {
    const field = fieldsById.get(id)?.field;
    if (!field) return;
    const parents = new Set<string>();
    let parent = field.parent_id;
    while (parent && !parents.has(parent)) {
      parents.add(parent);
      parent = fieldsById.get(parent)?.field.parent_id;
    }
    setExpanded((previous) => new Set([...previous, ...parents]));
    setCategory(field.category);
    setOnlyModified(false);
    setResultIds(null);
    setSearch('');
    setLocated(id);
    setComparing(false);
  }
  const visibleFields = useMemo(() => {
    if (resultIds) return resultIds.flatMap((id) => fieldsById.get(id)?.field ?? []);
    // Parent fields precede their children. A collapsed subtree needs no ancestor walks.
    const open = new Set<string>();
    return (document?.fields ?? []).filter((field) => {
      if (field.category !== category || (field.parent_id && !open.has(field.parent_id)))
        return false;
      if (expanded.has(field.id)) open.add(field.id);
      return true;
    });
  }, [document, fieldsById, category, expanded, resultIds]);
  const needle = search.trim().toLocaleLowerCase();
  const searching = !!needle;
  const fieldSearch = useMemo(() => {
    if (!searching || !document) return;
    return new Map(
      document.fields.map((field) => {
        const value = field.kind === 'container' ? '' : saveValueText(field.value);
        const text = `${field.name} ${field.path} ${field.type_name ?? ''} ${field.description ?? ''} ${value}`;
        return [field.id, text.toLocaleLowerCase()];
      }),
    );
  }, [document, searching]);
  const fields = useMemo(() => {
    if (!onlyModified && !needle) return visibleFields;
    const candidates = onlyModified
      ? Object.keys(drafts)
          .map((id) => fieldsById.get(id))
          .filter((entry) => entry !== undefined)
          .sort((a, b) => a.index - b.index)
          .map(({ field }) => field)
      : resultIds
        ? visibleFields
        : (document?.fields ?? []);
    if (!needle) return candidates;
    return candidates.filter((field) => {
      if (!onlyModified && !resultIds && field.category !== category) return false;
      // Search the saved value as well as the draft while the user types.
      const saved = fieldSearch?.get(field.id) ?? '';
      const draft =
        field.kind !== 'container' && Object.hasOwn(drafts, field.id)
          ? ` ${saveValueText(drafts[field.id]).toLocaleLowerCase()}`
          : '';
      return (saved + draft).includes(needle);
    });
  }, [
    document,
    fieldsById,
    visibleFields,
    category,
    needle,
    onlyModified,
    fieldSearch,
    drafts,
    resultIds,
  ]);
  function row(field: SaveField) {
    const changed = field.id in drafts;
    const value = changed ? drafts[field.id] : field.value;
    const longText =
      field.kind === 'string' &&
      typeof field.value === 'string' &&
      (field.value.length > 80 || /[\r\n]/.test(field.value));
    const before =
      (changed || needle) && field.kind !== 'container' ? saveValueText(field.value) : '';
    const preview = changed ? before + ' → ' + saveValueText(value) : before;
    const hit = needle ? preview.toLocaleLowerCase().indexOf(needle) : -1;
    const excerpt = hit > 28 ? '…' + preview.slice(hit - 24) : preview;
    return (
      <div
        className={`save-editor-field ${located === field.id ? 'is-located ' : ''}${changed ? 'is-changed' : ''}${field.parent_id ? ' is-child' : ''}`}
        key={field.id}
      >
        {field.kind === 'container' && (
          <button
            type="button"
            className="save-editor-expand"
            aria-label={`${expanded.has(field.id) ? '收起' : '展开'} ${field.name}`}
            aria-expanded={expanded.has(field.id)}
            onClick={() =>
              setExpanded((current) => {
                const next = new Set(current);
                if (next.has(field.id)) next.delete(field.id);
                else next.add(field.id);
                return next;
              })
            }
          >
            <Icon name="next" size={14} />
          </button>
        )}
        <div className="save-editor-field-info">
          <label htmlFor={`save-${field.id}`} title={`${field.name}\n${field.path}`}>
            <strong>{highlight(field.name, needle)}</strong>
            {changed && <span className="save-editor-dirty">已修改</span>}
          </label>
          {changed || hit >= 0 ? (
            <span className="save-value-preview" title={preview}>
              {highlight(excerpt, needle)}
            </span>
          ) : (
            (field.reason || field.description || field.type_name) && (
              <span className="muted" title={field.reason ?? field.description ?? undefined}>
                {[field.type_name, field.reason ?? field.description].filter(Boolean).join(' · ')}
              </span>
            )
          )}
        </div>
        {changed && (
          <button
            type="button"
            className="save-restore"
            disabled={busy}
            aria-label={`恢复原值 · ${field.name}`}
            onClick={() => edit(field, field.kind === 'number' ? String(field.value) : field.value)}
          >
            恢复原值
          </button>
        )}
        {field.editable && (longText || field.kind === 'null' || field.kind === 'string_set') ? (
          <button
            type="button"
            className="save-editor-value-button"
            aria-label={longText ? `编辑文本 · ${field.name}` : undefined}
            disabled={busy}
            onClick={() => setValueEditor(field)}
          >
            {longText
              ? String(value).slice(0, 80) || '编辑文本…'
              : field.kind === 'string_set'
                ? `编辑成员 (${Array.isArray(value) ? value.length : 0})`
                : value === null
                  ? '设置值…'
                  : `修改：${String(value)}`}
          </button>
        ) : field.editable && field.kind === 'boolean' ? (
          <input
            id={`save-${field.id}`}
            className="save-editor-switch"
            type="checkbox"
            role="switch"
            checked={Boolean(value)}
            disabled={busy}
            onChange={(event) => edit(field, event.target.checked)}
          />
        ) : field.editable ? (
          <input
            id={`save-${field.id}`}
            aria-label={field.name}
            type={field.kind === 'number' ? 'number' : 'text'}
            step="any"
            value={String(value ?? '')}
            disabled={busy}
            onChange={(event) => edit(field, event.target.value)}
          />
        ) : (
          <span className="save-editor-readonly" title={field.reason ?? undefined}>
            {field.kind === 'container'
              ? `${field.child_count ?? 0} 项`
              : field.kind === 'string_set'
                ? `${field.child_count ?? 0} 个成员 · 只读`
                : field.kind === 'null'
                  ? 'None · 只读'
                  : String(field.value ?? '只读')}
          </span>
        )}
      </div>
    );
  }
  return (
    <>
      <Modal
        title={`编辑存档 · ${game.display_title}`}
        className="save-editor"
        variant="detail"
        dialogRef={exit.ref}
        onClose={() => guarded(exit.dismiss)}
        footer={
          <>
            <p className="muted save-editor-hint">
              游戏运行时也可修改；保存后回游戏重新读档。
              {document?.slot.format === 'Persistent' &&
                ' Persistent 可能需要重启；运行中的游戏可能再次覆盖它。'}
            </p>
            <button
              className="primary"
              disabled={busy || !dirty}
              aria-busy={busy && dirty}
              onClick={() => trustBeforeWrite(() => void save())}
            >
              {showSaving
                ? '正在保存…'
                : `保存修改${dirty ? ` (${Object.keys(drafts).length})` : ''}`}
            </button>
          </>
        }
      >
        <div className="save-editor-toolbar">
          <label htmlFor="save-editor-slot">存档槽位</label>
          <select
            id="save-editor-slot"
            aria-label="存档槽位"
            value={slotId}
            disabled={busy || !catalog.slots.length}
            onChange={(event) => {
              const id = event.target.value;
              guarded(() => void run(() => load(id)));
            }}
          >
            {!catalog.slots.length && <option value="">没有发现支持的存档</option>}
            {catalog.slots.map((slot) => (
              <option key={slot.id} value={slot.id}>
                {slot.format} · {slot.name}
              </option>
            ))}
          </select>
          <button
            disabled={busy || !document || document.password_required || !comparisonSlots.length}
            title={
              !comparisonSlots.length
                ? '需要同一游戏的两个同格式存档'
                : '比较已读取的值，不包含未保存的修改'
            }
            onClick={() => setComparing(true)}
          >
            对比存档
          </button>
          <button disabled={busy} onClick={() => guarded(() => void run(refresh))}>
            刷新
          </button>
        </div>
        {document?.password_required && (
          <form
            className="save-editor-password"
            onSubmit={(event) => {
              event.preventDefault();
              void unlock();
            }}
          >
            <label htmlFor="save-editor-password">ES3 密码</label>
            <input
              id="save-editor-password"
              type="password"
              autoComplete="off"
              value={password}
              disabled={busy}
              maxLength={1024}
              onChange={(event) => setPassword(event.target.value)}
            />
            <button disabled={busy} type="submit">
              解锁存档
            </button>
            <p className="muted">仅在本次编辑会话中使用，不保存密码。不知道密码时暂不能编辑。</p>
          </form>
        )}
        {(renpy || game.engine === "Ren'Py") && (
          <div className="save-editor-signature">
            <span>
              签名：{document?.signature ? signatureLabels[document.signature.status] : '无法判断'}
            </span>
            <button disabled={busy} onClick={() => guarded(() => void chooseExternal())}>
              选择外部 Ren’Py 存档
            </button>
            <button
              className="save-editor-entry"
              title={document?.signature?.reason ?? undefined}
              disabled={busy || !document?.signature?.can_resign}
              onClick={() => guarded(() => trustBeforeWrite(() => void resign()))}
            >
              重新签名为本机存档
            </button>
          </div>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="save-editor-success">
            {notice.saved && <SaveSuccessMark key={notice.id} />}
            {notice.message}
          </p>
        )}
        {[...catalog.warnings, ...(document?.warnings ?? [])].map((warning, index) => (
          <p className="save-editor-warning" key={index}>
            {warning}
          </p>
        ))}
        {busy && !document && <p role="status">正在读取存档…</p>}
        {!busy && !catalog.slots.length && (
          <p className="muted">
            支持 MV、MZ、Ren’Py、ES3、Naninovel、VNEM/NGAM v1 和 Godot 4。
            请确认已关联存档目录，且游戏已经保存过进度；新增的目录需要先保存资料。
          </p>
        )}
        {document && (
          <>
            <div className={`save-editor-metadata${renpy ? ' is-renpy' : ''}`}>
              <div className="save-editor-metadata-text">
                <span className="muted">
                  {new Date(document.slot.modified * 1000).toLocaleString()} ·{' '}
                  {document.slot.format}
                </span>
                {document.metadata.map((text, index) => (
                  <span key={index} title={text}>
                    {text}
                  </span>
                ))}
              </div>
              {document.screenshot && (
                <div className="save-editor-preview">
                  <img src={document.screenshot} alt="存档截图" />
                </div>
              )}
            </div>
            <div className="save-editor-filters">
              <div className="save-editor-tabs" role="tablist" aria-label="存档字段分类">
                {tabs.map((tab) => (
                  <button
                    key={tab}
                    role="tab"
                    aria-selected={!resultIds && category === tab}
                    disabled={busy || (renpy && !categorySlot(tab))}
                    title={
                      renpy && !categorySlot(tab)
                        ? '没有发现此类存档，请确认关联的存档目录'
                        : undefined
                    }
                    onClick={() => chooseCategory(tab)}
                  >
                    {renpy && tab === 'variables' ? 'Variables' : (categories[tab] ?? tab)}
                  </button>
                ))}
              </div>
              {resultIds && (
                <button
                  className="save-editor-modified-toggle"
                  aria-pressed="true"
                  onClick={() => setResultIds(null)}
                  title="取消对比结果筛选"
                >
                  对比结果 ({resultIds.length}) <Icon name="close" size={12} />
                </button>
              )}
              <SearchField
                label="存档字段"
                value={search}
                onChange={setSearch}
                placeholder="搜索名称、值、ID 或字段路径"
              />
              <button
                className="save-editor-modified-toggle"
                aria-pressed={onlyModified}
                disabled={busy || (!dirty && !onlyModified)}
                onClick={() => {
                  setResultIds(null);
                  setOnlyModified(!onlyModified);
                }}
              >
                只看已修改
              </button>
            </div>
            <SaveFieldList
              fields={fields}
              label="存档字段"
              getKey={(field) => field.id}
              row={row}
              locateId={located}
              resetKey={JSON.stringify([
                category,
                search,
                onlyModified,
                document.revision,
                slotId,
                !!resultIds,
              ])}
            >
              {!fields.length && (
                <p className="muted save-editor-empty">
                  {search.trim()
                    ? '未找到匹配字段，请调整搜索关键词。'
                    : onlyModified
                      ? '当前槽位没有待保存的修改。'
                      : '此页暂无可显示的字段。'}
                </p>
              )}
            </SaveFieldList>
          </>
        )}
      </Modal>
      {comparing && document && (
        <SaveComparison
          current={document}
          slots={comparisonSlots}
          readSlot={readSlot}
          onLocate={showDifference}
          onResults={(ids) => {
            setResultIds(ids);
            setOnlyModified(false);
            setLocated(null);
            setSearch('');
            setComparing(false);
          }}
          onClose={() => setComparing(false)}
        />
      )}
      {valueEditor && (
        <SaveValueEditor
          field={valueEditor}
          value={valueEditor.id in drafts ? drafts[valueEditor.id] : valueEditor.value}
          onClose={() => setValueEditor(null)}
          onApply={(value) => {
            edit(valueEditor, value);
            setValueEditor(null);
          }}
        />
      )}
      {pending && (
        <Modal title="放弃未保存的存档修改？" variant="confirm" onClose={() => setPending(null)}>
          <p>未保存的修改将被放弃，磁盘存档保持不变。</p>
          <div className="confirmation-actions">
            <button onClick={() => setPending(null)}>继续编辑</button>
            <button
              className="warning"
              onClick={() => {
                const action = pending;
                setPending(null);
                clearDrafts();
                action();
              }}
            >
              放弃修改
            </button>
          </div>
        </Modal>
      )}
      {pendingTrust && (
        <Modal title="确认外部存档来源可信" variant="confirm" onClose={() => setPendingTrust(null)}>
          <p>
            仅对来源可信的存档重新签名。Ren’Py 读取 pickle
            时可能执行其中的代码；重新签名后，游戏可能不再显示外来存档警告。签名不会验证存档内容是否安全，也不保证游戏版本兼容。
          </p>
          <div className="confirmation-actions">
            <button onClick={() => setPendingTrust(null)}>取消</button>
            <button
              className="warning"
              onClick={() => {
                if (document) trusted.current.set(document.slot.id, document.revision);
                const action = pendingTrust;
                setPendingTrust(null);
                action();
              }}
            >
              来源可信，继续
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function SaveValueEditor({
  field,
  value,
  onClose,
  onApply,
}: {
  field: SaveField;
  value: SaveValue;
  onClose: () => void;
  onApply: (value: SaveValue) => void;
}) {
  const set = field.kind === 'string_set';
  const multiline = field.kind === 'string';
  const [type, setType] = useState<string>(value === null ? 'boolean' : typeof value);
  const [text, setText] = useState(
    Array.isArray(value) ? value.join('\n') : value === null ? '' : String(value),
  );
  const [boolean, setBoolean] = useState(value === true);
  const [error, setError] = useState('');
  function apply() {
    let next: SaveValue;
    if (multiline) next = restoreLineBreaks(text, String(value));
    else if (set) {
      const members = text.split(/\r?\n/).filter((member) => member !== '');
      if (
        members.length > 2000 ||
        members.some((member) => new TextEncoder().encode(member).length > 1024)
      ) {
        setError('最多 2000 个成员，每个成员最多 1024 字节。');
        return;
      }
      if (new Set(members).size !== members.length) {
        setError('成员不能重复，请删除重复行。');
        return;
      }
      next = members.sort();
    } else if (type === 'boolean') next = boolean;
    else if (type === 'number') {
      next = Number(text);
      if (!text.trim() || !Number.isFinite(next) || Math.abs(next) > Number.MAX_SAFE_INTEGER) {
        setError('请输入安全精度范围内的有效数值。');
        return;
      }
    } else if (type === 'null') next = null;
    else next = text;
    onApply(next);
  }
  return (
    <Modal
      title={`${multiline ? '编辑文本' : set ? '编辑集合成员' : '设置空值'} · ${field.name}`}
      variant="confirm"
      className="save-value-editor"
      onClose={onClose}
      footer={
        <>
          <button onClick={onClose}>取消</button>
          <button className="primary" onClick={apply}>
            应用到待保存修改
          </button>
        </>
      }
    >
      {multiline ? (
        <>
          <details className="analysis">
            <summary>查看原值</summary>
            <pre>{String(field.value)}</pre>
          </details>
          <label>
            文本内容
            <textarea rows={8} value={text} onChange={(event) => setText(event.target.value)} />
          </label>
        </>
      ) : set ? (
        <label>
          成员标识（每行一个）
          <textarea
            aria-label="集合成员"
            rows={8}
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setError('');
            }}
          />
          <span className="muted">
            保留大小写与空格。增删成员会改变集合内容，保存修改后才写入存档。
          </span>
        </label>
      ) : (
        <div className="save-null-editor">
          <label>
            值类型
            <select
              aria-label="空值初始化类型"
              value={type}
              onChange={(event) => {
                setType(event.target.value);
                setError('');
              }}
            >
              <option value="boolean">布尔值</option>
              <option value="number">数值</option>
              <option value="string">文本</option>
              <option value="null">None（空值）</option>
            </select>
          </label>
          {type === 'boolean' ? (
            <label>
              值
              <select
                aria-label="初始化布尔值"
                value={String(boolean)}
                onChange={(event) => setBoolean(event.target.value === 'true')}
              >
                <option value="false">False</option>
                <option value="true">True</option>
              </select>
            </label>
          ) : (
            type !== 'null' && (
              <label>
                值
                <input
                  aria-label="初始化值"
                  type={type === 'number' ? 'number' : 'text'}
                  step="any"
                  value={text}
                  onChange={(event) => {
                    setText(event.target.value);
                    setError('');
                  }}
                />
              </label>
            )
          )}
          <p className="muted">请根据游戏字段含义选择类型，不会根据变量名自动赋值。</p>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
    </Modal>
  );
}
