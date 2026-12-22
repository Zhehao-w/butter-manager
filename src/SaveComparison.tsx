import { useEffect, useMemo, useState } from 'react';
import { SaveFieldList } from './SaveFieldList';
import { compareSaves, displayValue, valueText } from './saveDifferences';
import type { SaveDocument, SaveSlot } from './saveEditorTypes';
import { Icon, Modal, SearchField } from './ui';

const modes = ['全部变化', '增加', '减少', '变化量', '指定值'] as const;
type Mode = (typeof modes)[number];

export function SaveComparison({
  current,
  slots,
  readSlot,
  onLocate,
  onResults,
  onClose,
}: {
  current: SaveDocument;
  slots: SaveSlot[];
  readSlot: (id: string) => Promise<SaveDocument>;
  onLocate: (id: string) => void;
  onResults: (ids: string[]) => void;
  onClose: () => void;
}) {
  const [targetId, setTargetId] = useState(slots[0].id);
  const [target, setTarget] = useState<SaveDocument | null>(null);
  const [error, setError] = useState('');
  const [candidates, setCandidates] = useState<Set<string> | null>(null);
  const [reverse, setReverse] = useState(false);
  const [mode, setMode] = useState<Mode>('全部变化');
  const [search, setSearch] = useState('');
  const [amount, setAmount] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  useEffect(() => {
    let stale = false;
    setError('');
    setTarget(null);
    readSlot(targetId)
      .then((doc) => {
        if (stale) return;
        if (doc.slot.id !== targetId || doc.slot.format !== current.slot.format)
          setError('存档格式或槽位已变化，请返回编辑器刷新。');
        else if (doc.password_required) setError('请先在编辑器中解锁此存档，再进行对比。');
        else setTarget(doc);
      })
      .catch((reason) => {
        if (!stale) setError(String(reason));
      });
    return () => {
      stale = true;
    };
  }, [targetId, current, readSlot]);
  const comparison = useMemo(
    () => (target && target.slot.id === targetId ? compareSaves(current, target) : null),
    [target, targetId, current],
  );
  // Swapping the columns only changes direction, not path matching or decimal precision.
  const result = useMemo(
    () =>
      !reverse || !comparison
        ? comparison
        : {
            matched: comparison.matched,
            changes: comparison.changes.map(({ before, after, delta }) => ({
              before: after,
              after: before,
              delta: delta === undefined ? undefined : -delta,
            })),
          },
    [comparison, reverse],
  );
  const invalid = mode === '变化量' && !!amount.trim() && !Number.isFinite(Number(amount));
  const rows = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return (
      result?.changes.filter(({ before, after, delta }) => {
        if (candidates && !candidates.has(before.path)) return false;
        if (mode === '增加' && !(delta !== undefined && delta > 0)) return false;
        if (mode === '减少' && !(delta !== undefined && delta < 0)) return false;
        if (
          mode === '变化量' &&
          (delta === undefined || (amount.trim() && delta !== Number(amount)))
        )
          return false;
        if (
          mode === '指定值' &&
          ((from && valueText(before) !== from) || (to && valueText(after) !== to))
        )
          return false;
        return (
          !query ||
          [before.name, after.name, before.path, valueText(before), valueText(after)].some((text) =>
            text.toLocaleLowerCase().includes(query),
          )
        );
      }) ?? []
    );
  }, [result, search, mode, amount, from, to, candidates]);

  // Reversing columns never changes the slot being edited.
  const currentId = ({ before, after }: (typeof rows)[number]) => (reverse ? after : before).id;
  const fixed = (
    <span className="save-diff-current" title={current.slot.name}>
      {current.slot.name}
    </span>
  );
  const select = (
    <select
      title={slots.find((slot) => slot.id === targetId)?.name}
      aria-label="对比槽位"
      value={targetId}
      onChange={(e) => setTargetId(e.target.value)}
    >
      {slots.map((slot) => (
        <option key={slot.id} value={slot.id}>
          {slot.name}
        </option>
      ))}
    </select>
  );
  return (
    <Modal
      variant="detail"
      className="save-editor save-diff"
      title="对比存档"
      onClose={onClose}
      footer={
        <>
          <p className="muted save-editor-hint">
            只读对比共有简单字段。当前槽位使用已读取的值，不含未保存的修改。
          </p>
          {candidates && (
            <button onClick={() => setCandidates(null)}>取消限定 ({candidates.size})</button>
          )}
          <button
            disabled={!rows.length || rows.length === candidates?.size}
            title="只在本次结果中继续筛选或切换槽位，关闭对比后清除"
            onClick={() => setCandidates(new Set(rows.map((item) => item.before.path)))}
          >
            限定当前结果
          </button>
          <button
            disabled={!rows.length}
            title="在当前存档中只看筛选出的字段"
            onClick={() => onResults(rows.map(currentId))}
          >
            仅看对比结果
          </button>
          <button onClick={onClose} className="primary">
            返回编辑器
          </button>
        </>
      }
    >
      <div className="save-editor-toolbar">
        <span>原存档</span>
        {reverse ? select : fixed}
        <button aria-label="交换对比方向" title="交换对比方向" onClick={() => setReverse(!reverse)}>
          ⇄
        </button>
        <span>目标存档</span>
        {reverse ? fixed : select}
      </div>
      <div className="save-editor-filters">
        <div className="save-editor-tabs" role="group" aria-label="变化筛选">
          {modes.map((item) => (
            <button key={item} aria-pressed={mode === item} onClick={() => setMode(item)}>
              {item}
            </button>
          ))}
        </div>
        {mode === '变化量' && (
          <input
            aria-label="数值变化量"
            aria-invalid={invalid}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder="如 -100"
          />
        )}
        {mode === '指定值' && (
          <>
            <input
              aria-label="原值"
              placeholder="原值"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            →
            <input
              aria-label="目标值"
              placeholder="目标值"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </>
        )}
        <SearchField label="搜索差异" placeholder="搜索差异" value={search} onChange={setSearch} />
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !result ? (
        <p role="status" className="muted">
          正在读取存档…
        </p>
      ) : (
        <>
          <div className="save-diff-columns save-diff-heading">
            <span role="status">
              字段 · {rows.length} / {result.changes.length} 项变化
            </span>
            <span>原值</span>
            <span>目标值</span>
            <span>变化量</span>
            <span>定位</span>
          </div>
          <SaveFieldList
            fields={rows}
            getKey={(change) => change.before.path}
            label="存档差异"
            resetKey={JSON.stringify([
              targetId,
              reverse,
              mode,
              search,
              amount,
              from,
              to,
              candidates?.size,
            ])}
            row={({ before, after, delta }) => (
              <div className="save-editor-field save-diff-columns" key={before.path}>
                <div className="save-editor-field-info">
                  <strong title={before.name}>{before.name}</strong>
                  <span className="muted" title={before.path}>
                    {before.path}
                  </span>
                </div>
                {[before, after].map((field, index) => (
                  <span key={index} title={displayValue(field)}>
                    {displayValue(field)}
                  </span>
                ))}
                {delta === undefined ? (
                  <span className="muted">—</span>
                ) : (
                  <strong className={delta > 0 ? 'increase' : 'decrease'} title={String(delta)}>
                    {delta > 0 ? '+' : ''}
                    {delta}
                  </strong>
                )}
                <button
                  className="save-locate"
                  title={'在 ' + current.slot.name + ' 中定位 ' + before.path}
                  aria-label={'定位 ' + before.name}
                  onClick={() => onLocate(currentId({ before, after }))}
                >
                  <Icon name="next" size={15} />
                </button>
              </div>
            )}
          >
            {!rows.length && (
              <p className="muted save-editor-empty">
                {invalid
                  ? '请输入有效的数值变化量。'
                  : !result.matched
                    ? '没有可按路径对比的共有简单字段。'
                    : !result.changes.length
                      ? '共有简单字段的值相同。'
                      : '没有符合筛选条件的变化。'}
              </p>
            )}
          </SaveFieldList>
        </>
      )}
    </Modal>
  );
}
