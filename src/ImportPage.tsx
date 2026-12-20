import {
  associate,
  initialSelection,
  leaf,
  prepareSelection,
  versionFile,
  type ImportDraft,
} from './importDraft';
import { ImportCandidateCard } from './ImportCandidateCard';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStableVirtualizer } from './useStableVirtualizer';
import { api } from './api';
import { activeJob, useJob } from './useJob';
import { BrowseButton, Modal, Icon, PageHeader, SearchField } from './ui';
import { bytesText, displayVersion, foldCase, gameSearchFields, indexGames } from './library';
import { ProgressBar } from './ProgressBar';
import { ImportDuplicateDialog } from './ImportDuplicateDialog';
import { ImportHistory, isImportRecord } from './ImportHistory';
import { ImportPlanReview } from './ImportPlanReview';
import { suggestedPlayer } from './qsp';
import type {
  Game,
  ImportMatch,
  ImportPlan,
  ImportRecoveryIssue,
  ImportSelection,
  ImportSourceDiscovery,
  ScanCandidate,
  Settings,
  JobPage,
} from './types';

function ImportProgress({ page }: { page: JobPage | null }) {
  const total = page?.overall_total || 0;
  const done = Math.min(total, page?.overall_done || 0);
  const measured = total > 0 && !page?.indeterminate;
  const percent = measured ? Math.floor((done / total) * 100) : null;
  const remaining = page?.remaining_seconds;
  const time =
    remaining == null
      ? null
      : remaining < 1
        ? '不足 1 秒'
        : remaining < 60
          ? `约 ${Math.ceil(remaining)} 秒`
          : `约 ${Math.ceil(remaining / 60)} 分钟`;
  const current = Object.values(page?.active || {}).at(-1);
  return (
    <>
      <div className="import-progress-heading">
        <span>
          {page?.phase || '准备中'} · {page?.processed || 0}/{page?.total || 0} 项
        </span>
        {percent != null && <strong>{percent}%</strong>}
      </div>
      <ProgressBar
        label="导入与更新整体进度"
        value={measured ? done : undefined}
        max={total || 1}
      />
      {page?.current_game && (
        <strong className="import-current-game" title={page.current_game}>
          {page.current_game}
        </strong>
      )}
      <div className="import-transfer-details">
        {!!page?.bytes_total && (
          <span>
            本次传输 {bytesText(page.bytes_done || 0)} / {bytesText(page.bytes_total)}
          </span>
        )}
        {!!page?.transfer_rate && (
          <>
            <span>{bytesText(page.transfer_rate)}/s</span>
            {time && <span>预计传输剩余 {time}</span>}
          </>
        )}
      </div>
      {current && (
        <span className="path" title={current}>
          {current}
        </span>
      )}
    </>
  );
}
export function ImportPage({
  settings,
  games,
  visible,
  locked,
  onActive,
  onUpdated,
  onError,
  onOpenGame,
  recoveryIssues = [],
}: {
  settings: Settings;
  games: Game[];
  visible: boolean;
  locked: boolean;
  onActive: (active: boolean) => void;
  onUpdated: (ids: string[]) => void | Promise<void>;
  onError: (message: string) => void;
  onOpenGame: (id: string) => void;
  recoveryIssues?: ImportRecoveryIssue[];
}) {
  const gamesById = indexGames(games);
  const [candidates, setCandidates] = useState<ScanCandidate[]>([]);
  const [choices, setChoices] = useState<Record<string, ImportDraft>>({});
  const sourcesToConfirm = useRef(new Set<string>());
  const sourceIdentities = useRef(new Map<string, string>());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [matches, setMatches] = useState<Record<string, ImportMatch[]>>({});
  const [scanId, setScanId] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [recycling, setRecycling] = useState(false);
  const [duplicateSource, setDuplicateSource] = useState<string | null>(null);
  const [matching, setMatching] = useState(false);
  const planRevision = useRef(0);
  const [plans, setPlans] = useState<ImportPlan[]>([]);
  const pendingPlans = useMemo(
    () => plans.filter((p) => !['completed', 'withdrawn'].includes(p.status)),
    [plans],
  );
  const plannedSources = useMemo(
    () => new Set(pendingPlans.flatMap((p) => p.items.map((item) => item.selection.source))),
    [pendingPlans],
  );
  const newCandidates = useMemo(
    () => candidates.filter((candidate) => !plannedSources.has(candidate.install_path)),
    [candidates, plannedSources],
  );
  const [planId, setPlanId] = useState<string | null>(null);
  const [view, setView] = useState<'new' | 'completed'>('new');
  const [reviewingPlan, setReviewingPlan] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [refreshingPlans, setRefreshingPlans] = useState(false);
  const [notice, setNotice] = useState('');
  const [sourceReview, setSourceReview] = useState<ImportSourceDiscovery | null>(null);
  const [sourceScopes, setSourceScopes] = useState<Record<string, 'whole' | 'children' | ''>>({});
  const [sourceError, setSourceError] = useState('');
  const [search, setSearch] = useState('');
  const [confirmation, setConfirmation] = useState<'withdraw' | 'clear' | 'rollback' | null>(null);
  const [rollbackIndex, setRollbackIndex] = useState(0);
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const [linkSearch, setLinkSearch] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef<Record<string, number>>({});
  const lastSearch = useRef(search);
  const callbacks = useRef({ onError, onUpdated });
  callbacks.current = { onError, onUpdated };
  const plan = plans.find((p) => p.id === planId);
  const scrollScope = view === 'completed' ? 'import-history' : 'import-new';
  useLayoutEffect(() => {
    if (lastSearch.current !== search) scrollPositions.current[scrollScope] = 0;
    lastSearch.current = search;
    if (visible && scroll.current)
      scroll.current.scrollTop = scrollPositions.current[scrollScope] ?? 0;
  }, [scrollScope, visible, search]);
  function removeSources(sources: Set<string>) {
    if (!sources.size) return;
    for (const source of sources) {
      sourcesToConfirm.current.delete(source);
      sourceIdentities.current.delete(source);
    }
    const keep = (source: string) => !sources.has(source);
    function keepEntries<T>(entries: Record<string, T>) {
      return Object.fromEntries(Object.entries(entries).filter(([source]) => keep(source)));
    }
    setCandidates((current) => current.filter((candidate) => keep(candidate.install_path)));
    setChoices(keepEntries);
    setMatches(keepEntries);
    setSelected((current) => new Set([...current].filter(keep)));
  }
  const job = useJob(
    jobId,
    (changes) => {
      const replaced = new Set<string>();
      for (const candidate of changes) {
        const { install_path: source, import_source_id: nextId } = candidate;
        if (!nextId) continue;
        const previous = sourceIdentities.current.get(source);
        if (previous && previous !== nextId) {
          replaced.add(source);
          sourcesToConfirm.current.add(source);
        }
        sourceIdentities.current.set(source, nextId);
      }
      setCandidates((current) => {
        const byPath = new Map(current.map((c) => [c.install_path, c]));
        for (const c of changes) byPath.set(c.install_path, c);
        return [...byPath.values()];
      });
      setChoices((current) => {
        const next = { ...current };
        for (const c of changes) {
          if (!next[c.install_path] || replaced.has(c.install_path))
            next[c.install_path] = initialSelection(c);
          else if (
            !next[c.install_path].engine_override &&
            next[c.install_path].executable === suggestedPlayer(c) &&
            next[c.install_path].engine === 'Unknown' &&
            c.engine !== 'Unknown'
          )
            next[c.install_path] = {
              ...next[c.install_path],
              engine: c.engine,
              ...(!next[c.install_path].strategyManual && c.engine === 'RPG Developer Bakin'
                ? { mtool_strategy: 'BAKIN' as const }
                : {}),
            };
        }
        return next;
      });
      setSelected(
        (current) =>
          new Set([
            ...current,
            ...changes.filter((c) => !choices[c.install_path]).map((c) => c.install_path),
          ]),
      );
    },
    (result) => {
      if (result.kind === 'import_analysis') {
        setMatching(true);
        void api
          .importMatches(result.id)
          .then((values) => {
            setMatches(values);
            setChoices((current) => {
              const next = { ...current };
              for (const [source, suggestions] of Object.entries(values))
                if (
                  suggestions.length === 1 &&
                  suggestions[0].auto_associate !== false &&
                  next[source] &&
                  !next[source].new_override &&
                  !sourcesToConfirm.current.has(source) &&
                  !next[source].existing_id
                )
                  next[source] = associate(
                    next[source],
                    suggestions[0].id,
                    gamesById.get(suggestions[0].id),
                  );
              return next;
            });
          })
          .catch((e) => callbacks.current.onError(String(e)))
          .finally(() => setMatching(false));
      } else {
        planRevision.current++;
        setRefreshingPlans(true);
        const refresh = ['import_apply', 'import_withdraw', 'import_rollback'].includes(result.kind)
          ? callbacks.current.onUpdated(result.registered_ids)
          : undefined;
        void api
          .importPlans()
          .then((values) => {
            setPlans(values);
            if (result.kind === 'import_plan' && result.status === 'completed') {
              const generated = values.find((p) => p.id === result.id);
              if (!generated) return;
              const sources = new Set(generated.items.map((item) => item.selection.source));
              setSelected(
                (current) => new Set([...current].filter((source) => !sources.has(source))),
              );
              openPlanReview(generated);
            } else if (result.kind === 'import_apply' || result.kind === 'import_rollback') {
              const applied = values.find((p) => p.id === planId);
              if (result.kind === 'import_apply' && applied) {
                removeSources(
                  new Set(
                    applied.items
                      .filter((item) => item.state === 'completed')
                      .map((item) => item.selection.source),
                  ),
                );
              }
              if (applied && ['completed', 'withdrawn'].includes(applied.status)) {
                switchView('completed');
              } else if (applied) {
                openPlanReview(applied, result.error);
              }
              if (
                result.kind === 'import_apply' &&
                result.status === 'completed' &&
                applied?.items.some(
                  (item) =>
                    item.state === 'completed' &&
                    item.mtool_cleanup?.targets.some((target) => target.state !== 'recycled'),
                )
              )
                setNotice(
                  '导入操作已完成，部分随包 MTool 尚未清理。请查看导入记录中的原因与未清理内容。',
                );
            } else if (result.kind === 'import_withdraw') {
              const withdrawn = values.find((p) => p.id === planId);
              if (withdrawn && !['completed', 'withdrawn'].includes(withdrawn.status))
                openPlanReview(withdrawn, result.error);
              else if (withdrawn?.items.some(isImportRecord)) switchView('completed');
            }
          })
          .catch((e) => callbacks.current.onError(String(e)))
          .finally(async () => {
            await refresh;
            setRefreshingPlans(false);
          });
      }
      if (result.error) callbacks.current.onError(result.error);
      else if (result.status === 'completed')
        setNotice(
          result.kind === 'import_analysis'
            ? '分析完成，请选择要导入或更新的游戏。'
            : result.kind === 'import_plan'
              ? ''
              : '本次导入操作已完成。',
        );
    },
    (e) => callbacks.current.onError(e),
  );
  const busy =
    starting ||
    matching ||
    (!!jobId && (!job.page || job.page.id !== jobId || activeJob(job.page)));
  const disabled = busy || picking || recycling || refreshingPlans || locked;
  useEffect(() => {
    onActive(busy || picking || recycling || refreshingPlans);
  }, [busy, picking, recycling, refreshingPlans, onActive]);
  useEffect(() => {
    if (!visible || busy || refreshingPlans) return;
    const revision = planRevision.current;
    let stale = false;
    void api
      .importPlans()
      .then((values) => {
        if (stale || revision !== planRevision.current) return;
        setPlans(values);
      })
      .catch((e) => {
        if (!stale) callbacks.current.onError(String(e));
      });
    return () => {
      stale = true;
    };
  }, [visible]);
  async function action(fn: () => Promise<void>) {
    setStarting(true);
    setNotice('');
    if (reviewingPlan) setReviewError('');
    try {
      await fn();
    } catch (e) {
      if (reviewingPlan) setReviewError(String(e));
      else callbacks.current.onError(String(e));
    } finally {
      setStarting(false);
    }
  }
  async function analyzeSources(sources: string[]) {
    if (!sources.length) return;
    const fresh = new Set(sources);
    const retained = newCandidates.map((c) => c.install_path).filter((path) => !fresh.has(path));
    const id =
      scanId && retained.length
        ? await api.importAnalyze([...fresh], { scanId, sources: retained })
        : await api.importAnalyze([...fresh, ...retained]);
    setPlanId(null);
    setView('new');
    setScanId(id);
    setJobId(id);
  }
  async function choose() {
    let selected: string[];
    setPicking(true);
    try {
      selected = await api.chooseImportSources();
    } catch (error) {
      callbacks.current.onError(String(error));
      return;
    } finally {
      setPicking(false);
    }
    if (!selected.length) return;
    await action(async () => {
      const discovery = await api.discoverImportSources(selected);
      switchView('new');
      if (discovery.choices.length) {
        setSourceReview(discovery);
        setSourceScopes({});
        setSourceError('');
      } else {
        await analyzeSources(discovery.sources);
        if (discovery.warnings.length) setNotice(discovery.warnings.join('；'));
      }
    });
  }
  const candidatesByPath = useMemo(
    () => new Map(candidates.map((candidate) => [candidate.install_path, candidate])),
    [candidates],
  );
  function update(source: string, change: Partial<ImportDraft>) {
    const candidate = candidatesByPath.get(source);
    const previous = choices[source];
    if (
      candidate &&
      previous &&
      !previous.versionManual &&
      ('executable' in change || 'external_player' in change)
    ) {
      const file = versionFile({ ...previous, ...change });
      if (file !== versionFile(previous)) {
        const request = Symbol();
        change = { ...change, versionRequest: request };
        const finish = (version: string) =>
          setChoices((current) => {
            const choice = current[source];
            if (choice?.versionRequest !== request || choice.versionManual) return current;
            return { ...current, [source]: { ...choice, version, versionRequest: undefined } };
          });
        void api
          .suggestVersion(candidate.suggested_title, file)
          .then(([version]) => finish(version))
          .catch((reason) => {
            finish('Unknown');
            onError(String(reason));
          });
      }
    }
    setChoices((current) => ({ ...current, [source]: { ...current[source], ...change } }));
  }
  function changeAssociation(source: string, id: string | null) {
    sourcesToConfirm.current.delete(source);
    setChoices((current) => ({
      ...current,
      [source]: associate(
        current[source],
        id,
        gamesById.get(id ?? ''),
        candidatesByPath.get(source),
      ),
    }));
  }
  const sortedCandidates = useMemo(
    () =>
      [...newCandidates].sort((a, b) =>
        a.suggested_title.localeCompare(b.suggested_title, 'zh-CN'),
      ),
    [newCandidates],
  );
  const searchKey = foldCase(search.trim());
  const rows = useMemo(() => {
    if (!searchKey) return sortedCandidates;
    return sortedCandidates.filter((candidate) => {
      const choice = choices[candidate.install_path];
      return [
        candidate.suggested_title,
        candidate.install_path,
        choice?.version,
        choice?.title,
        choice?.external_player?.game_file,
        choice?.executable,
      ].some((value) => value && foldCase(value).includes(searchKey));
    });
  }, [sortedCandidates, choices, searchKey]);
  const count = view === 'new' ? rows.length : 0;
  const virtual = count > 50;
  const itemKey = useMemo(() => (index: number) => rows[index].install_path, [rows]);
  const { virtualizer, scrolling } = useStableVirtualizer(
    {
      count,
      getScrollElement: () => scroll.current,
      estimateSize: () => 190,
      overscan: 5,
      enabled: virtual && visible,
      getItemKey: itemKey,
      initialOffset: () => scrollPositions.current[scrollScope] ?? 0,
    },
    scrollScope,
  );
  const indices = virtual
    ? virtualizer.getVirtualItems().map((v) => ({ index: v.index, start: v.start, size: v.size }))
    : Array.from({ length: count }, (_, index) => ({ index, start: 0, size: 0 }));
  const recordCount = useMemo(
    () =>
      plans.reduce(
        (count, plan) =>
          plan.items.reduce((sum, item) => sum + Number(isImportRecord(item)), count),
        0,
      ),
    [plans],
  );
  function switchView(next: typeof view) {
    setView(next);
    setSearch('');
  }
  function openPlanReview(review: ImportPlan, error?: string | null) {
    setPlanId(review.id);
    setReviewError(error && !review.items.some((item) => item.error === error) ? error : '');
    setReviewingPlan(true);
  }
  async function returnToDraft(reviewed: ImportPlan) {
    await api.discardImportPlan(reviewed.id);
    const selections = reviewed.items.map((item) => item.selection);
    setChoices((current) => ({
      ...Object.fromEntries(selections.map((selection) => [selection.source, selection])),
      ...current,
    }));
    setSelected(
      (current) => new Set([...current, ...selections.map((selection) => selection.source)]),
    );
    planRevision.current++;
    setPlans((current) => current.filter((p) => p.id !== reviewed.id));
    setReviewingPlan(false);
    setPlanId(null);
    switchView('new');
    const toAnalyze = reviewed.items.flatMap(({ selection: { source }, import_source_id: id }) => {
      if (id && sourceIdentities.current.get(source) !== id) {
        sourceIdentities.current.set(source, id);
        return [source];
      }
      return candidatesByPath.has(source) ? [] : [source];
    });
    if (toAnalyze.length) {
      try {
        await analyzeSources(toAnalyze);
      } catch (error) {
        callbacks.current.onError(String(error));
      }
    }
  }
  async function applyPlan(id: string, withdraw = false) {
    const job = await api.importApply(id, withdraw);
    setReviewingPlan(false);
    setJobId(job);
  }
  const { validSelections, unresolvedMatches, missingLaunchFiles, selectionIssue } = useMemo(() => {
    const validSelections: ImportSelection[] = [];
    let unresolvedMatches = 0,
      missingLaunchFiles = 0,
      selectionIssue = '';
    for (const { install_path: source } of newCandidates) {
      const choice = choices[source];
      if (!selected.has(source) || !choice) continue;
      const { selection, issue } = prepareSelection(
        choice,
        gamesById.get(choice.existing_id ?? ''),
      );
      selectionIssue ||= issue;
      validSelections.push(selection);
      if (
        !choice.existing_id &&
        !choice.new_override &&
        (sourcesToConfirm.current.has(source) || matches[source]?.length)
      )
        unresolvedMatches++;
      if (choice.external_player ? !choice.external_player.game_file : !choice.executable)
        missingLaunchFiles++;
    }
    return { validSelections, unresolvedMatches, missingLaunchFiles, selectionIssue };
  }, [newCandidates, choices, selected, matches, gamesById]);
  const planBlockReason = unresolvedMatches
    ? `还有 ${unresolvedMatches} 项需要确认关联，请选择已有游戏或“改为新游戏”。`
    : missingLaunchFiles
      ? `还有 ${missingLaunchFiles} 项需要选择启动文件。`
      : selectionIssue || '';
  const linkRecommendations = linkSource ? matches[linkSource] : undefined;
  const linkGames = useMemo(() => {
    if (!linkSource) return [];
    const ranked = new Set((linkRecommendations ?? []).map((match) => match.id));
    return [
      ...[...ranked].map((id) => gamesById.get(id)).filter((game) => game !== undefined),
      ...games.filter((game) => !ranked.has(game.id)),
    ];
  }, [games, gamesById, linkRecommendations, linkSource]);
  const manualGames = useMemo(() => {
    const needle = foldCase(linkSearch);
    const found = needle
      ? linkGames.filter((game) =>
          gameSearchFields(game).some((value) => foldCase(value).includes(needle)),
        )
      : linkGames;
    return found.slice(0, 50);
  }, [linkGames, linkSearch]);
  return (
    <section className="import-page batch-import" hidden={!visible} aria-label="批量导入游戏">
      <PageHeader
        icon="import"
        title="导入游戏"
        description="批量导入新游戏，或关联已有游戏更新版本。内部存档可保留，旧版本移入回收站。"
      >
        <div className="header-actions">
          <BrowseButton
            className="primary"
            disabled={disabled || !!recoveryIssues.length}
            onClick={() => void choose()}
          >
            添加文件夹
          </BrowseButton>
        </div>
      </PageHeader>
      {!!recoveryIssues.length && (
        <section className="import-recovery-notice" role="alert" aria-label="导入记录恢复提示">
          <strong>有 {recoveryIssues.length} 条导入记录需要检查</strong>
          <p>
            游戏文件和原始记录均已保留。导入文件操作、删除及目录关联暂时停用；可查看正常任务。修复记录后重新打开管理器。
          </p>
          <details>
            <summary>查看记录详情</summary>
            <div className="recovery-records">
              {recoveryIssues.map((issue) => (
                <p key={issue.record}>
                  <strong>{issue.record}</strong>
                  <br />
                  {issue.message}
                </p>
              ))}
            </div>
          </details>
          <BrowseButton onClick={() => void action(() => api.openImportRecords())}>
            打开记录文件夹
          </BrowseButton>
        </section>
      )}
      <div className="library-toolbar import-toolbar">
        <SearchField
          label="导入搜索"
          placeholder="搜索游戏、来源目录或版本"
          value={search}
          onChange={setSearch}
        />
        <div className="import-tabs" role="tablist" aria-label="导入分类">
          {(
            [
              ['new', '新的导入', newCandidates.length],
              ['completed', '导入记录', recordCount],
            ] as const
          ).map(([key, label, total]) => (
            <button
              key={key}
              id={`import-tab-${key}`}
              role="tab"
              tabIndex={view === key ? 0 : -1}
              aria-selected={view === key}
              disabled={disabled}
              aria-controls="import-content"
              onClick={() => switchView(key)}
              onKeyDown={(event) => {
                const next =
                  event.key === 'ArrowRight' || event.key === 'ArrowLeft'
                    ? key === 'new'
                      ? 'completed'
                      : 'new'
                    : event.key === 'Home'
                      ? 'new'
                      : event.key === 'End'
                        ? 'completed'
                        : null;
                if (next) {
                  event.preventDefault();
                  switchView(next);
                  document.getElementById(`import-tab-${next}`)?.focus();
                }
              }}
            >
              {label}
              {total > 0 ? ` (${total})` : ''}
            </button>
          ))}
        </div>
      </div>
      {!!pendingPlans.length && (
        <div className="import-plan-list" aria-label="未完成的导入">
          {pendingPlans.map((pending) => (
            <button key={pending.id} disabled={disabled} onClick={() => openPlanReview(pending)}>
              {pending.status === 'preview' ? '查看导入预览' : '恢复未完成导入'} ·{' '}
              {pending.items[0]?.selection.title || '导入计划'} · {pending.items.length} 项
            </button>
          ))}
        </div>
      )}
      {view === 'new' && !!rows.length && (
        <div className="import-selection-bar">
          <label>
            <input
              type="checkbox"
              disabled={disabled}
              checked={rows.every((c) => selected.has(c.install_path))}
              onChange={(e) =>
                setSelected((current) => {
                  const next = new Set(current);
                  for (const c of rows) {
                    if (e.target.checked) next.add(c.install_path);
                    else next.delete(c.install_path);
                  }
                  return next;
                })
              }
            />
            选择当前搜索结果
          </label>
          <span>
            已选 {validSelections.length} / {newCandidates.length} 项
          </span>
        </div>
      )}
      {view === 'completed' ? (
        <ImportHistory
          plans={plans}
          games={games}
          search={search}
          visible={visible}
          disabled={disabled}
          rollbackDisabled={disabled || !!recoveryIssues.length}
          initialOffset={scrollPositions.current['import-history'] ?? 0}
          onScrollOffset={(offset) => {
            scrollPositions.current['import-history'] = offset;
          }}
          onOpenGame={onOpenGame}
          onRollback={(id, index) => {
            setPlanId(id);
            setRollbackIndex(index);
            setConfirmation('rollback');
          }}
          onRetryCleanup={(id) =>
            void action(async () => {
              setPlanId(id);
              setJobId(await api.importApply(id));
            })
          }
        />
      ) : (
        <div
          className="import-scroll"
          id="import-content"
          ref={scroll}
          onScroll={(event) => {
            if (visible) scrollPositions.current[scrollScope] = event.currentTarget.scrollTop;
          }}
          role="tabpanel"
          aria-labelledby={`import-tab-${view}`}
          aria-label="导入游戏列表"
        >
          {!count && (
            <div className="empty">
              <h3>{search ? '没有匹配结果' : '选择要整理到游戏库的新游戏'}</h3>
              <p>
                可选择单个游戏或装有多个游戏的文件夹，也支持多选。自动识别后确认移动，游戏文件与存档完整保留。
              </p>
            </div>
          )}
          <div
            style={
              virtual ? { height: virtualizer.getTotalSize(), position: 'relative' } : undefined
            }
          >
            {indices.map(({ index, start, size }) => {
              const candidate = rows[index];
              const source = candidate.install_path;
              const choice = choices[source];
              if (!choice) return null;
              const existing = gamesById.get(choice.existing_id ?? '');
              return (
                <div
                  key={source}
                  data-index={index}
                  ref={virtual ? virtualizer.measureElement : undefined}
                  className={virtual ? 'import-virtual-row' : undefined}
                  style={
                    virtual
                      ? {
                          transform: `translateY(${start}px)`,
                          height: scrolling ? size : undefined,
                          overflow: scrolling ? 'clip' : undefined,
                        }
                      : undefined
                  }
                >
                  <ImportCandidateCard
                    candidate={candidate}
                    choice={choice}
                    existing={existing}
                    recommendations={matches[source]}
                    sourceReplaced={sourcesToConfirm.current.has(source)}
                    hasMtool={!!settings.mtool_root}
                    disabled={disabled}
                    selected={selected.has(source)}
                    onSelect={(checked) =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (checked) next.add(source);
                        else next.delete(source);
                        return next;
                      })
                    }
                    update={(change) => update(source, change)}
                    action={action}
                    onError={onError}
                    canLink={games.length > 0}
                    canDelete={!!scanId && !recoveryIssues.length}
                    onAssociate={(id) => changeAssociation(source, id)}
                    onLink={() => {
                      setLinkSource(source);
                      setLinkSearch('');
                    }}
                    onDelete={() => setDuplicateSource(source)}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="import-bottom">
        <div
          className={`import-progress${!busy && view === 'new' ? ' import-status' : ''}`}
          role="status"
        >
          {busy ? (
            <ImportProgress page={job.page} />
          ) : (
            <span>
              {notice ||
                (view === 'completed'
                  ? `共 ${recordCount} 条导入记录 · 最新在前`
                  : `目标：${settings.game_root || '请先在设置中选择游戏库目录'}`)}
            </span>
          )}
          {!busy && view === 'new' && (
            <span
              className="import-plan-block-reason"
              id="import-plan-block-reason"
              aria-hidden={!planBlockReason}
              title={planBlockReason || undefined}
            >
              {planBlockReason || '\u00a0'}
            </span>
          )}
        </div>
        <div className="header-actions">
          {busy ? (
            <button
              disabled={matching || job.page?.status === 'cancel_requested' || !jobId}
              onClick={() =>
                void action(async () => {
                  await api.cancel(jobId!);
                  job.markCancelling();
                })
              }
            >
              {job.page?.status === 'cancel_requested' ? '正在停止…' : '取消任务'}
            </button>
          ) : view === 'new' ? (
            <>
              <button
                disabled={disabled || !newCandidates.length}
                onClick={() => setConfirmation('clear')}
              >
                清空分析结果
              </button>
              <button
                className="primary import-generate-plan"
                disabled={
                  disabled ||
                  !!recoveryIssues.length ||
                  !scanId ||
                  !validSelections.length ||
                  !settings.game_root ||
                  !!planBlockReason
                }
                aria-describedby={planBlockReason ? 'import-plan-block-reason' : undefined}
                title={planBlockReason || undefined}
                onClick={() =>
                  void action(async () =>
                    setJobId(
                      await api.importPlan(
                        scanId!,
                        validSelections.map((selection) => ({
                          ...selection,
                          saves_confirmed: !!selection.existing_id,
                        })),
                      ),
                    ),
                  )
                }
              >
                <Icon name="list" size={16} />
                预览导入与更新（{validSelections.length}）
              </button>
            </>
          ) : null}
        </div>
      </div>
      {visible && reviewingPlan && plan && !confirmation && (
        <ImportPlanReview
          plan={plan}
          disabled={disabled || !!recoveryIssues.length}
          busy={busy}
          error={reviewError}
          onClose={() => setReviewingPlan(false)}
          onEdit={() => void action(() => returnToDraft(plan))}
          onApply={() => void action(() => applyPlan(plan.id))}
          onWithdraw={() => setConfirmation('withdraw')}
        />
      )}
      {duplicateSource && scanId && choices[duplicateSource]?.existing_id && (
        <ImportDuplicateDialog
          key={duplicateSource}
          scanId={scanId}
          source={duplicateSource}
          existingId={choices[duplicateSource].existing_id!}
          version={choices[duplicateSource].version}
          onClose={() => setDuplicateSource(null)}
          onBusy={setRecycling}
          onRecycled={() => {
            removeSources(new Set([duplicateSource]));
            setDuplicateSource(null);
            setNotice('导入副本已移入回收站，库中游戏保留。');
          }}
        />
      )}
      {sourceReview && (
        <Modal
          variant="confirm"
          className="modal-source-scope"
          showClose={false}
          title="确认文件夹范围"
          onClose={() => {
            if (!starting) setSourceReview(null);
          }}
        >
          <p className="source-scope-hint">请选择导入范围。此步仅分析，不移动文件。</p>
          {sourceReview.choices.map((choice) => (
            <div className="source-scope" key={choice.root}>
              <strong>{leaf(choice.root)}</strong>
              <span className="path">{choice.root}</span>
              <div
                className="source-scope-options"
                role="radiogroup"
                aria-label={`导入范围：${choice.root}`}
              >
                {(['whole', 'children'] as const).map((scope) => (
                  <label
                    className={`source-scope-option${sourceScopes[choice.root] === scope ? ' selected' : ''}`}
                    key={scope}
                  >
                    <input
                      type="radio"
                      name={`source-scope-${choice.root}`}
                      value={scope}
                      checked={sourceScopes[choice.root] === scope}
                      disabled={starting}
                      onChange={() =>
                        setSourceScopes((current) => ({ ...current, [choice.root]: scope }))
                      }
                    />
                    <Icon name={scope === 'whole' ? 'folder' : 'grid'} size={18} />
                    <span>
                      {scope === 'whole'
                        ? '整个文件夹作为一个游戏'
                        : `分别导入里面的 ${choice.children.length} 个游戏`}
                    </span>
                  </label>
                ))}
              </div>
              <details>
                <summary>识别到的游戏文件夹</summary>
                {choice.children.map((child) => (
                  <p className="path" key={child}>
                    {leaf(child)}
                  </p>
                ))}
              </details>
            </div>
          ))}
          {sourceReview.warnings.map((warning) => (
            <p className="muted" key={warning}>
              {warning}
            </p>
          ))}
          {sourceError && (
            <p className="error" role="alert">
              {sourceError}
            </p>
          )}
          <div className="confirmation-actions">
            <button disabled={starting} onClick={() => setSourceReview(null)}>
              取消
            </button>
            <button
              className="primary"
              disabled={
                starting ||
                locked ||
                sourceReview.choices.some((choice) => !sourceScopes[choice.root])
              }
              onClick={() =>
                void action(async () => {
                  const sources = [
                    ...sourceReview.sources,
                    ...sourceReview.choices.flatMap((choice) =>
                      sourceScopes[choice.root] === 'whole' ? [choice.root] : choice.children,
                    ),
                  ];
                  setSourceError('');
                  try {
                    await analyzeSources(sources);
                  } catch (error) {
                    setSourceError(String(error));
                    return;
                  }
                  setSourceReview(null);
                })
              }
            >
              开始分析
            </button>
          </div>
        </Modal>
      )}
      {confirmation && (
        <Modal
          variant="confirm"
          showClose={false}
          title={
            confirmation === 'rollback'
              ? '确认回退旧版本'
              : confirmation === 'withdraw'
                ? '撤回未登记项'
                : '清空分析结果'
          }
          onClose={() => setConfirmation(null)}
        >
          <p className="confirmation-copy">
            {confirmation === 'rollback'
              ? '从回收站恢复旧版本，当前版本移入回收站。\n当前内部存档带回旧版；回收站已清空时无法回退。'
              : confirmation === 'withdraw'
                ? '恢复未登记项，已入库游戏保留。\n仅移除已验证的暂存副本，变化的文件保留。'
                : '仅清空本次分析与选择，不处理任何游戏文件。'}
          </p>
          <div className="confirmation-actions">
            <button onClick={() => setConfirmation(null)}>取消</button>
            <button
              className="warning"
              disabled={disabled || (confirmation !== 'clear' && !!recoveryIssues.length)}
              onClick={() => {
                const mode = confirmation;
                setConfirmation(null);
                if (mode === 'clear') {
                  sourcesToConfirm.current.clear();
                  sourceIdentities.current.clear();
                  setCandidates([]);
                  setChoices({});
                  setSelected(new Set());
                  setScanId(null);
                } else if (plan && mode === 'rollback')
                  void action(async () =>
                    setJobId(await api.rollbackVersion(plan.id, rollbackIndex)),
                  );
                else if (plan) void action(() => applyPlan(plan.id, true));
              }}
            >
              {confirmation === 'rollback' ? '确认回退' : '确认'}
            </button>
          </div>
        </Modal>
      )}
      {linkSource && (
        <Modal
          variant="confirm"
          className="modal-import-link"
          title="关联已有游戏"
          onClose={() => setLinkSource(null)}
        >
          <p>选择要更新的游戏。编号与历史保留，名称和目录默认采用新版本，可在生成计划前修改。</p>
          <SearchField
            label="关联游戏搜索"
            placeholder="搜索名称、别名或路径"
            value={linkSearch}
            onChange={setLinkSearch}
          />
          <div className="import-link-list">
            {manualGames.map((g) => (
              <button
                key={g.id}
                onClick={() => {
                  changeAssociation(linkSource, g.id);
                  setLinkSource(null);
                }}
              >
                <strong title={g.display_title}>{g.display_title}</strong>
                <span className="path" title={g.install_path}>
                  {displayVersion(g.current_version)} · {g.install_path}
                </span>
              </button>
            ))}
          </div>
          <p className="muted import-link-hint">最多显示 50 项，可搜索缩小范围。</p>
        </Modal>
      )}
    </section>
  );
}
