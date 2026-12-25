import { GameIconButton } from './GameIcon';
import { LaunchButton, launchBlockReason } from './LaunchButton';
import { DiscardConfirmation } from './DiscardConfirmation';
import { useSelectionMotion, useExitMotion } from './motion';
import { supportsLaunchArguments, launchArgumentsError } from './launchArguments';
import { LaunchArgumentsField } from './LaunchArgumentsField';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from './api';
import { launchConfiguration, sameLaunch, mergeDetailDraft } from './gameSync';
import { useSaveFeedback, useNotifications, SaveSuccessMark } from './notifications';
import { Warnings, Icon, Modal, engineTone, CodeBlock, PathInput, BrowseButton } from './ui';
import {
  optional,
  displayVersion,
  formatTime,
  launchFileKind,
  launchFileParent,
  versionInput,
} from './library';
import { TaskProgress } from './TaskBanner';
import type {
  Game,
  LibraryTag,
  PlayStatus,
  DeleteReport,
  GameEdit,
  LaunchConfiguration,
  JobPage,
  ScanCandidate,
  SaveHint,
  Settings,
  LibraryPathCheck,
  VersionHistory,
} from './types';
import { GameMaintenance, PathBadge } from './maintenance';
import { MToolConfiguration } from './MToolConfiguration';
import { ImportMemories } from './ImportMemories';
import { QspConfiguration } from './QspConfiguration';
import { EngineSelect } from './EngineSelect';
import { FolderErrorDialog } from './FolderErrorDialog';
import { SaveDiscovery } from './SaveDiscovery';
import { pathKey } from './paths';
import { RenpyAppdataCleanup } from './RenpyAppdataCleanup';
import { appendTag } from './tags';
import { TagEditor } from './LibraryOrganization';
import { useWindowCloseGuard } from './windowClose';
import { PlayBadge, LaunchBadge, PlayStatusControl } from './gameStatus';
import { isQspFile, localQsp, qspLaunch } from './qsp';

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
function DetailTitle({ title, version }: { title: string; version: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [label, setLabel] = useState(title);
  useLayoutEffect(() => {
    const element = heading.current;
    if (!element) return;
    const fit = () => {
      const width = element.clientWidth;
      if (!width) return;
      // Measure the name and inline version together so both fit within two lines.
      const probe = element.cloneNode(true) as HTMLHeadingElement;
      Object.assign(probe.style, {
        position: 'absolute',
        visibility: 'hidden',
        pointerEvents: 'none',
        width: `${width}px`,
        minHeight: '0',
        height: 'auto',
      });
      probe.setAttribute('aria-hidden', 'true');
      element.parentElement!.append(probe);
      const name = probe.querySelector('.detail-name')!;
      const characters = Array.from(title);
      const limit = Math.min(characters.length, 60);
      const height = parseFloat(getComputedStyle(element).lineHeight) * 2 + 1;
      const candidate = (length: number) =>
        characters.slice(0, length).join('').trimEnd() + (length < characters.length ? '…' : '');
      let low = 0;
      let high = limit;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        name.textContent = candidate(middle);
        if (probe.getBoundingClientRect().height <= height) low = middle;
        else high = middle - 1;
      }
      probe.remove();
      setLabel(candidate(low));
    };
    fit();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    observer?.observe(element);
    window.addEventListener('resize', fit);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [title, version]);
  return (
    <h1 ref={heading} title={title}>
      <span className="detail-name">{label}</span>{' '}
      <span className="mode detail-version-badge">
        <Icon name="tag" size={18} />
        {displayVersion(version)}
      </span>
    </h1>
  );
}

export function GameDetail({
  game,
  libraryTags,
  onManageTags,
  settings,
  pathCheck,
  onRemoved,
  onDeleted,
  onRelocated,
  analysis,
  analysisNotice,
  analysisJob,
  analyzing,
  analysisLocked,
  onAnalyze,
  onCancelAnalysis,
  launching,
  launchProgressVisible,
  onPlay,
  statusLocked,
  onStatusChange,
  onSavePathsChanged,
  onSaved,
  onClose,
}: {
  game: Game;
  libraryTags: LibraryTag[];
  onManageTags: () => void;
  settings: Settings;
  pathCheck?: LibraryPathCheck;
  onRemoved: () => Promise<void>;
  onDeleted: (report: DeleteReport) => void;
  onRelocated: (game: Game) => void;
  analysis: ScanCandidate | null;
  analysisNotice: string;
  analysisJob: JobPage | null;
  analyzing: boolean;
  analysisLocked: boolean;
  onAnalyze: () => Promise<void>;
  onCancelAnalysis: () => Promise<void>;
  launching: boolean;
  launchProgressVisible: boolean;
  onPlay: (configuration: LaunchConfiguration) => Promise<void>;
  statusLocked: boolean;
  onStatusChange: (status: PlayStatus) => Promise<PlayStatus>;
  onSavePathsChanged: (game: Game) => void;
  onSaved: (game: Game) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<GameEdit>({
    ...game,
    mtool_strategy: game.mtool_strategy ?? 'INJECT',
    launch_arguments: game.launch_arguments ?? '',
  });
  const beforeQsp = useRef<GameEdit | null>(null);
  const beforeTyping = useRef<GameEdit | null>(null);
  const previousGame = useRef(game);
  useEffect(() => {
    const before = previousGame.current;
    previousGame.current = game;
    if (beforeQsp.current) beforeQsp.current = mergeDetailDraft(beforeQsp.current, before, game);
    setDraft((current) => mergeDetailDraft(current, before, game));
  }, [game]);
  const [tagInput, setTagInput] = useState('');
  const previousTags = useRef(libraryTags);
  useEffect(() => {
    const previous = previousTags.current;
    previousTags.current = libraryTags;
    setDraft((current) => {
      const tags = (current.tags ?? []).flatMap((tag) => {
        const updated = libraryTags.find((value) => value.id === tag.id);
        if (updated) return [updated];
        return tag.id && previous.some((value) => value.id === tag.id) ? [] : [tag];
      });
      return tags.length === current.tags?.length &&
        tags.every((tag, i) => tag.id === current.tags?.[i].id && tag.name === current.tags[i].name)
        ? current
        : { ...current, tags };
    });
  }, [libraryTags]);
  const formId = useId();
  const detailTabs = [
    ['basic', '基础信息', 'info'],
    ['launch', '启动配置', 'play'],
    ['saves', '存档位置', 'save'],
    ['aliases', '别名管理', 'tag'],
    ['records', '记录与管理', 'clock'],
  ] as const;
  type DetailTab = (typeof detailTabs)[number][0];
  const [detailTab, setDetailTab] = useState<DetailTab>('basic');
  const tabList = useSelectionMotion(detailTab);
  const exit = useExitMotion<HTMLDialogElement>(onClose);
  const detailForm = useRef<HTMLFormElement>(null);
  const tabScroll = useRef<Partial<Record<DetailTab, number>>>({});
  useLayoutEffect(() => {
    const body = detailForm.current?.closest<HTMLElement>('.modal-body');
    if (body) body.scrollTop = tabScroll.current[detailTab] ?? 0;
  }, [detailTab]);
  function selectDetailTab(tab: DetailTab) {
    if (tab === detailTab) return;
    const body = detailForm.current?.closest<HTMLElement>('.modal-body');
    if (body) tabScroll.current[detailTab] = body.scrollTop;
    setDetailTab(tab);
  }
  const panelProps = (tab: DetailTab) => ({
    id: `${formId}-${tab}-panel`,
    role: 'tabpanel',
    'aria-labelledby': `${formId}-${tab}-tab`,
    hidden: detailTab !== tab,
    'data-detail-tab': tab,
  });
  const pendingStatus = useRef<Promise<PlayStatus> | null>(null);
  const [aliases, setAliases] = useState(game.aliases.join('\n'));
  const [saves, setSaves] = useState(game.save_paths.join('\n'));
  const [saveToOpen, setSaveToOpen] = useState('');
  const [SaveEditor, setSaveEditor] = useState<typeof import('./SaveEditor').SaveEditor | null>(
    null,
  );
  const [openingEditor, setOpeningEditor] = useState(false);
  const editorSaveBaseline = useRef<string | null>(null);
  async function openSaveEditor() {
    if (openingEditor) return;
    setOpeningEditor(true);
    try {
      if (pendingStatus.current) await pendingStatus.current;
      editorSaveBaseline.current = saves;
      const editor = await import('./SaveEditor');
      setSaveEditor(() => editor.SaveEditor);
    } catch (reason) {
      setMessage('无法打开存档编辑器，请重试。' + String(reason));
    } finally {
      setOpeningEditor(false);
    }
  }
  const saveLocations = lines(saves);
  const searchScope = JSON.stringify([
    game.install_path,
    game.engine,
    game.working_directory,
    game.launch_type,
    game.main_executable,
    game.mtool_target_exe,
  ]);
  const [quickResult, setQuickResult] = useState<{
    scope: string;
    analysis: ScanCandidate | null;
    hints: SaveHint[];
  } | null>(null);
  const [searchingSaves, setSearchingSaves] = useState(false);
  const quick =
    quickResult?.scope === searchScope && quickResult.analysis === analysis ? quickResult : null;
  async function findSaveLocations() {
    setSearchingSaves(true);
    await run(async () => {
      const hints = await api.findSaveLocations(game.id);
      setQuickResult({ scope: searchScope, analysis, hints });
      setMessage(
        hints.length
          ? '快速查找完成，请核对候选位置。'
          : '未找到存档位置，可通过一次游戏内存档定位。',
      );
    });
    setSearchingSaves(false);
  }
  function appendSaveDraft(path: string) {
    setSaves((current) => {
      const paths = lines(current);
      return paths.some((p) => pathKey(p) === pathKey(path))
        ? current
        : [...paths, path].join('\n');
    });
  }
  function persistCandidate(path: string) {
    void run(async () => {
      const saved = await api.addSaveLocation(game.id, path);
      appendSaveDraft(path);
      onSavePathsChanged(saved);
      setSaved('存档位置已自动保存。');
    }, '正在保存存档位置…');
  }
  const selectedSave = saveLocations.includes(saveToOpen) ? saveToOpen : saveLocations[0];
  const previousSaves = useRef(game.save_paths.join('\n'));
  useEffect(() => {
    const previous = previousSaves.current;
    const next = game.save_paths.join('\n');
    setSaves((current) => (current === previous ? next : current));
    previousSaves.current = next;
  }, [game.save_paths]);
  const [history, setHistory] = useState<string[]>([]);
  const [versions, setVersions] = useState<VersionHistory[]>([]);
  const [versionError, setVersionError] = useState('');
  useEffect(() => {
    let stale = false;
    setVersionError('');
    void api
      .versionHistory(game.id)
      .then((values) => {
        if (!stale) setVersions(values);
      })
      .catch((error) => {
        if (!stale) setVersionError(String(error));
      });
    return () => {
      stale = true;
    };
  }, [game.id, game.current_version]);
  const [historyError, setHistoryError] = useState('');
  useEffect(() => {
    let stale = false;
    setHistoryError('');
    api
      .launchHistory(game.id)
      .then((times) => {
        if (!stale) setHistory(times);
      })
      .catch((reason) => {
        if (!stale) setHistoryError(String(reason));
      });
    return () => {
      stale = true;
    };
  }, [game.id, game.last_launched_at]);
  const [debugText, setDebugText] = useState('');
  useEffect(() => {
    setDebugText('');
  }, [
    draft.engine,
    draft.mtool_strategy,
    draft.main_executable,
    draft.mtool_target_exe,
    draft.mtool_loader,
    draft.working_directory,
    settings,
  ]);
  const [requestBusy, setBusy] = useState(false);
  const [maintenanceBusy, setMaintenanceBusy] = useState(false);
  const [folderError, setFolderError] = useState<string | null>(null);
  const busy = requestBusy || maintenanceBusy;
  const { notice: detailNotice, setToast: setMessage, setSaved } = useNotifications();
  const beginSaveFeedback = useSaveFeedback(setMessage, setSaved);
  const [confirmClose, setConfirmClose] = useState(false);
  const fixedDirectory = draft.launch_type === 'MTOOL' && draft.mtool_strategy === 'BAKIN';
  const edit = {
    ...draft,
    working_directory: fixedDirectory ? '.' : draft.working_directory,
    launch_arguments:
      !supportsLaunchArguments(draft) && launchArgumentsError(draft.launch_arguments)
        ? game.launch_arguments
        : draft.launch_arguments,
    play_status: game.play_status,
    tags: appendTag(draft.tags ?? [], tagInput, libraryTags),
    aliases: lines(aliases),
    save_paths: lines(saves),
  };
  const configuration = launchConfiguration(edit);
  const analysisBaseline = useRef<{
    launch: LaunchConfiguration;
    engine: string;
    saves: string;
  } | null>(null);
  const previousAnalysis = useRef(analysis);
  const recommendation = analysis?.recommended_launch;
  function useAnalysisConfiguration() {
    const next = recommendation;
    if (!next) return;
    beforeQsp.current = null;
    setDraft((current) => ({
      ...current,
      ...next,
      mtool_strategy: next.mtool_strategy ?? current.mtool_strategy,
      launch_arguments: current.launch_arguments,
    }));
    setMessage('已填入推荐配置，请检查后保存资料。');
  }
  function chooseAnalyzedExecutable(executable: string) {
    setDraft((current) => ({
      ...current,
      main_executable: executable,
      ...(current.launch_type === 'MTOOL'
        ? { mtool_target_exe: executable }
        : current.launch_type === 'DIRECT'
          ? { working_directory: launchFileParent(executable) }
          : {}),
    }));
    setDebugText('');
  }
  useEffect(() => {
    if (previousAnalysis.current === analysis) return;
    previousAnalysis.current = analysis;
    const baseline = analysisBaseline.current;
    analysisBaseline.current = null;
    if (!baseline || analysis?.status !== 'ready') return;
    if (
      JSON.stringify(baseline.launch) !== JSON.stringify(configuration) ||
      baseline.engine !== draft.engine
    ) {
      setMessage('分析完成；当前启动配置已修改，可手动使用分析结果。');
      return;
    }
    const detectedPaths = analysis.save_paths ?? [];
    const existing = lines(baseline.saves);
    const keys = new Set(existing.map(pathKey));
    const additions = detectedPaths.filter((p) => !keys.has(pathKey(p)));
    const fillSaves =
      saves === baseline.saves &&
      additions.length > 0 &&
      (!existing.length ||
        ((draft.engine === "Ren'Py" || analysis.engine === "Ren'Py") &&
          baseline.saves === game.save_paths.join('\n')));
    if (fillSaves) setSaves([...existing, ...additions].join('\n'));
    if ((analysis.review_launch || launchChanged) && recommendation) {
      setMessage('已保留手动启动配置，可在「启动配置」中查看推荐。');
    } else if (recommendation) {
      useAnalysisConfiguration();
      setMessage('已填入分析结果，请检查后保存资料。');
    } else if (fillSaves) {
      setMessage('已识别存档位置，请检查后保存资料。');
    } else if (!analysis.save_hints?.length && !analysis.qsp) {
      setMessage('未找到明确的启动入口，请在「启动配置」中手动选择。');
    }
    if (analysis.save_hints?.length && !analysis.review_launch) {
      setMessage('分析完成，可在「存档位置」查看匹配依据并选择位置。');
    }
  }, [analysis]);
  const launchChanged = !sameLaunch(edit, game);
  // A check of the saved launch file must not block a newly selected file.
  // The backend validates the current paths again before executing anything.
  const launchCheck =
    !launchChanged || pathCheck?.state === 'missing_directory' ? pathCheck : undefined;
  const changedTabs: Record<DetailTab, boolean> = {
    basic:
      (['canonical_title', 'display_title', 'current_version', 'engine'] as const).some(
        (key) => draft[key] !== game[key],
      ) ||
      !!tagInput.trim() ||
      JSON.stringify(draft.tags ?? []) !== JSON.stringify(game.tags),
    launch: launchChanged,
    aliases: aliases !== game.aliases.join('\n'),
    saves: saves !== game.save_paths.join('\n'),
    records: false,
  };
  const dirty = Object.values(changedTabs).some(Boolean);
  const copiedPath = '游戏目录路径已复制。';
  const detailStatus = detailNotice?.message || analysisNotice;
  const close = () => {
    if (busy || pendingStatus.current) return;
    if (dirty) setConfirmClose(true);
    else exit.dismiss();
  };
  function field<K extends keyof GameEdit>(key: K, value: GameEdit[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
    setDebugText('');
  }
  async function run(action: () => Promise<void>, saveProgress?: string) {
    setBusy(true);
    const finishFeedback = saveProgress ? beginSaveFeedback(saveProgress) : null;
    if (!saveProgress) setMessage('');
    try {
      if (pendingStatus.current) await pendingStatus.current;
      await action();
      return true;
    } catch (reason) {
      if (finishFeedback) finishFeedback(String(reason));
      else setMessage(String(reason));
      return false;
    } finally {
      finishFeedback?.();
      setBusy(false);
    }
  }
  async function saveGame() {
    if (busy || launching) return false;
    const form = document.getElementById(formId) as HTMLFormElement | null;
    if (form && !form.reportValidity()) return false;
    const statusWrite = pendingStatus.current;
    return run(async () => {
      const status = await statusWrite;
      const saved = await api.saveGame({
        ...edit,
        baseline: game,
        ...(status ? { play_status: status } : {}),
      });
      beforeQsp.current = null;
      setDraft({ ...saved });
      setTagInput('');
      setAliases(saved.aliases.join('\n'));
      setSaves(saved.save_paths.join('\n'));
      onSaved(saved);
      setSaved('游戏资料已保存。');
    }, '正在保存游戏资料…');
  }
  async function saveStatus(status: PlayStatus) {
    if (
      busy ||
      pendingStatus.current ||
      statusLocked ||
      status === (game.play_status ?? 'UNPLAYED')
    )
      return;
    const finishFeedback = beginSaveFeedback('正在保存游玩状态…');
    const write = onStatusChange(status);
    pendingStatus.current = write;
    try {
      await write;
      finishFeedback('游玩状态已自动保存。', true);
    } catch (reason) {
      finishFeedback(`游玩状态保存失败：${String(reason)}`);
    } finally {
      finishFeedback();
      pendingStatus.current = null;
    }
  }
  useWindowCloseGuard({
    dirty,
    busy: busy || launching || !!pendingStatus.current,
    save: saveGame,
  });
  // Keep mode-specific fields out of the persisted payload. Only QSP changes the engine.
  function selectQsp(file?: string, previous = draft) {
    if (draft.launch_type === 'EXTERNAL_PLAYER') return;
    beforeQsp.current = previous;
    const { player, config } = qspLaunch(analysis, file, draft.main_executable);
    setDraft({
      ...draft,
      engine: 'QSP',
      launch_type: 'EXTERNAL_PLAYER',
      main_executable: player,
      external_player: config,
      working_directory: '.',
      mtool_target_exe: null,
      mtool_loader: null,
    });
    setDebugText('');
  }
  function selectMode(mode: GameEdit['launch_type'], engine?: string) {
    if (mode === 'EXTERNAL_PLAYER') return selectQsp();
    const previous = draft.launch_type === 'EXTERNAL_PLAYER' ? beforeQsp.current : null;
    const base = previous
      ? { ...draft, ...launchConfiguration(previous), engine: previous.engine }
      : draft;
    setDraft({
      ...base,
      engine: engine ?? base.engine,
      launch_type: mode,
      external_player: null,
      ...(base.launch_type === mode
        ? {}
        : {
            mtool_target_exe: mode === 'MTOOL' ? base.main_executable : null,
            working_directory: mode === 'MTOOL' ? '.' : launchFileParent(base.main_executable),
          }),
    });
    beforeQsp.current = null;
    setDebugText('');
  }
  return (
    <Modal
      title={game.display_title}
      onClose={close}
      variant="detail"
      dialogRef={exit.ref}
      footer={
        <div className="detail-status-footer">
          <button
            type="button"
            className="detail-footer-path"
            title={'复制路径 · ' + game.install_path}
            aria-label="复制游戏目录路径"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(game.install_path);
                setMessage(copiedPath);
              } catch {
                setMessage('复制失败，请手动复制游戏目录路径。');
              }
            }}
          >
            {detailNotice?.message === copiedPath ? (
              <SaveSuccessMark />
            ) : (
              <Icon name="folder" size={14} />
            )}
            <span>{game.install_path}</span>
          </button>
          <span
            className={`detail-save-status ${dirty ? 'is-dirty' : ''}`}
            role="status"
            title={dirty ? '启动使用当前配置；点击保存资料以保存修改。' : '当前资料已保存。'}
          >
            {dirty ? '有未保存的修改' : '已保存'}
          </span>
        </div>
      }
      hero={
        <>
          <div className="detail-hero">
            <div className="detail-hero-info">
              <div className="detail-hero-summary">
                <span className={`mode engine-badge tone-${engineTone(draft.engine)}`}>
                  <Icon name="library" size={18} />
                  {draft.engine === 'Unknown' ? '引擎未识别' : draft.engine}
                </span>
                <div className="detail-title-line">
                  <DetailTitle title={game.display_title} version={game.current_version} />
                </div>
                {game.canonical_title !== game.display_title && (
                  <p className="detail-subtitle">{game.canonical_title}</p>
                )}
                <div className="detail-status-row">
                  <PlayBadge game={game} />
                  <LaunchBadge game={{ ...game, ...configuration }} />
                  <div className="record-times">
                    <p>
                      <Icon name="clock" size={13} />
                      入库时间：{formatTime(game.created_at)}
                    </p>
                    <p>
                      <Icon name="clock" size={13} />
                      上次运行：{formatTime(game.last_launched_at)}
                    </p>
                  </div>
                </div>
              </div>
              <div className="detail-actions">
                <LaunchButton
                  className="primary play-button"
                  launching={launching}
                  showProgress={launchProgressVisible}
                  disabled={
                    busy ||
                    analysisLocked ||
                    confirmClose ||
                    !!launchBlockReason({ ...game, ...configuration }, launchCheck)
                  }
                  onClick={() => {
                    setMessage('');
                    const launch = () => onPlay({ ...configuration, engine: draft.engine });
                    void (pendingStatus.current ? pendingStatus.current.then(launch) : launch())
                      .then(() => setMessage('启动请求已发送。'))
                      .catch((reason) => setMessage(String(reason)));
                  }}
                />
                <button
                  disabled={busy || launching}
                  onClick={() =>
                    void run(async () => {
                      try {
                        await api.openFolder(game.id);
                      } catch (reason) {
                        setFolderError(String(reason));
                      }
                    })
                  }
                >
                  <Icon name="folder" size={20} />
                  打开目录
                </button>
                <button
                  type="button"
                  className="save-editor-entry"
                  disabled={busy || confirmClose || openingEditor}
                  onClick={openSaveEditor}
                >
                  <Icon name="save" size={20} />
                  编辑存档
                </button>
                <button
                  disabled={busy || launching || analysisLocked}
                  onClick={() => {
                    analysisBaseline.current = {
                      launch: configuration,
                      engine: draft.engine,
                      saves,
                    };
                    void run(onAnalyze);
                  }}
                >
                  <Icon name="settings" size={20} />
                  分析游戏配置
                </button>
              </div>
            </div>
          </div>
          <div className="detail-toolbar">
            <div ref={tabList} className="detail-tabs" role="tablist" aria-label="游戏详情分类">
              {detailTabs.map(([key, label, icon], index) => (
                <button
                  type="button"
                  key={key}
                  id={`${formId}-${key}-tab`}
                  role="tab"
                  aria-selected={detailTab === key}
                  aria-description={changedTabs[key] ? '有未保存的修改' : undefined}
                  title={changedTabs[key] ? label + ' · 有未保存的修改' : undefined}
                  aria-controls={`${formId}-${key}-panel`}
                  tabIndex={detailTab === key ? 0 : -1}
                  onClick={() => selectDetailTab(key)}
                  onKeyDown={(event) => {
                    const offset =
                      event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
                    if (!offset && event.key !== 'Home' && event.key !== 'End') return;
                    event.preventDefault();
                    const next =
                      event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? detailTabs.length - 1
                          : (index + offset + detailTabs.length) % detailTabs.length;
                    const tab = detailTabs[next][0];
                    selectDetailTab(tab);
                    document.getElementById(`${formId}-${tab}-tab`)?.focus();
                  }}
                >
                  <Icon name={icon} size={18} />
                  {label}
                  {changedTabs[key] && <span className="detail-dirty-dot" aria-hidden="true" />}
                </button>
              ))}
            </div>
            <button
              type="submit"
              form={formId}
              className="primary detail-save-button"
              disabled={!dirty || busy || launching || confirmClose}
            >
              <Icon name="save" size={18} />
              保存资料
            </button>
          </div>
        </>
      }
    >
      {confirmClose && (
        <DiscardConfirmation onDiscard={onClose} onKeep={() => setConfirmClose(false)} />
      )}
      {folderError !== null && (
        <FolderErrorDialog
          game={game}
          reason={folderError}
          locked={dirty || launching || analysisLocked || !!pendingStatus.current}
          onClose={() => setFolderError(null)}
          onRemoved={onRemoved}
          onBusy={setMaintenanceBusy}
        />
      )}
      <div className="detail-feedback" role="status" title={detailStatus}>
        {detailNotice?.saved && <SaveSuccessMark key={detailNotice.id} />}
        {detailStatus}
      </div>
      <PathBadge check={pathCheck} />
      {pathCheck && pathCheck.state !== 'available' && (
        <p className="muted">{pathCheck.message}。可在下方关联新目录或移除库记录。</p>
      )}
      {analyzing && analysisJob && (
        <TaskProgress page={analysisJob} onCancel={() => void run(onCancelAnalysis)} />
      )}
      <form
        ref={detailForm}
        id={formId}
        onInvalidCapture={(event) => {
          const panel = (event.target as HTMLElement).closest<HTMLElement>('[data-detail-tab]');
          if (panel) {
            event.preventDefault();
            selectDetailTab(panel.dataset.detailTab as DetailTab);
            const input = event.target as HTMLElement;
            const details = input.closest('details');
            if (details) details.open = true;
            requestAnimationFrame(() => input.focus());
          }
        }}
        onSubmit={(event) => {
          event.preventDefault();
          void saveGame();
        }}
      >
        <fieldset disabled={busy || launching || confirmClose}>
          <div className="detail-card-grid">
            <section className="panel detail-card" {...panelProps('basic')}>
              <div className="form-grid detail-basic-fields">
                <div className="detail-identity">
                  <GameIconButton game={game} onSaved={() => setSaved('游戏图标已保存。')} />
                  <label className="detail-name-field">
                    <span>显示名称</span>
                    <input
                      required
                      title={draft.display_title}
                      value={draft.display_title}
                      onChange={(event) => field('display_title', event.target.value)}
                    />
                  </label>
                  <label
                    className={`detail-name-field ${draft.canonical_title === draft.display_title ? 'is-duplicate' : ''}`}
                    title={
                      draft.canonical_title === draft.display_title ? '与显示名称相同' : undefined
                    }
                  >
                    <span>标准名称</span>
                    <input
                      required
                      title={draft.canonical_title}
                      value={draft.canonical_title}
                      onChange={(event) => field('canonical_title', event.target.value)}
                    />
                  </label>
                </div>
                <p className="muted full detail-name-help">
                  标准名称用于识别与关联。改目录名请到「记录与管理 → 重命名目录」。
                </p>
                <label>
                  游戏引擎
                  <EngineSelect
                    value={draft.engine}
                    onChange={(engine) => {
                      if (engine === 'QSP') selectQsp();
                      else if (draft.launch_type === 'EXTERNAL_PLAYER')
                        selectMode(beforeQsp.current?.launch_type ?? 'DIRECT', engine);
                      else field('engine', engine);
                    }}
                  />
                  <span className="muted">支持自定义引擎。</span>
                </label>
                <fieldset className="detail-play-status-field">
                  <legend>游玩状态</legend>
                  <PlayStatusControl
                    value={game.play_status ?? 'UNPLAYED'}
                    disabled={statusLocked}
                    saving={!!pendingStatus.current}
                    onChange={(status) => void saveStatus(status)}
                  />
                  <span className="muted">自动保存。启动后标为正在玩，已通关除外。</span>
                </fieldset>
                <label>
                  版本
                  <input
                    aria-label="版本"
                    placeholder="-"
                    value={versionInput(draft.current_version)}
                    onChange={(event) => field('current_version', event.target.value || 'Unknown')}
                  />
                  <span className="muted">
                    版本来源：
                    {(
                      {
                        folder_name: '目录名',
                        file_name: '启动文件名',
                        manual: '手动设置',
                        unknown: '未识别',
                      } as Record<string, string>
                    )[game.version_source] || '未识别'}
                  </span>
                </label>
              </div>
              <TagEditor
                tags={draft.tags ?? []}
                autoIds={game.auto_tag_ids}
                available={libraryTags}
                value={tagInput}
                onInput={setTagInput}
                onChange={(tags) => field('tags', tags)}
                onManageTags={onManageTags}
              />
              <ImportMemories
                gameId={game.id}
                disabled={busy || launching || analysisLocked || confirmClose}
              />
            </section>
            <section className="panel detail-card" {...panelProps('launch')}>
              {!!analysis?.qsp?.game_files.length && draft.launch_type !== 'EXTERNAL_PLAYER' && (
                <div className="qsp-detection-hint">
                  <span className="muted">目录中发现 .qsp 文件，可选择 QSP 启动。</span>
                  <button type="button" onClick={() => selectQsp()}>
                    使用 QSP 启动
                  </button>
                </div>
              )}
              <div className="form-grid">
                <label className="full">
                  启动方式
                  <select
                    value={draft.launch_type}
                    onChange={(event) => {
                      selectMode(event.target.value as GameEdit['launch_type']);
                    }}
                  >
                    <option value="DIRECT">直接启动 / 默认应用</option>
                    <option value="MTOOL">MTool</option>
                    <option value="EXTERNAL_PLAYER">QSP / 外部播放器</option>
                  </select>
                </label>
                {draft.launch_type === 'EXTERNAL_PLAYER' ? (
                  <QspConfiguration
                    root={game.install_path}
                    player={draft.main_executable}
                    config={draft.external_player ?? localQsp()}
                    detection={analysis?.qsp}
                    disabled={busy || analyzing}
                    onChange={(player, config) => {
                      field('main_executable', player);
                      field('external_player', config);
                    }}
                    onError={setMessage}
                  />
                ) : (
                  <label className="full">
                    启动文件（相对游戏目录）
                    <PathInput
                      onFocus={() => {
                        beforeTyping.current = draft;
                      }}
                      onBlur={(event) => {
                        const file = optional(event.target.value);
                        if (file && isQspFile(file)) selectQsp(file, beforeTyping.current ?? draft);
                        else if (file && launchFileKind(file) !== 'exe')
                          field('launch_type', 'DIRECT');
                      }}
                      value={draft.main_executable || ''}
                      onChange={(event) => {
                        const exe = optional(event.target.value);
                        field('main_executable', exe);
                        if (draft.launch_type === 'MTOOL') field('mtool_target_exe', exe);
                        else field('working_directory', launchFileParent(exe));
                      }}
                      browseLabel="浏览启动文件…"
                      onBrowse={() =>
                        void run(async () => {
                          const exe = await api.chooseLaunchFile(game.install_path);
                          if (exe) {
                            if (isQspFile(exe)) {
                              selectQsp(exe);
                              return;
                            }
                            field('main_executable', exe);
                            if (draft.launch_type === 'MTOOL') field('mtool_target_exe', exe);
                            else field('working_directory', launchFileParent(exe));
                            if (launchFileKind(exe) !== 'exe') {
                              field('launch_type', 'DIRECT');
                              field('working_directory', launchFileParent(exe));
                            }
                          }
                        })
                      }
                    />
                    <span className="muted">
                      EXE 直接运行，BAT 请手动选择可信脚本。其他文档用 Windows 默认应用打开，QSP
                      使用本地播放器。
                    </span>
                  </label>
                )}
                {supportsLaunchArguments(draft) && (
                  <LaunchArgumentsField
                    value={draft.launch_arguments}
                    onChange={(value) => field('launch_arguments', value)}
                    disabled={busy}
                  />
                )}
                {draft.launch_type === 'MTOOL' && (
                  <MToolConfiguration
                    id={game.id}
                    engine={draft.engine}
                    executable={draft.mtool_target_exe || draft.main_executable}
                    strategy={draft.mtool_strategy ?? 'INJECT'}
                    onStrategy={(strategy) => field('mtool_strategy', strategy)}
                    loader={draft.mtool_loader}
                    workingDirectory={edit.working_directory}
                    settings={settings}
                    onLoader={(loader) => field('mtool_loader', loader)}
                    disabled={busy || analyzing}
                  />
                )}
                {analysis && (
                  <section className="full launch-analysis" aria-label="游戏配置分析结果">
                    <div className="section-heading launch-analysis-heading">
                      <h4>
                        <Icon name="scan" size={16} />
                        分析结果
                      </h4>
                      {recommendation && (
                        <button
                          type="button"
                          disabled={busy || launching || analyzing}
                          onClick={useAnalysisConfiguration}
                        >
                          填入推荐配置
                        </button>
                      )}
                    </div>
                    <div className="launch-analysis-engine">
                      <span className="muted">识别引擎</span>
                      <span className="mode">
                        {analysis.engine === 'Unknown' ? '未识别' : analysis.engine}
                      </span>
                      {analysis.status === 'ready' &&
                        analysis.engine !== 'Unknown' &&
                        analysis.engine !== draft.engine && (
                          <button
                            type="button"
                            disabled={busy || launching || analyzing}
                            onClick={() => field('engine', analysis.engine)}
                          >
                            采用此引擎
                          </button>
                        )}
                    </div>
                    {!!analysis.executables.length && (
                      <div
                        className="launch-analysis-files"
                        role="group"
                        aria-label="发现的启动文件"
                      >
                        {analysis.executables.map((exe) => (
                          <button
                            type="button"
                            key={exe.relative_path}
                            className={`launch-analysis-file${draft.main_executable === exe.relative_path ? ' is-selected' : ''}`}
                            aria-label={`选用启动文件 ${exe.relative_path}`}
                            aria-pressed={draft.main_executable === exe.relative_path}
                            disabled={busy || launching || analyzing}
                            onClick={() => chooseAnalyzedExecutable(exe.relative_path)}
                          >
                            <Icon
                              name={draft.main_executable === exe.relative_path ? 'check' : 'play'}
                              size={16}
                            />
                            <span className="launch-analysis-path">{exe.relative_path}</span>
                            <span className="mode">
                              {exe.architecture === 'Unknown' ? '位数未知' : exe.architecture}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                    <Warnings warnings={analysis.warnings} />
                    <p className="muted launch-analysis-note">填入当前草稿，保存资料后保留。</p>
                  </section>
                )}
                <details className="full advanced-launch">
                  <summary>高级启动选项</summary>
                  <label>
                    启动工作目录（相对游戏目录，. 表示根目录）
                    <input
                      required
                      value={edit.working_directory}
                      disabled={fixedDirectory}
                      onChange={(event) => field('working_directory', event.target.value)}
                    />
                  </label>
                  {!!analysis?.bats.length && <BatResults candidate={analysis} />}
                  {game.launch_type === 'MTOOL' && (
                    <div className="launch-debug">
                      <button
                        type="button"
                        disabled={busy || dirty}
                        onClick={() =>
                          void run(async () => {
                            setDebugText(await api.debugBat(game.id));
                          })
                        }
                      >
                        预览调试 BAT
                      </button>
                      {debugText && <CodeBlock>{debugText}</CodeBlock>}
                    </div>
                  )}
                </details>
              </div>
            </section>
            <section className="panel detail-card" {...panelProps('aliases')}>
              <div className="form-grid">
                <label className="full">
                  别名（每行一个）
                  <div className="text-scroll-shell">
                    <textarea
                      rows={3}
                      value={aliases}
                      onChange={(event) => setAliases(event.target.value)}
                    />
                  </div>
                </label>
              </div>
            </section>
            <section className="panel detail-card" {...panelProps('saves')}>
              <div className="form-grid">
                <label className="full">
                  存档位置（每行一个）
                  <div className="text-scroll-shell">
                    <textarea
                      rows={3}
                      value={saves}
                      onChange={(event) => setSaves(event.target.value)}
                      placeholder={'<GAME>\\save\n%APPDATA%\\游戏名'}
                    />
                  </div>
                  <span className="muted">
                    关联存档路径；更新时可选择迁移，删除游戏时一并移入回收站。
                  </span>
                </label>
                {saveLocations.length > 1 && (
                  <label className="full">
                    打开的存档位置
                    <select
                      value={selectedSave}
                      onChange={(event) => setSaveToOpen(event.target.value)}
                    >
                      {saveLocations.map((path) => (
                        <option key={path} value={path}>
                          {path}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="save-location-actions full">
                  <button
                    type="button"
                    className="save-editor-entry"
                    disabled={openingEditor}
                    onClick={openSaveEditor}
                  >
                    <Icon name="save" size={16} />
                    编辑存档
                  </button>
                  <BrowseButton
                    type="button"
                    disabled={!selectedSave}
                    onClick={() => void run(() => api.openSaveFolder(game.id, selectedSave!))}
                  >
                    打开存档位置
                  </BrowseButton>
                  <button
                    type="button"
                    disabled={analysisLocked || searchingSaves}
                    onClick={() => void findSaveLocations()}
                  >
                    <Icon name="scan" size={16} />
                    {searchingSaves ? '正在查找…' : '快速查找存档'}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void run(async () => {
                        const path = await api.chooseSaveDirectory(game.id, selectedSave ?? null);
                        if (path) {
                          appendSaveDraft(path);
                          setMessage('已加入存档位置，点击「保存资料」后生效。');
                        }
                      })
                    }
                  >
                    添加存档目录…
                  </button>
                  {game.engine === "Ren'Py" && (
                    <RenpyAppdataCleanup
                      game={game}
                      active={detailTab === 'saves'}
                      disabled={busy || launching || analysisLocked || confirmClose}
                      onBusy={setMaintenanceBusy}
                    />
                  )}
                </div>
                <SaveDiscovery
                  key={game.install_path}
                  gameId={game.id}
                  hints={
                    quick?.hints ?? [
                      ...(analysis?.save_paths ?? []).map((path) => ({
                        path,
                        reason: '匹配游戏的存档目录或槽位规则',
                        files: [],
                        can_add: true,
                      })),
                      ...(analysis?.save_hints ?? []),
                    ]
                  }
                  locations={game.save_paths}
                  unity={game.engine === 'Unity' || analysis?.engine === 'Unity'}
                  onAdd={persistCandidate}
                />
              </div>
            </section>
          </div>
        </fieldset>
      </form>
      <div className="detail-records" {...panelProps('records')}>
        <GameMaintenance
          game={game}
          locked={dirty || launching || analysisLocked || !!pendingStatus.current}
          onBusy={setMaintenanceBusy}
          onRemoved={onRemoved}
          onDeleted={onDeleted}
          onRelocated={(saved) => {
            beforeQsp.current = null;
            setDraft({ ...saved });
            setAliases(saved.aliases.join('\n'));
            setSaves(saved.save_paths.join('\n'));
            onRelocated(saved);
          }}
        />

        <details className="analysis">
          <summary>版本更新历史</summary>
          {versionError ? (
            <p className="error">{versionError}</p>
          ) : versions.length ? (
            <ol>
              {versions.map((version) => (
                <li key={version.operation}>
                  {displayVersion(version.old_version)} → {displayVersion(version.new_version)} ·{' '}
                  {version.status === 'rolled_back' ? '已回退' : '已更新'} ·{' '}
                  {formatTime(version.created_at)}
                </li>
              ))}
            </ol>
          ) : (
            <p>暂无更新记录。版本回退可在导入页的已导入记录中操作。</p>
          )}
        </details>
        <details className="analysis">
          <summary>运行历史（最近 100 次启动请求）</summary>
          {historyError ? (
            <p className="error">{historyError}</p>
          ) : history.length ? (
            <ol>
              {history.map((time, i) => (
                <li key={`${time}-${i}`}>{formatTime(time)}</li>
              ))}
            </ol>
          ) : (
            <p>暂无运行记录。</p>
          )}
        </details>
      </div>
      {SaveEditor && (
        <SaveEditor
          game={game}
          onClose={() => setSaveEditor(null)}
          onDetectedLocations={(paths) => {
            const baseline = editorSaveBaseline.current;
            if (
              baseline === null ||
              lines(baseline).length ||
              game.save_paths.length ||
              saves !== baseline ||
              launchChanged ||
              draft.engine !== game.engine
            )
              return;
            setSaves(paths.join('\n'));
            setMessage('已识别存档位置，请检查后保存资料。');
          }}
        />
      )}
    </Modal>
  );
}
function BatResults({ candidate }: { candidate: ScanCandidate }) {
  return (
    <>
      {candidate.bats.map((bat) => (
        <details className="bat-result" key={bat.path}>
          <summary>
            {bat.path} · {bat.status === 'supported' ? '已识别 MTool' : '需人工检查'}
          </summary>
          <Warnings warnings={bat.messages} />
          {bat.recipe && (
            <>
              <dl>
                <dt>Target</dt>
                <dd>{bat.recipe.target_exe}</dd>
                <dt>启动策略</dt>
                <dd>{bat.recipe.mtool_strategy === 'BAKIN' ? 'Bakin 专用启动' : '普通注入'}</dd>
                {bat.recipe.mtool_strategy !== 'BAKIN' && (
                  <>
                    <dt>Loader</dt>
                    <dd>{bat.recipe.loader}</dd>
                  </>
                )}
                <dt>原 MTool Root</dt>
                <dd>{bat.recipe.observed_root}</dd>
                <dt>Runtime</dt>
                <dd>{bat.recipe.runtime}</dd>
              </dl>
              <p className="muted">
                优先使用当前目录的分析结果；无法确定启动文件时才回退到经验证的 BAT
                配置。公共工具路径使用管理器设置。
              </p>
            </>
          )}
        </details>
      ))}
    </>
  );
}
