import { LaunchArgumentsField } from './LaunchArgumentsField';
import { createElement, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentPropsWithoutRef, CSSProperties, RefObject } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { useVirtualizer } from '@tanstack/react-virtual';
import { version as appVersion } from '../package.json';
import { useStableVirtualizer } from './useStableVirtualizer';
import { api } from './api';
import { mergeDetailDraft, mergeScanGame } from './gameSync';
import { useLibraryReorder } from './useLibraryReorder';
import {
  useDelayedBusy,
  useNotifications,
  NotificationToast,
  SaveSuccessMark,
} from './notifications';
import { appIcon, sidebarCharacter } from './appearance';
import {
  Icon,
  Modal,
  GameMark,
  engineTone,
  CardTitle,
  PageHeader,
  CodeBlock,
  SearchField,
  SortField,
  BrowseButton,
  QuickMenu,
} from './ui';
import { iconLicense, virtualLicense } from './iconCredits';
import {
  displayVersion,
  formatTime,
  gameSearchFields,
  indexGames,
  launchFileKind,
  launchFileParent,
  librarySortOptions,
  librarySorts,
  normalizeSearch,
  sortGames,
  versionInput,
} from './library';
import type { LibrarySort } from './library';
import { activeJob, useJob } from './useJob';
import { TaskBanner } from './TaskBanner';
import { ProgressBar } from './ProgressBar';
import { scanResults, directoryTime, canSelectScanCandidate } from './scan';
import type { ScanSort, ScanChoice } from './scan';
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
  ToolCheck,
  ImportRecoveryIssue,
  VersionHistory,
} from './types';
import { GameMaintenance, PathBadge, RelocationEditor } from './maintenance';
import { MToolConfiguration } from './MToolConfiguration';
import { ImportPage } from './ImportPage';
import { ImportMemories } from './ImportMemories';
import { LibraryDuplicates } from './LibraryDuplicates';
import { QspConfiguration } from './QspConfiguration';
import { EngineSelect } from './EngineSelect';
import { FolderErrorDialog } from './FolderErrorDialog';
import { SaveEditor } from './SaveEditor';
import { SaveDiscovery } from './SaveDiscovery';
import { pathKey } from './paths';
import { WindowTitleBar } from './WindowTitleBar';
import { RenpyAppdataCleanup } from './RenpyAppdataCleanup';
import { LibraryRelocation } from './LibraryRelocation';
import {
  appendTag,
  FavoriteButton,
  GameTags,
  LibraryBatchActions,
  LibrarySelectAll,
  TagEditor,
  TagManager,
} from './LibraryOrganization';
import { WindowCloseGuards, useWindowCloseGuard, useWindowClosing } from './windowClose';
import { useLibraryLayout, useLibrarySortPriority, useSavedSort } from './preferences';
import {
  PlayBadge,
  playLabels,
  LaunchBadge,
  LibraryFilters,
  EngineQuickFilters,
  PlayQuickFilters,
  PlayStatusControl,
  engineQuickGroups,
  emptyFilters,
  matchesFilters,
} from './gameStatus';
import { isQspFile, localQsp, qspConfig, suggestedPlayer } from './qsp';

declare const __BUILD_COMMIT__: string;

const lines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
const optional = (value: string) => value.trim() || null;
const statusText: Record<string, string> = {
  pending: '待分析',
  ready: '待确认',
  skipped: '已跳过',
  incomplete: '扫描未完整完成',
  error: '需检查目录',
};
type SettingsSection = 'library' | 'mtool';
type Choice = ScanChoice;
const LIBRARY_ROW_HEIGHT = 72;
const LIBRARY_CARD_HEIGHT = 288;
const PLAYING_SORTS = ['follow', ...librarySorts] as const;

function launchBlockReason(game: Game, check?: LibraryPathCheck): string | undefined {
  if (check && check.state !== 'available') return check.message;
  if (game.launch_type === 'DIRECT' && !game.main_executable) return '请先配置启动文件';
  if (game.launch_type === 'MTOOL' && !game.mtool_target_exe && !game.main_executable)
    return '请先配置游戏启动文件';
  if (
    game.launch_type === 'EXTERNAL_PLAYER' &&
    (!game.main_executable || !game.external_player?.game_file)
  )
    return '请先配置 QSP 播放器和游戏文件';
  return undefined;
}

function LaunchButton({
  launching,
  showProgress,
  progressLabel = '启动中…',
  iconSize,
  disabled,
  ...props
}: Omit<ComponentPropsWithoutRef<'button'>, 'children'> & {
  launching: boolean;
  showProgress: boolean;
  progressLabel?: string;
  iconSize?: number;
}) {
  return (
    <button
      type="button"
      {...props}
      data-launch-pending={launching && !showProgress}
      aria-busy={launching}
      disabled={disabled || launching}
    >
      <Icon name="play" size={iconSize} />
      {showProgress ? progressLabel : '启动'}
    </button>
  );
}

export default function App() {
  const [compactTools, setCompactTools] = useState(
    () => window.matchMedia?.('(max-width: 1080px)').matches ?? false,
  );
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 1080px)');
    const resize = () => setCompactTools(media.matches);
    media?.addEventListener?.('change', resize);
    return () => media?.removeEventListener?.('change', resize);
  }, []);
  useEffect(() => {
    const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (favicon) favicon.href = appIcon;
  }, [appIcon]);
  const [games, setGames] = useState<Game[]>([]);
  const gamesById = indexGames(games);
  const [libraryTags, setLibraryTags] = useState<LibraryTag[]>([]);
  const [tagManagerOpen, setTagManagerOpen] = useState(false);
  const [organizationBusy, setOrganizationBusy] = useState(false);
  const [playStatusSaving, setPlayStatusSaving] = useState(false);
  const organizationRequest = useRef(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [librarySelected, setLibrarySelected] = useState<Set<string>>(new Set());
  function toggleLibrarySelection(id: string) {
    if (organizationBusy || taskActive) return;
    setLibrarySelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  async function organizationAction(work: () => Promise<void>) {
    if (organizationRequest.current || taskActive || launchRequests.current.size > 0) return;
    organizationRequest.current = true;
    setOrganizationBusy(true);
    try {
      await action(work);
    } finally {
      organizationRequest.current = false;
      setOrganizationBusy(false);
    }
  }
  async function toggleFavorite(game: Game) {
    await organizationAction(async () => {
      const saved = await api.setFavorite(game.id, !game.favorite);
      setGames((current) =>
        current.map((value) =>
          value.id === saved.id ? { ...value, favorite: saved.favorite } : value,
        ),
      );
    });
  }
  async function savePlayStatus(id: string, status: PlayStatus): Promise<PlayStatus> {
    if (organizationRequest.current || taskActive || launchRequests.current.size > 0)
      throw new Error('当前任务或启动请求完成后可修改游玩状态。');
    organizationRequest.current = true;
    setPlayStatusSaving(true);
    try {
      const [saved] = await api.setPlayStatuses([id], status);
      if (!saved || saved.id !== id) throw new Error('未取得保存后的游玩状态，请刷新后重试。');
      setGames((current) =>
        current.map((game) =>
          game.id === id ? { ...game, play_status: saved.play_status } : game,
        ),
      );
      return saved.play_status;
    } finally {
      organizationRequest.current = false;
      setPlayStatusSaving(false);
    }
  }
  async function refreshOrganization() {
    const [library, tags] = await Promise.all([api.games(), api.libraryTags()]);
    setGames(library);
    setLibraryTags(tags);
    setFilters((current) => ({
      ...current,
      tags: (current.tags ?? []).filter((id) => tags.some((tag) => tag.id === id)),
    }));
  }

  const [pathChecks, setPathChecks] = useState<Record<string, LibraryPathCheck>>({});
  const [issuesOnly, setIssuesOnly] = useState(false);
  const checkQuiet = useRef(false);
  const [linkCandidate, setLinkCandidate] = useState<ScanCandidate | null>(null);
  const [linkGameId, setLinkGameId] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('library');
  const [importOpen, setImportOpen] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [duplicateBusy, setDuplicateBusy] = useState(false);
  const [importRecoveryIssues, setImportRecoveryIssues] = useState<ImportRecoveryIssue[]>([]);
  const [renameRecovery, setRenameRecovery] = useState<string | null>(null);
  const [layout, setLayout] = useLibraryLayout();
  function openSettings(section: SettingsSection) {
    setSettingsSection(section);
    setSettingsOpen(true);
  }
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [highlightedGameId, setHighlightedGameId] = useState<string | null>(null);
  function openGame(id: string) {
    setHighlightedGameId(id);
    setSelectedId(id);
  }
  const [launchingIds, setLaunchingIds] = useState<Set<string>>(new Set());
  const [visibleLaunchingIds, setVisibleLaunchingIds] = useState<Set<string>>(new Set());
  const launchRequests = useRef(new Set<string>());
  const prepareLibraryReorder = useRef(() => {});
  async function playGame(id: string, configuration?: LaunchConfiguration) {
    if (taskActive || organizationRequest.current) throw new Error('当前任务完成后可启动');
    if (launchRequests.current.has(id)) return;
    launchRequests.current.add(id);
    setLaunchingIds((current) => new Set(current).add(id));
    const progressTimer = window.setTimeout(() => {
      setVisibleLaunchingIds((current) => new Set(current).add(id));
    }, 300);
    try {
      const launched = await (configuration ? api.play(id, configuration) : api.play(id));
      if (launched) prepareLibraryReorder.current();
      if (launched)
        setGames((current) =>
          current.map((game) =>
            game.id === id
              ? {
                  ...game,
                  last_launched_at: launched.last_launched_at,
                  play_status: launched.play_status,
                }
              : game,
          ),
        );
    } finally {
      window.clearTimeout(progressTimer);
      setVisibleLaunchingIds((current) => {
        if (!current.has(id)) return current;
        const next = new Set(current);
        next.delete(id);
        return next;
      });
      launchRequests.current.delete(id);
      setLaunchingIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }
  const [search, setSearch] = useState('');
  const [sort, setSort] = useSavedSort('library', 'name-asc', librarySorts);
  const [sortPriority, setSortPriority] = useLibrarySortPriority();
  const [playingRule, setPlayingRule] = useSavedSort('library.playing', 'follow', PLAYING_SORTS);
  const playingFirst = sortPriority === 'playing';
  const playingOrder = playingFirst ? (playingRule === 'follow' ? sort : playingRule) : undefined;
  const [filters, setFilters] = useState(emptyFilters);
  const [otherEnginesOnly, setOtherEnginesOnly] = useState(false);
  const [quickEngineCount, setQuickEngineCount] = useState(5);
  const popularEngines = useMemo(
    () =>
      new Set(
        engineQuickGroups(games)
          .popular.slice(0, quickEngineCount)
          .map((group) => group.engine),
      ),
    [games, quickEngineCount],
  );
  const libraryEpoch = useRef(0);
  const currentScanId = useRef<string | null>(null);
  const [scanSearch, setScanSearch] = useState('');
  const [scanUnregisteredOnly, setScanUnregisteredOnly] = useState(false);
  const [scanSort, setScanSort] = useSavedSort<ScanSort>('scan', 'unregistered-first', [
    'name-asc',
    'name-desc',
    'modified-asc',
    'modified-desc',
    'unregistered-first',
    'registered-first',
  ]);
  const [expandedCandidates, setExpandedCandidates] = useState<Set<string>>(new Set());
  const [previewOpen, setPreviewOpen] = useState(false);
  const [organizerTab, setOrganizerTab] = useState<'duplicates' | 'scan' | null>(null);
  const scanScroll = useRef<HTMLDivElement>(null);
  const settingsGuard = useRef<((go: () => void) => void) | null>(null);
  function navigate(go: () => void) {
    if (settingsOpen && settingsGuard.current) settingsGuard.current(go);
    else go();
  }
  const libraryScroll = useRef<HTMLElement>(null);
  const libraryHeader = useRef<HTMLTableSectionElement>(null);
  const viewScroll = useRef({ library: 0, scan: 0 });
  const settingsScroll = useRef<Record<SettingsSection, number>>({
    library: 0,
    mtool: 0,
  });
  function showPreview(open: boolean, reset = false) {
    setSettingsOpen(false);
    setImportOpen(false);
    if (reset) viewScroll.current[open ? 'scan' : 'library'] = 0;
    if (open) setOrganizerTab((current) => current ?? (games.length ? 'duplicates' : 'scan'));
    setPreviewOpen(open);
  }
  useLayoutEffect(() => {
    if (scanScroll.current) scanScroll.current.scrollTop = viewScroll.current.scan;
    if (!settingsOpen && !previewOpen && !importOpen && libraryScroll.current)
      libraryScroll.current.scrollTop = viewScroll.current.library;
  }, [previewOpen, organizerTab, importOpen, layout, settingsOpen]);
  useLayoutEffect(() => {
    viewScroll.current.library = 0;
    if (libraryScroll.current) libraryScroll.current.scrollTop = 0;
  }, [search, sort, playingOrder, issuesOnly, filters, otherEnginesOnly]);
  const [scanId, setScanId] = useState<string | null>(null);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [showCheckBanner, setShowCheckBanner] = useState(false);
  const [analysisGameId, setAnalysisGameId] = useState<string | null>(null);
  const [analyses, setAnalyses] = useState<Record<string, ScanCandidate>>({});
  const [analysisNotices, setAnalysisNotices] = useState<Record<string, string>>({});
  const [candidates, setCandidates] = useState<Record<string, ScanCandidate>>({});
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const autoSelected = useRef(new Set<string>());
  const [starting, setStarting] = useState(false);
  const { notice, setToast, setSaved, setError, dismiss } = useNotifications();
  const desktop = isTauri();

  function mergeChanges(changes: ScanCandidate[]) {
    setCandidates((current) => {
      const next = { ...current };
      for (const candidate of changes) next[candidate.install_path] = candidate;
      return next;
    });
    setSelected((current) => {
      const next = new Set(current);
      for (const candidate of changes) {
        if (candidate.registered_id) next.delete(candidate.install_path);
        else if (
          candidate.status === 'ready' &&
          (!candidate.qsp || !!qspConfig(candidate)?.game_file) &&
          !autoSelected.current.has(candidate.install_path)
        ) {
          next.add(candidate.install_path);
          autoSelected.current.add(candidate.install_path);
        }
      }
      return next;
    });
  }
  function acceptPathChecks(checks: LibraryPathCheck[]) {
    if (!checks.length) return;
    setPathChecks((current) => {
      const next = { ...current };
      for (const check of checks)
        if (gamesById.get(check.id)?.install_path === check.install_path) next[check.id] = check;
      return next;
    });
  }
  const scanJob = useJob(
    scanId,
    mergeChanges,
    async (job) => {
      if (currentScanId.current !== job.id) return;
      acceptPathChecks(job.path_checks || []);
      if (job.status === 'completed') {
        try {
          const before = gamesById;
          const changed = await api.syncScanMtool(job.id);
          if (currentScanId.current !== job.id) return;
          if (changed.length) {
            libraryEpoch.current++;
            const updates = new Map(changed.map((game) => [game.id, game]));
            setGames((current) =>
              current.map((game) =>
                updates.has(game.id)
                  ? mergeScanGame(game, before.get(game.id), updates.get(game.id)!)
                  : game,
              ),
            );
            const checked = await api.job(job.id, job.next_cursor);
            if (currentScanId.current === job.id) acceptPathChecks(checked.path_checks || []);
          }
        } catch (reason) {
          setError(`扫描结果保留，识别信息同步失败：${String(reason)}`);
        }
      }
    },
    setError,
  );
  const taskJob = useJob(
    taskId,
    (changes) =>
      setAnalyses((current) => {
        const next = { ...current };
        for (const candidate of changes)
          if (candidate.registered_id) next[candidate.registered_id] = candidate;
        return next;
      }),
    (job) => {
      if (job.kind === 'paths') {
        const checks = job.path_checks || [];
        acceptPathChecks(checks);
        const issues = checks.filter((check) => check.state !== 'available').length;
        if (!checkQuiet.current || issues || job.status !== 'completed') setShowCheckBanner(true);
        return;
      }
      if (analysisGameId)
        setAnalysisNotices((current) => ({
          ...current,
          [analysisGameId]:
            job.status === 'completed'
              ? '分析结束，可查看下方详情。'
              : job.status === 'cancelled'
                ? '分析已取消，原有结果保留。'
                : job.error || '分析失败，原有结果保留。',
        }));
      setAnalysisGameId(null);
      if (job.status === 'completed') {
        if (job.registered_ids.length) {
          const epoch = libraryEpoch.current;
          const registeredScanId = scanId;
          void api
            .gamesByIds(job.registered_ids)
            .then((added) => {
              if (epoch !== libraryEpoch.current) return;
              setGames((current) => {
                const map = new Map(current.map((g) => [g.id, g]));
                for (const game of added) {
                  const existing = map.get(game.id);
                  map.set(
                    game.id,
                    existing
                      ? {
                          ...game,
                          favorite: existing.favorite,
                          tags: existing.tags,
                          play_status: existing.play_status,
                        }
                      : game,
                  );
                }
                return [...map.values()].sort((a, b) =>
                  a.display_title.localeCompare(b.display_title),
                );
              });
              if (job.kind === 'register' && currentScanId.current === registeredScanId) {
                const ids = new Map(added.map((game) => [game.install_path, game.id]));
                setCandidates((current) =>
                  Object.fromEntries(
                    Object.entries(current).map(([path, candidate]) => [
                      path,
                      ids.has(path) ? { ...candidate, registered_id: ids.get(path)! } : candidate,
                    ]),
                  ),
                );
                setSelected((current) => new Set([...current].filter((path) => !ids.has(path))));
              }
            })
            .catch((reason) =>
              setError(`记录已保存，但列表更新失败：${String(reason)}。可重新打开应用查看。`),
            );
          setToast(`已加入游戏库：${job.registered_ids.length} 项。`);
        } else setToast('单独分析结束。');
        void scanJob.refresh().catch((reason) => setError(String(reason)));
      } else {
        setToast(
          job.status === 'cancelled'
            ? job.kind === 'register'
              ? '任务已取消，未提交的登记已回滚，选择仍保留。'
              : '分析已取消，原有结果保留。'
            : '任务失败，预览与选择仍保留。',
        );
        if (job.error && job.status === 'failed') setError(job.error);
      }
    },
    setError,
  );
  const pending = (id: string | null, page: JobPage | null) =>
    !!id && (!page || page.id !== id || activeJob(page));
  const scanning = pending(scanId, scanJob.page);
  const processing = pending(taskId, taskJob.page);
  const taskActive =
    starting || scanning || processing || importBusy || duplicateBusy || organizationBusy;
  const windowClosing = useWindowClosing(
    desktop,
    taskActive || playStatusSaving || organizationBusy || linkBusy || launchingIds.size > 0,
    setError,
  );

  useEffect(() => {
    if (!desktop) return;
    let stale = false;
    Promise.all([api.games(), api.settings(), api.libraryTags()])
      .then(([library, config, tags]) => {
        if (stale) return;
        setGames(library);
        setLibraryTags(tags);
        setSettings(config);
        setSettingsOpen(!config.game_root);
        if (library.length) void startLibraryCheck(true);
      })
      .catch((reason) => {
        if (!stale) setError(String(reason));
      });
    api
      .importRecoveryIssues()
      .then((issues) => {
        if (!stale) setImportRecoveryIssues(issues);
      })
      .catch((reason) => {
        if (!stale) setError(String(reason));
      });
    void api
      .renameRecoveryStatus()
      .then((message) => {
        if (!stale) setRenameRecovery(message);
      })
      .catch((reason) => {
        if (!stale) setError(String(reason));
      });
    return () => {
      stale = true;
    };
  }, [desktop]);

  async function action(fn: () => Promise<void>) {
    setError('');
    try {
      await fn();
    } catch (reason) {
      setError(String(reason));
    }
  }
  async function startLibraryCheck(quiet = false) {
    checkQuiet.current = quiet;
    setShowCheckBanner(!quiet);
    setStarting(true);
    await action(async () => {
      const id = await api.startLibraryCheck();
      if (id) setTaskId(id);
    });
    setStarting(false);
  }
  function acceptRelocated(saved: Game) {
    const old = gamesById.get(saved.id);
    if (old) autoSelected.current.add(old.install_path);
    refreshLibraryAfterMaintenance();
    setGames((current) => current.map((game) => (game.id === saved.id ? saved : game)));
    setPathChecks((current) => {
      const next = { ...current };
      delete next[saved.id];
      return next;
    });
    setAnalyses((current) => {
      const next = { ...current };
      delete next[saved.id];
      return next;
    });
    setAnalysisNotices((current) => {
      const next = { ...current };
      delete next[saved.id];
      return next;
    });
    setCandidates((current) =>
      Object.fromEntries(
        Object.entries(current).map(([path, candidate]) => [
          path,
          candidate.registered_id === saved.id
            ? { ...candidate, registered_id: path === saved.install_path ? saved.id : null }
            : path === saved.install_path
              ? { ...candidate, registered_id: saved.id }
              : candidate,
        ]),
      ),
    );
    setSelected(
      (current) =>
        new Set(
          [...current].filter((path) => path !== saved.install_path && path !== old?.install_path),
        ),
    );
    void scanJob.refresh().catch((reason) => setError(String(reason)));
    void startLibraryCheck(true);
  }
  async function removeRecord(id: string) {
    const removed = gamesById.get(id);
    await api.removeGame(id);
    forgetGame(id, removed);
    setToast('库记录已移除，游戏与存档文件保留。');
  }
  function forgetGame(id: string, removed?: Game) {
    if (removed) {
      autoSelected.current.add(removed.install_path);
      setSelected(
        (current) => new Set([...current].filter((path) => path !== removed.install_path)),
      );
    }
    refreshLibraryAfterMaintenance();
    setGames((current) => current.filter((game) => game.id !== id));
    setSelectedId(null);
    setHighlightedGameId((current) => (current === id ? null : current));
    setPathChecks((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setCandidates((current) =>
      Object.fromEntries(
        Object.entries(current).map(([path, candidate]) => [
          path,
          candidate.registered_id === id ? { ...candidate, registered_id: null } : candidate,
        ]),
      ),
    );
    void scanJob.refresh().catch((reason) => setError(String(reason)));
  }
  function refreshLibraryAfterMaintenance() {
    const epoch = ++libraryEpoch.current;
    void api
      .games()
      .then((library) => {
        if (epoch === libraryEpoch.current) setGames(library);
      })
      .catch((reason) =>
        setError(`记录已保存，列表刷新失败：${String(reason)}。可重新打开应用查看。`),
      );
  }
  async function startScan() {
    setOrganizerTab('scan');
    setStarting(true);
    await action(async () => {
      const id = await api.startScan();
      setCandidates({});
      setChoices({});
      setSelected(new Set());
      autoSelected.current.clear();
      setScanSearch('');
      setScanUnregisteredOnly(false);
      setExpandedCandidates(new Set());
      viewScroll.current.scan = 0;
      if (scanScroll.current) scanScroll.current.scrollTop = 0;
      currentScanId.current = id;
      setScanId(id);
      setTaskId(null);
      setShowCheckBanner(false);
      setToast('');
    });
    setStarting(false);
  }
  async function register() {
    if (!scanId) return;
    setStarting(true);
    await action(async () => {
      const selections = [...selected].map((path) => {
        const candidate = candidates[path];
        const choice = choices[path];
        return {
          install_path: path,
          executable: choice?.exe === undefined ? suggestedPlayer(candidate) : choice.exe,
          external_player: choice?.external_player ?? qspConfig(candidate),
          exe_override: choice?.exe !== undefined,
          version: choice?.version ?? candidate.suggested_version,
          version_override: !!choice?.versionManual,
        };
      });
      setTaskId(await api.register(scanId, selections));
    });
    setStarting(false);
  }
  const needle = normalizeSearch(search);
  const problemCount = useMemo(
    () =>
      games.filter((game) => pathChecks[game.id] && pathChecks[game.id].state !== 'available')
        .length,
    [games, pathChecks],
  );
  const sortedGames = useMemo(
    () => sortGames(games, sort, playingOrder),
    [games, sort, playingOrder],
  );
  const searchableGames = useMemo(
    () => new Map(games.map((game) => [game.id, gameSearchFields(game).map(normalizeSearch)])),
    [games],
  );
  const filtered = useMemo(
    () =>
      sortedGames.filter(
        (game) =>
          matchesFilters(game, filters) &&
          (!otherEnginesOnly || !popularEngines.has(game.engine)) &&
          (!issuesOnly || (!!pathChecks[game.id] && pathChecks[game.id].state !== 'available')) &&
          (!needle || searchableGames.get(game.id)?.some((field) => field.includes(needle))),
      ),
    [
      sortedGames,
      searchableGames,
      needle,
      pathChecks,
      issuesOnly,
      filters,
      otherEnginesOnly,
      popularEngines,
    ],
  );
  // Filter changes never retain an invisible selection; sorting and view changes keep UUIDs.
  useEffect(() => {
    setLibrarySelected(new Set());
  }, [search, issuesOnly, filters, otherEnginesOnly, previewOpen, importOpen, settingsOpen]);
  useEffect(() => {
    const visible = new Set(filtered.map((game) => game.id));
    setLibrarySelected((current) => {
      const next = new Set([...current].filter((id) => visible.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [filtered]);
  async function applyBatchStatus(status: PlayStatus) {
    if (launchRequests.current.size) return;
    const ids = filtered.filter((game) => librarySelected.has(game.id)).map((game) => game.id);
    if (!ids.length) return;
    await organizationAction(async () => {
      const saved = await api.setPlayStatuses(ids, status);
      const updated = new Map(saved.map((game) => [game.id, game]));
      setGames((current) =>
        current.map((game) =>
          updated.has(game.id) ? { ...game, play_status: updated.get(game.id)!.play_status } : game,
        ),
      );
      setLibrarySelected(new Set());
      setToast(`已将 ${saved.length} 个游戏标记为「${playLabels[status]}」。`);
    });
  }
  async function applyBatchFavorite(favorite: boolean) {
    const ids = filtered.filter((game) => librarySelected.has(game.id)).map((game) => game.id);
    if (!ids.length) return;
    await organizationAction(async () => {
      const saved = await api.setFavorites(ids, favorite);
      const updated = new Map(saved.map((game) => [game.id, game.favorite]));
      setGames((current) =>
        current.map((game) =>
          updated.has(game.id) ? { ...game, favorite: updated.get(game.id)! } : game,
        ),
      );
      setLibrarySelected(new Set());
      setToast(`已${favorite ? '收藏' : '取消收藏'} ${saved.length} 个游戏。`);
    });
  }
  function selectAllControl() {
    return (
      <LibrarySelectAll
        selected={librarySelected.size}
        total={filtered.length}
        disabled={organizationBusy || taskActive}
        onChange={(checked) =>
          setLibrarySelected(checked ? new Set(filtered.map((game) => game.id)) : new Set())
        }
      />
    );
  }
  const libraryActions = (
    <>
      {' '}
      <button
        aria-pressed={issuesOnly}
        className={`issues-filter ${issuesOnly ? 'active' : ''}`}
        disabled={!problemCount && !issuesOnly}
        onClick={() => setIssuesOnly(!issuesOnly)}
      >
        需处理 ({problemCount})
      </button>
      <button
        type="button"
        className={`library-selection-toggle ${selectionMode ? 'active' : ''}`}
        title={selectionMode ? '结束选择' : '批量选择'}
        aria-label={selectionMode ? '结束选择' : '批量选择'}
        aria-pressed={selectionMode}
        disabled={organizationBusy || taskActive}
        onClick={() => {
          setSelectionMode(!selectionMode);
          setLibrarySelected(new Set());
        }}
      >
        <Icon name="check" size={16} />
        <span className="toolbar-label">{selectionMode ? '结束选择' : '批量选择'}</span>
      </button>
      <select
        className={`library-playing-sort${playingFirst ? ' active' : ''}`}
        aria-label="正在玩优先排序"
        value={playingFirst ? playingRule : 'none'}
        onChange={(event) => {
          const value = event.target.value;
          setSortPriority(value === 'none' ? 'none' : 'playing');
          if (value !== 'none' && value !== 'restore') {
            setPlayingRule(value as LibrarySort | 'follow');
          }
        }}
      >
        <option value="none">正在玩 · 不优先</option>
        {!playingFirst && playingRule !== 'follow' && (
          <option value="restore">正在玩 · 恢复上次</option>
        )}
        <option value="follow">正在玩 · 跟随主排序</option>
        {librarySortOptions.map(([value, , label]) => (
          <option key={value} value={value}>
            正在玩 · {label}
          </option>
        ))}
      </select>
    </>
  );
  function libraryStatus(game: Game) {
    return (
      <PlayBadge
        game={game}
        disabled={taskActive || playStatusSaving || organizationBusy || launchingIds.size > 0}
        onChange={
          selectionMode
            ? undefined
            : (status) =>
                void savePlayStatus(game.id, status).catch((reason) => setError(String(reason)))
        }
      />
    );
  }
  function itemControls(game: Game) {
    return (
      <span className="library-item-controls">
        {selectionMode ? (
          <input
            type="checkbox"
            aria-label={`选择 ${game.display_title}`}
            checked={librarySelected.has(game.id)}
            disabled={organizationBusy || taskActive}
            onClick={(event) => event.stopPropagation()}
            onChange={() => toggleLibrarySelection(game.id)}
          />
        ) : (
          <FavoriteButton
            game={game}
            disabled={organizationBusy || taskActive || launchingIds.size > 0}
            onChange={() => void toggleFavorite(game)}
          />
        )}
      </span>
    );
  }
  const [cardColumns, setCardColumns] = useState(1);
  useLayoutEffect(() => {
    const element = libraryScroll.current;
    if (!element || layout !== 'grid') return;
    const resize = () => setCardColumns(Math.max(1, Math.floor((element.clientWidth + 16) / 226)));
    resize();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(resize);
    observer?.observe(element);
    window.addEventListener('resize', resize);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
    };
  }, [layout, previewOpen, importOpen, settingsOpen]);
  const virtualized = filtered.length > 50;
  const virtualItemKey = useMemo(
    () => (index: number) =>
      layout === 'list' ? `list-${filtered[index]?.id}` : `grid-${cardColumns}-${index}`,
    [layout, cardColumns, filtered],
  );
  prepareLibraryReorder.current = useLibraryReorder(
    libraryScroll,
    `${layout}:${cardColumns}:${sort}:${playingOrder ?? ''}:${search}:${JSON.stringify(filters)}:${issuesOnly}:${otherEnginesOnly}`,
    (playingFirst || sort.startsWith('played')) && !previewOpen && !importOpen && !settingsOpen,
  );
  const virtualizer = useVirtualizer<HTMLElement, HTMLElement>({
    count: layout === 'list' ? filtered.length : Math.ceil(filtered.length / cardColumns),
    getScrollElement: () => libraryScroll.current,
    getItemKey: virtualItemKey,
    estimateSize: () => (layout === 'list' ? LIBRARY_ROW_HEIGHT : LIBRARY_CARD_HEIGHT),
    gap: layout === 'list' ? 3 : 16,
    paddingStart: 3,
    paddingEnd: 3,
    overscan: 6,
    initialOffset: () => viewScroll.current.library,
    enabled: virtualized && !previewOpen && !importOpen && !settingsOpen,
  });
  const libraryRows = virtualized
    ? virtualizer.getVirtualItems().map((row) => ({ game: filtered[row.index], row }))
    : filtered.map((game) => ({ game, row: null }));
  const preview = useMemo(() => Object.values(candidates), [candidates]);
  const scanFiltered = useMemo(
    () =>
      scanResults(preview, scanSearch, scanSort, choices).filter(
        (candidate) => !scanUnregisteredOnly || !candidate.registered_id,
      ),
    [preview, scanSearch, scanSort, choices, scanUnregisteredOnly],
  );
  const visibleSelections = scanFiltered.filter((candidate) =>
    selected.has(candidate.install_path),
  ).length;
  const scanSelectable = useMemo(
    () =>
      scanFiltered.filter((candidate) =>
        canSelectScanCandidate(candidate, choices[candidate.install_path]),
      ),
    [scanFiltered, choices],
  );
  const scanAllSelected =
    visibleSelections > 0 &&
    scanSelectable.every((candidate) => selected.has(candidate.install_path));
  const virtualScan = scanFiltered.length > 50;
  const scanItemKey = useMemo(
    () => (index: number) => scanFiltered[index].install_path,
    [scanFiltered],
  );
  const { virtualizer: scanVirtualizer, scrolling: scanScrolling } = useStableVirtualizer(
    {
      count: scanFiltered.length,
      getScrollElement: () => scanScroll.current,
      getItemKey: scanItemKey,
      estimateSize: () => 150,
      gap: 10,
      overscan: 5,
      initialOffset: () => viewScroll.current.scan,
      enabled: virtualScan && previewOpen && organizerTab === 'scan' && !settingsOpen,
    },
    'scan',
  );
  useLayoutEffect(() => {
    viewScroll.current.scan = 0;
    if (scanScroll.current) scanScroll.current.scrollTop = 0;
  }, [scanSearch, scanSort, scanUnregisteredOnly]);
  const scanRows = virtualScan
    ? scanVirtualizer.getVirtualItems().map((row) => ({ candidate: scanFiltered[row.index], row }))
    : scanFiltered.map((candidate) => ({ candidate, row: null }));
  const game = selectedId ? gamesById.get(selectedId) : undefined;
  const linkedGame = linkGameId ? gamesById.get(linkGameId) : undefined;
  function renderLibraryLaunch(game: Game, card = false) {
    const label = `启动 ${game.display_title}`;
    const blocked = taskActive
      ? '当前任务完成后可启动'
      : launchBlockReason(game, pathChecks[game.id]);
    return (
      <LaunchButton
        className={card ? 'library-play-button card-play-button' : 'library-play-button'}
        aria-label={label}
        title={blocked || label}
        disabled={!!blocked}
        launching={launchingIds.has(game.id)}
        showProgress={visibleLaunchingIds.has(game.id)}
        progressLabel={card ? '启动中…' : '启动中'}
        iconSize={14}
        onClick={(event) => {
          event.stopPropagation();
          void action(async () => {
            await playGame(game.id);
            setToast(`已发送“${game.display_title}”的启动请求。`);
          });
        }}
      />
    );
  }
  const staleRoot = !!scanJob.page && !!settings && scanJob.page.root !== settings.game_root;
  function setChoice(path: string, choice: Choice) {
    setChoices((current) => ({ ...current, [path]: { ...current[path], ...choice } }));
    if ('exe' in choice) {
      const config =
        choice.external_player ?? choices[path]?.external_player ?? qspConfig(candidates[path]);
      void api
        .suggestVersion(
          candidates[path].suggested_title,
          config ? config.game_file : choice.exe || null,
        )
        .then(([version]) => {
          setChoices((current) =>
            current[path]?.exe === choice.exe &&
            (current[path]?.external_player?.game_file ?? null) === (config?.game_file ?? null) &&
            !current[path]?.versionManual
              ? { ...current, [path]: { ...current[path], version } }
              : current,
          );
        })
        .catch((reason) => setError(String(reason)));
    }
  }

  const libraryEmpty = !games.length ? (
    <div className="empty">
      <h3>从你的游戏目录开始</h3>
      <p>打开设置选择 Game Root，再扫描目录。游戏文件保留原位。</p>
    </div>
  ) : !filtered.length ? (
    <div className="empty">没有匹配的游戏。</div>
  ) : null;

  const organizerTabs = (
    <div className="import-tabs organizer-tabs" role="tablist" aria-label="游戏整理功能">
      <button
        type="button"
        role="tab"
        aria-selected={organizerTab === 'duplicates'}
        className={organizerTab === 'duplicates' ? 'active' : ''}
        onClick={() => setOrganizerTab('duplicates')}
      >
        <Icon name="search" />
        重复检查
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={organizerTab === 'scan'}
        className={organizerTab === 'scan' ? 'active' : ''}
        onClick={() => setOrganizerTab('scan')}
      >
        <Icon name="scan" />
        目录扫描
      </button>
    </div>
  );

  return createElement(
    WindowCloseGuards.Provider,
    { value: windowClosing.guards },
    <div className={`app-shell${desktop ? ' app-shell-desktop' : ''}`}>
      <WindowTitleBar
        desktop={desktop}
        icon={appIcon}
        onError={setError}
        onClose={windowClosing.requestClose}
      />
      <aside className="sidebar">
        <div className="brand">
          <img src={appIcon} alt="" />
          <div>
            <strong>butter-manager</strong>
            <p>by Zhehao-w</p>
          </div>
        </div>
        <nav className="sidebar-nav" aria-label="主导航">
          <button
            className={!settingsOpen && !previewOpen && !importOpen ? 'active' : ''}
            aria-current={!settingsOpen && !previewOpen && !importOpen ? 'page' : undefined}
            onClick={() => navigate(() => showPreview(false))}
          >
            <Icon name="library" />
            游戏库<span className="nav-count">{games.length}</span>
          </button>
          <button
            className={!settingsOpen && importOpen ? 'active' : ''}
            aria-current={!settingsOpen && importOpen ? 'page' : undefined}
            onClick={() =>
              navigate(() => {
                showPreview(false);
                setImportOpen(true);
              })
            }
          >
            <Icon name="import" />
            导入
            {!!importRecoveryIssues.length && (
              <span className="nav-count recovery-count">需处理</span>
            )}
          </button>
          <button
            className={!settingsOpen && previewOpen ? 'active' : ''}
            aria-current={!settingsOpen && previewOpen ? 'page' : undefined}
            onClick={() => navigate(() => showPreview(true))}
          >
            <Icon name="scan" />
            游戏整理
          </button>
          <button
            disabled={!settings}
            className={settingsOpen && settingsSection === 'mtool' ? 'active' : ''}
            aria-current={settingsOpen && settingsSection === 'mtool' ? 'page' : undefined}
            onClick={() => openSettings('mtool')}
          >
            <Icon name="tool" />
            MTool
          </button>
        </nav>
        <div className="sidebar-art sidebar-art-decorated" aria-hidden="true">
          <img src={sidebarCharacter} alt="" draggable={false} />
        </div>
        <div className="sidebar-bottom">
          <button
            type="button"
            disabled={!settings}
            className={settingsOpen && settingsSection === 'library' ? 'active' : ''}
            aria-current={settingsOpen && settingsSection === 'library' ? 'page' : undefined}
            title="设置"
            onClick={() => openSettings('library')}
          >
            <Icon name="settings" />
            设置
            <span className="sidebar-version" aria-hidden="true">
              v{appVersion}
            </span>
          </button>
        </div>
      </aside>
      <div className={`workspace${importOpen && !settingsOpen ? ' import-workspace' : ''}`}>
        {!desktop && <div className="notice">浏览器预览。扫描、选择文件与启动需使用桌面程序。</div>}
        {renameRecovery && (
          <section className="import-recovery-notice header-actions" aria-label="目录改名恢复">
            <span role="status">{renameRecovery}</span>
            <button
              type="button"
              disabled={taskActive || organizationBusy || launchRequests.current.size > 0}
              onClick={() =>
                void organizationAction(async () => {
                  const saved = await api.retryDirectoryRename();
                  if (saved) acceptRelocated(saved);
                  setRenameRecovery(null);
                  setToast('目录改名已恢复。');
                })
              }
            >
              重试恢复
            </button>
          </section>
        )}
        {notice && <NotificationToast key={notice.id} notice={notice} onDismiss={dismiss} />}
        {taskJob.page && processing && taskJob.page.kind !== 'paths' && (
          <TaskProgress
            page={taskJob.page}
            onCancel={() =>
              void action(async () => {
                await api.cancel(taskId!);
                taskJob.markCancelling();
              })
            }
          />
        )}
        <main
          className={
            settingsOpen
              ? 'settings-main'
              : previewOpen
                ? 'scan-main'
                : importOpen
                  ? 'page-main'
                  : 'library-main'
          }
        >
          {!settingsOpen && !previewOpen && !importOpen && (
            <section className="library panel">
              <PageHeader
                icon="library"
                title={
                  <>
                    游戏库 <span className="count">{games.length}</span>
                  </>
                }
                description="管理本地游戏、启动方式与存档信息。"
              >
                <div className="header-actions">
                  <button
                    className="primary"
                    disabled={taskActive || !settings?.game_root}
                    onClick={() => void startScan()}
                  >
                    <Icon name="scan" />
                    {starting ? '准备中…' : '扫描目录'}
                  </button>
                </div>
              </PageHeader>
              <div className="library-toolbar">
                <SearchField
                  label="搜索游戏或别名"
                  placeholder="搜索游戏（名称、别名、路径）"
                  value={search}
                  onChange={setSearch}
                />
                <div className="view-toggle" role="group" aria-label="游戏库视图">
                  <button
                    aria-label="列表视图"
                    aria-pressed={layout === 'list'}
                    className={layout === 'list' ? 'active' : ''}
                    onClick={() => setLayout('list')}
                  >
                    <Icon name="list" />
                  </button>
                  <button
                    aria-label="卡片视图"
                    aria-pressed={layout === 'grid'}
                    className={layout === 'grid' ? 'active' : ''}
                    onClick={() => setLayout('grid')}
                  >
                    <Icon name="grid" />
                  </button>
                </div>
                <div className="header-actions library-controls">
                  <LibraryFilters
                    games={games}
                    tags={libraryTags}
                    onManageTags={() => setTagManagerOpen(true)}
                    value={filters}
                    onChange={(value) => {
                      setFilters(value);
                      setOtherEnginesOnly(false);
                    }}
                  />
                  {compactTools ? (
                    <QuickMenu
                      label="更多游戏库操作"
                      className={
                        'library-more' +
                        (selectionMode || issuesOnly || playingFirst ? ' active' : '')
                      }
                      trigger={selectionMode ? '选择中' : '更多'}
                    >
                      {libraryActions}
                    </QuickMenu>
                  ) : (
                    libraryActions
                  )}
                  <div className="library-sort-controls">
                    <SortField
                      label="游戏排序"
                      value={sort}
                      onChange={(value) => setSort(value as LibrarySort)}
                    >
                      {librarySortOptions.map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </SortField>
                  </div>
                </div>
              </div>
              {selectionMode ? (
                <LibraryBatchActions
                  selected={librarySelected.size}
                  total={filtered.length}
                  disabled={organizationBusy || taskActive}
                  waiting={launchingIds.size > 0}
                  busy={organizationBusy}
                  selectAll={layout === 'grid' ? selectAllControl() : undefined}
                  onStatus={(status) => void applyBatchStatus(status)}
                  onFavorite={(favorite) => void applyBatchFavorite(favorite)}
                  onClear={() => setLibrarySelected(new Set())}
                />
              ) : (
                <div className="library-quick-filters" role="group" aria-label="快捷筛选">
                  <button
                    type="button"
                    className="quick-filter-chip quick-filter-all"
                    aria-pressed={
                      !filters.favoritesOnly &&
                      !filters.tags?.length &&
                      !filters.statuses.length &&
                      !filters.engines.length &&
                      !filters.modes.length &&
                      !otherEnginesOnly &&
                      !issuesOnly
                    }
                    onClick={() => {
                      setFilters(emptyFilters());
                      setOtherEnginesOnly(false);
                      setIssuesOnly(false);
                    }}
                  >
                    <Icon name="library" size={16} />
                    全部
                  </button>
                  <button
                    type="button"
                    className="quick-filter-chip favorite-quick-filter"
                    aria-pressed={!!filters.favoritesOnly}
                    onClick={() =>
                      setFilters((current) => ({
                        ...current,
                        favoritesOnly: !current.favoritesOnly,
                      }))
                    }
                  >
                    <Icon name="star" size={16} filled={!!filters.favoritesOnly} />
                    收藏
                  </button>
                  <div className="quick-filter-section">
                    <span className="quick-filter-label">游玩状态</span>
                    <PlayQuickFilters
                      statuses={filters.statuses}
                      onChange={(statuses) => setFilters((current) => ({ ...current, statuses }))}
                    />
                  </div>
                  <div className="quick-filter-section quick-engine-section">
                    <span className="quick-filter-label">游戏引擎</span>
                    <EngineQuickFilters
                      games={games}
                      engines={filters.engines}
                      other={otherEnginesOnly}
                      onVisibleCountChange={setQuickEngineCount}
                      onChange={(engines, other) => {
                        setFilters((current) => ({ ...current, engines }));
                        setOtherEnginesOnly(other);
                      }}
                    />
                  </div>
                </div>
              )}
              <div
                className="library-content"
                style={
                  {
                    '--library-row-height': `${LIBRARY_ROW_HEIGHT}px`,
                    '--library-card-height': `${LIBRARY_CARD_HEIGHT}px`,
                  } as CSSProperties
                }
              >
                {layout === 'list' ? (
                  <table className="library-table" aria-rowcount={filtered.length + 1}>
                    <thead ref={libraryHeader}>
                      <tr>
                        <th scope="col">
                          <span className="library-game-heading">
                            {selectionMode && (
                              <span className="library-item-controls">{selectAllControl()}</span>
                            )}
                            游戏
                          </span>
                        </th>
                        <th scope="col">版本</th>
                        <th scope="col">启动方式</th>
                        <th scope="col">引擎</th>
                        <th scope="col">上次运行 / 入库</th>
                      </tr>
                    </thead>
                    <tbody
                      className="library-scroll"
                      ref={(element) => {
                        libraryScroll.current = element;
                      }}
                      aria-label="游戏列表"
                      tabIndex={0}
                      onScroll={(event) => {
                        viewScroll.current.library = event.currentTarget.scrollTop;
                        if (
                          libraryHeader.current &&
                          libraryHeader.current.scrollLeft !== event.currentTarget.scrollLeft
                        )
                          libraryHeader.current.scrollLeft = event.currentTarget.scrollLeft;
                      }}
                    >
                      {virtualized && (
                        <tr
                          className="virtual-spacer"
                          aria-hidden="true"
                          style={{ height: virtualizer.getTotalSize() }}
                        >
                          <td colSpan={5} />
                        </tr>
                      )}
                      {libraryRows.map(({ game: g, row }) => (
                        <tr
                          key={g.id}
                          data-library-game={g.id}
                          data-index={row?.index}
                          aria-rowindex={row ? row.index + 2 : filtered.indexOf(g) + 2}
                          style={
                            row
                              ? {
                                  position: 'absolute',
                                  top: 0,
                                  left: 0,
                                  width: '100%',
                                  transform: `translateY(${row.start}px)`,
                                }
                              : undefined
                          }
                          className={`${g.id === highlightedGameId ? 'selected' : ''} ${row ? 'virtual-row' : ''} ${selectionMode && librarySelected.has(g.id) ? 'is-batch-selected' : ''}`}
                          onMouseEnter={() => setHighlightedGameId(g.id)}
                          onFocus={() => setHighlightedGameId(g.id)}
                          onClick={(event) => {
                            if (
                              (event.target as Element).closest(
                                '.library-play-button, .library-item-controls, button.play-status, .quick-menu',
                              )
                            )
                              return;
                            if (selectionMode) toggleLibrarySelection(g.id);
                            else openGame(g.id);
                          }}
                        >
                          <td className="library-game-cell">
                            {itemControls(g)}
                            <div className="game-identity">
                              <GameMark game={g} />
                              <div className="game-identity-text">
                                <button className="game-link" title={g.display_title}>
                                  {g.display_title}
                                </button>
                                <div className="game-status-line">
                                  {libraryStatus(g)}
                                  <PathBadge check={pathChecks[g.id]} />
                                  <GameTags tags={g.tags} />
                                </div>
                              </div>
                            </div>
                            {renderLibraryLaunch(g)}
                          </td>
                          <td title={g.current_version === 'Unknown' ? '版本未知' : undefined}>
                            {displayVersion(g.current_version)}
                          </td>
                          <td>
                            <LaunchBadge game={g} />
                          </td>
                          <td title={g.engine === 'Unknown' ? '引擎未识别' : undefined}>
                            {g.engine === 'Unknown' ? '-' : g.engine}
                          </td>
                          <td className="library-activity-cell">
                            <span title={`上次运行：${formatTime(g.last_launched_at)}`}>
                              {formatTime(g.last_launched_at)}
                            </span>
                            <small title={`入库时间：${formatTime(g.created_at)}`}>
                              入库 {formatTime(g.created_at)}
                            </small>
                          </td>
                        </tr>
                      ))}
                      {libraryEmpty && (
                        <tr className="empty-row">
                          <td colSpan={5}>{libraryEmpty}</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                ) : (
                  <div
                    className="library-scroll"
                    ref={(element) => {
                      libraryScroll.current = element;
                    }}
                    aria-label="游戏列表"
                    tabIndex={0}
                    onScroll={(event) => {
                      viewScroll.current.library = event.currentTarget.scrollTop;
                      if (
                        libraryHeader.current &&
                        libraryHeader.current.scrollLeft !== event.currentTarget.scrollLeft
                      )
                        libraryHeader.current.scrollLeft = event.currentTarget.scrollLeft;
                    }}
                  >
                    <div
                      className={`game-grid ${virtualized ? 'virtual-card-grid' : ''}`}
                      aria-label="游戏卡片"
                      style={virtualized ? { height: virtualizer.getTotalSize() } : undefined}
                    >
                      {(virtualized
                        ? virtualizer.getVirtualItems()
                        : [{ index: 0, key: 'all', start: 0 }]
                      ).map((row) => (
                        <div
                          key={row.key}
                          className={virtualized ? 'virtual-card-row' : 'card-contents'}
                          data-index={virtualized ? row.index : undefined}
                          style={
                            virtualized
                              ? {
                                  transform: `translateY(${row.start}px)`,
                                  gridTemplateColumns: `repeat(${cardColumns}, minmax(0, 1fr))`,
                                }
                              : undefined
                          }
                        >
                          {(virtualized
                            ? filtered.slice(row.index * cardColumns, (row.index + 1) * cardColumns)
                            : filtered
                          ).map((g) => (
                            <article
                              key={g.id}
                              data-library-game={g.id}
                              className={`game-card ${g.id === highlightedGameId ? 'selected' : ''} ${selectionMode && librarySelected.has(g.id) ? 'is-batch-selected' : ''}`}
                              onMouseEnter={() => setHighlightedGameId(g.id)}
                              onFocus={() => setHighlightedGameId(g.id)}
                              onClick={(event) => {
                                if (
                                  (event.target as Element).closest(
                                    '.library-play-button, .library-item-controls, button.play-status, .quick-menu',
                                  )
                                )
                                  return;
                                if (selectionMode) toggleLibrarySelection(g.id);
                                else openGame(g.id);
                              }}
                            >
                              {itemControls(g)}
                              <GameMark game={g} large />
                              <button
                                type="button"
                                className="game-card-title"
                                aria-label={g.display_title}
                                title={g.display_title}
                              >
                                {g.display_title}
                              </button>
                              <div className="game-status-line">
                                {libraryStatus(g)}
                                <PathBadge check={pathChecks[g.id]} />
                              </div>
                              <div className="card-badges">
                                <LaunchBadge game={g} />
                                <span
                                  className="version-badge"
                                  title={displayVersion(g.current_version)}
                                >
                                  {displayVersion(g.current_version)}
                                </span>
                              </div>
                              <span
                                className="card-engine"
                                title={g.engine === 'Unknown' ? '引擎未识别' : g.engine}
                              >
                                <span>{g.engine === 'Unknown' ? '引擎未识别' : g.engine}</span>
                                <GameTags tags={g.tags} />
                              </span>
                              <span className="card-last-played">
                                <Icon name="clock" size={14} />
                                {formatTime(g.last_launched_at)}
                              </span>
                              {renderLibraryLaunch(g, true)}
                            </article>
                          ))}
                        </div>
                      ))}
                    </div>
                    {libraryEmpty}
                  </div>
                )}
              </div>
              <div className="library-footer">
                <p className="root-path">
                  <span>游戏目录</span>
                  <span className="root-path-value" title={settings?.game_root || '尚未设置'}>
                    {settings?.game_root || '尚未设置'}
                  </span>
                </p>
                <span className="library-total" role="status">
                  {search ||
                  filters.favoritesOnly ||
                  filters.tags?.length ||
                  filters.statuses.length ||
                  filters.engines.length ||
                  filters.modes.length ||
                  otherEnginesOnly ||
                  issuesOnly
                    ? `找到 ${filtered.length} / ${games.length} 个游戏`
                    : `共 ${games.length} 个游戏`}
                </span>
              </div>
            </section>
          )}
          <LibraryDuplicates
            games={games}
            visible={!settingsOpen && previewOpen && organizerTab === 'duplicates'}
            locked={starting || scanning || processing || importBusy || launchingIds.size > 0}
            tabs={organizerTabs}
            onActive={setDuplicateBusy}
            onOpen={openGame}
            onError={setError}
            onDeleted={(id, report) => {
              if (report.removed) {
                forgetGame(id, gamesById.get(id));
                setToast('重复游戏已送入回收站，保留的一份未改动。');
              } else void startLibraryCheck(true);
            }}
          />
          {!settingsOpen && previewOpen && organizerTab === 'scan' && (
            <section className="panel scan-page" aria-label="扫描结果页面">
              <PageHeader
                icon="scan"
                title={
                  <>
                    游戏整理 <span className="count">{preview.length}</span>
                  </>
                }
                description="确认启动文件和版本。切换页面后保留结果与选择。"
              >
                <div className="header-actions">
                  <button
                    disabled={taskActive || !settings?.game_root}
                    onClick={() => void startScan()}
                  >
                    <Icon name="scan" />
                    {starting ? '准备中…' : scanId ? '重新扫描' : '扫描目录'}
                  </button>
                  <button
                    className="primary"
                    disabled={taskActive || staleRoot || !selected.size}
                    onClick={() => void register()}
                  >
                    加入游戏库
                  </button>
                </div>
              </PageHeader>
              <div className="library-toolbar organizer-toolbar">
                <SearchField
                  label="搜索扫描结果"
                  placeholder="搜索文件夹、路径、启动文件或版本"
                  value={scanSearch}
                  onChange={setScanSearch}
                />
                {organizerTabs}
                <button
                  type="button"
                  className={`library-filter-button ${scanUnregisteredOnly ? 'active' : ''}`}
                  aria-pressed={scanUnregisteredOnly}
                  disabled={!preview.length}
                  onClick={() => setScanUnregisteredOnly((current) => !current)}
                >
                  <Icon name="filter" size={16} />
                  未入库
                </button>
                <SortField
                  label="扫描结果排序"
                  value={scanSort}
                  onChange={(value) => setScanSort(value as ScanSort)}
                >
                  <option value="unregistered-first">未入库优先</option>
                  <option value="registered-first">已入库优先</option>
                  <option value="name-asc">文件夹名称 · 正序</option>
                  <option value="name-desc">文件夹名称 · 倒序</option>
                  <option value="modified-desc">目录修改时间 · 最新</option>
                  <option value="modified-asc">目录修改时间 · 最早</option>
                </SortField>
                <div className="scan-selection-actions" role="group" aria-label="批量选择扫描结果">
                  <span className="muted">
                    已选 {selected.size} 项
                    {visibleSelections < selected.size
                      ? `（当前显示 ${visibleSelections} 项）`
                      : ''}
                  </span>
                  <button
                    type="button"
                    aria-pressed={scanAllSelected}
                    title={
                      scanAllSelected
                        ? '取消当前筛选结果的所有勾选'
                        : '选择当前筛选结果中所有可入库的游戏'
                    }
                    disabled={
                      taskActive || staleRoot || (!scanSelectable.length && !visibleSelections)
                    }
                    onClick={() =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (scanAllSelected) {
                          for (const candidate of scanFiltered) next.delete(candidate.install_path);
                        } else {
                          for (const candidate of scanSelectable) next.add(candidate.install_path);
                        }
                        return next;
                      })
                    }
                  >
                    {scanAllSelected ? '全不选' : '全选'}
                  </button>
                </div>
              </div>
              {staleRoot && (
                <p className="notice">扫描结果来自之前的游戏目录，请重新扫描后入库。</p>
              )}
              <div
                className="scan-scroll"
                ref={scanScroll}
                role="region"
                aria-label="扫描游戏列表"
                onScroll={(event) => {
                  viewScroll.current.scan = event.currentTarget.scrollTop;
                }}
              >
                {!scanId ? (
                  <div className="empty">
                    <h3>扫描本地游戏目录</h3>
                    <p>
                      {settings?.game_root
                        ? '点击“扫描目录”，查找新游戏并确认入库。'
                        : '先在侧边栏设置中选择游戏库根目录。'}
                    </p>
                  </div>
                ) : !scanFiltered.length ? (
                  <div className="empty">
                    <h3>
                      {scanSearch
                        ? '没有匹配的扫描结果'
                        : scanUnregisteredOnly
                          ? '没有未入库的游戏'
                          : scanning
                            ? '正在查找游戏…'
                            : '没有扫描结果'}
                    </h3>
                    <p>
                      {scanSearch
                        ? '试试其他文件夹名称、路径或版本。'
                        : scanUnregisteredOnly
                          ? '关闭“未入库”可查看已入库游戏。'
                          : '扫描结果将在这里显示。'}
                    </p>
                  </div>
                ) : null}
                <div
                  className={virtualScan ? 'scan-items virtual-scan-items' : 'scan-items'}
                  style={virtualScan ? { height: scanVirtualizer.getTotalSize() } : undefined}
                >
                  {scanRows.map(({ candidate, row }) => (
                    <div
                      key={candidate.install_path}
                      className={row ? 'scan-virtual-row' : 'scan-row'}
                      data-index={row?.index}
                      ref={row ? scanVirtualizer.measureElement : undefined}
                      style={
                        row
                          ? {
                              transform: `translateY(${row.start}px)`,
                              height: scanScrolling ? row.size : undefined,
                              overflow: scanScrolling ? 'clip' : undefined,
                            }
                          : undefined
                      }
                    >
                      <CandidateRow
                        key={candidate.install_path}
                        candidate={candidate}
                        canLink={games.length > 0}
                        onLink={() => {
                          setLinkCandidate(candidate);
                          setLinkGameId('');
                        }}
                        registeredGame={
                          candidate.registered_id
                            ? gamesById.get(candidate.registered_id)
                            : undefined
                        }
                        expanded={expandedCandidates.has(candidate.install_path)}
                        onExpanded={(expanded) =>
                          setExpandedCandidates((current) => {
                            const next = new Set(current);
                            if (expanded) next.add(candidate.install_path);
                            else next.delete(candidate.install_path);
                            return next;
                          })
                        }
                        choice={choices[candidate.install_path]}
                        selected={selected.has(candidate.install_path)}
                        disabled={taskActive || staleRoot}
                        onToggle={(checked) =>
                          setSelected((current) => {
                            const next = new Set(current);
                            if (checked) next.add(candidate.install_path);
                            else next.delete(candidate.install_path);
                            return next;
                          })
                        }
                        onChoice={(choice) => setChoice(candidate.install_path, choice)}
                        onDeep={() =>
                          void action(async () => {
                            if (scanId)
                              setTaskId(await api.deepAnalyze(scanId, candidate.install_path));
                          })
                        }
                        onError={setError}
                      />
                    </div>
                  ))}
                </div>
                {!!scanJob.page?.warnings.length && (
                  <details className="analysis">
                    <summary>查看扫描诊断</summary>
                    <Warnings warnings={scanJob.page.warnings} />
                  </details>
                )}
                {scanJob.page?.status === 'failed' && scanJob.page.error && (
                  <details className="analysis">
                    <summary>扫描未完成，查看原因</summary>
                    <p className="error">{scanJob.page.error}</p>
                  </details>
                )}
              </div>
              <div className="scan-summary">
                <span>
                  显示 {scanFiltered.length} / {preview.length} 项 · 未入库{' '}
                  {preview.filter((candidate) => !candidate.registered_id).length} 项
                </span>
                {scanJob.page && (
                  <span>
                    {
                      (
                        {
                          completed: '扫描完成',
                          cancelled: '扫描已取消',
                          failed: '扫描失败 · 已完成结果保留',
                          cancel_requested: '正在取消扫描',
                          running: '正在扫描',
                        } as const
                      )[scanJob.page.status]
                    }
                  </span>
                )}
                <span>目录修改时间来自文件夹自身</span>
              </div>
            </section>
          )}
          {settings && (
            <ImportPage
              recoveryIssues={importRecoveryIssues}
              settings={settings}
              games={games}
              visible={!settingsOpen && importOpen}
              locked={starting || scanning || processing || duplicateBusy || launchingIds.size > 0}
              onActive={setImportBusy}
              onUpdated={() => {
                void api
                  .games()
                  .then(setGames)
                  .catch((e) => setError(String(e)));
              }}
              onError={setError}
              onOpenGame={openGame}
            />
          )}
          {settingsOpen && settings && (
            <SettingsPage
              settings={settings}
              initialSection={settingsSection}
              scrollPositions={settingsScroll}
              navigationGuard={settingsGuard}
              locked={taskActive || launchingIds.size > 0}
              onMigrated={(report) => {
                libraryEpoch.current++;
                setGames(report.games);
                setSettings(report.settings);
                setPathChecks({});
                setAnalyses({});
                setAnalysisNotices({});
                setLinkCandidate(null);
                setToast(`路径已迁移：${report.migrated} 个游戏，跳过 ${report.skipped} 个。`);
                void startLibraryCheck(true);
              }}
              onReset={async (confirmation) => {
                const report = await api.clearLibrary(confirmation);
                libraryEpoch.current += 1;
                setGames([]);
                setLibraryTags([]);
                setLibrarySelected(new Set());
                setPathChecks({});
                setIssuesOnly(false);
                setLinkCandidate(null);
                setSettings(report.settings);
                setSelectedId(null);
                setHighlightedGameId(null);
                currentScanId.current = null;
                setScanId(null);
                setTaskId(null);
                setAnalysisGameId(null);
                setAnalyses({});
                setAnalysisNotices({});
                setCandidates({});
                setChoices({});
                setSelected(new Set());
                autoSelected.current.clear();
                showPreview(false, true);
                setScanSearch('');
                setScanUnregisteredOnly(false);
                setExpandedCandidates(new Set());
                setSearch('');
                setSettingsOpen(false);
                setError('');
                setToast(report.warning || '数据库已清空，设置已重置。请重新选择游戏目录。');
              }}
              onSave={async (next) => {
                const saved = await api.saveSettings(next);
                setSettings(saved);
                setSaved('设置已保存。');
              }}
            />
          )}
        </main>
        <div className="task-banner-rail">
          {scanJob.page && scanJob.page.id === scanId && (
            <TaskBanner
              key={scanJob.page.id}
              page={scanJob.page}
              onViewResults={() =>
                navigate(() => {
                  setOrganizerTab('scan');
                  showPreview(true);
                })
              }
              onSkip={(path) => void action(() => api.skip(scanJob.page!.id, path))}
              onCancel={() =>
                void action(async () => {
                  await api.cancel(scanJob.page!.id);
                  scanJob.markCancelling();
                })
              }
            />
          )}
          {showCheckBanner && taskJob.page?.kind === 'paths' && taskJob.page.id === taskId && (
            <TaskBanner
              key={taskJob.page.id}
              page={taskJob.page}
              onCancel={() =>
                void action(async () => {
                  await api.cancel(taskJob.page!.id);
                  taskJob.markCancelling();
                })
              }
            />
          )}
        </div>
      </div>
      {linkCandidate && (
        <Modal
          title="关联已有游戏"
          variant="detail"
          onClose={() => {
            if (!linkBusy) setLinkCandidate(null);
          }}
        >
          <p>选择要关联到这个目录的现有库记录，预览后确认。不会作为新游戏重复入库。</p>
          <p className="path">新目录：{linkCandidate.install_path}</p>
          <label className="relocation-field">
            已有游戏记录
            <select
              aria-label="已有游戏记录"
              value={linkGameId}
              disabled={linkBusy}
              onChange={(event) => setLinkGameId(event.target.value)}
            >
              <option value="">请选择现有记录</option>
              {[...games]
                .sort(
                  (a, b) =>
                    Number(pathChecks[b.id]?.state === 'missing_directory') -
                      Number(pathChecks[a.id]?.state === 'missing_directory') ||
                    a.display_title.localeCompare(b.display_title),
                )
                .map((game) => (
                  <option key={game.id} value={game.id}>
                    {pathChecks[game.id]?.state === 'missing_directory' ? '[目录缺失] ' : ''}
                    {game.display_title} · {game.install_path}
                  </option>
                ))}
            </select>
          </label>
          {linkedGame && (
            <RelocationEditor
              game={linkedGame}
              path={linkCandidate.install_path}
              onBusy={setLinkBusy}
              locked={taskActive}
              onCancel={() => setLinkCandidate(null)}
              onSaved={(saved) => {
                acceptRelocated(saved);
                setLinkCandidate(null);
                setToast('已关联现有记录，历史与资料保留。');
              }}
            />
          )}
        </Modal>
      )}
      {tagManagerOpen && (
        <TagManager
          tags={libraryTags}
          games={games}
          locked={taskActive || playStatusSaving || organizationBusy || launchingIds.size > 0}
          onChanged={refreshOrganization}
          onClose={() => setTagManagerOpen(false)}
        />
      )}
      {game && settings && (
        <GameDetail
          key={game.id}
          game={game}
          libraryTags={libraryTags}
          onManageTags={() => setTagManagerOpen(true)}
          settings={settings}
          pathCheck={pathChecks[game.id]}
          onRemoved={() => removeRecord(game.id)}
          onDeleted={(report) => {
            if (report.removed) {
              forgetGame(game.id, game);
              setToast('游戏文件已送入回收站。');
            } else void startLibraryCheck(true);
          }}
          onRelocated={acceptRelocated}
          analysis={analyses[game.id] || null}
          analysisNotice={analysisNotices[game.id] || ''}
          analysisJob={analysisGameId === game.id ? taskJob.page : null}
          analyzing={analysisGameId === game.id && processing}
          analysisLocked={taskActive}
          onAnalyze={async () => {
            setAnalysisNotices((current) => ({ ...current, [game.id]: '' }));
            const id = await api.startGameAnalysis(game.id);
            setAnalysisGameId(game.id);
            setTaskId(id);
          }}
          onCancelAnalysis={async () => {
            await api.cancel(taskId!);
            taskJob.markCancelling();
          }}
          launching={launchingIds.has(game.id)}
          launchProgressVisible={visibleLaunchingIds.has(game.id)}
          onPlay={(configuration) => playGame(game.id, configuration)}
          statusLocked={taskActive || playStatusSaving || launchingIds.size > 0}
          onStatusChange={(status) => savePlayStatus(game.id, status)}
          onSavePathsChanged={(saved) =>
            setGames((current) =>
              current.map((g) =>
                g.id === saved.id
                  ? { ...g, save_paths: saved.save_paths, updated_at: saved.updated_at }
                  : g,
              ),
            )
          }
          onSaved={(saved) => {
            setLibraryTags((current) => [
              ...new Map([...current, ...saved.tags].map((tag) => [tag.id, tag])).values(),
            ]);
            setGames((current) => current.map((g) => (g.id === saved.id ? saved : g)));
            if (
              saved.main_executable !== game.main_executable ||
              saved.working_directory !== game.working_directory ||
              saved.launch_type !== game.launch_type ||
              JSON.stringify(saved.external_player ?? null) !==
                JSON.stringify(game.external_player ?? null) ||
              saved.mtool_target_exe !== game.mtool_target_exe ||
              saved.mtool_strategy !== game.mtool_strategy
            ) {
              setPathChecks((current) => {
                const next = { ...current };
                delete next[saved.id];
                return next;
              });
              void startLibraryCheck(true);
            }
          }}
          onClose={() => setSelectedId(null)}
        />
      )}
      {windowClosing.confirm && (
        <DiscardConfirmation
          onKeep={windowClosing.cancel}
          onDiscard={() => void windowClosing.approve(false)}
          onSave={() => void windowClosing.approve(true)}
          busy={windowClosing.saving}
          error={windowClosing.error}
        />
      )}
    </div>,
  );
}

function TaskProgress({ page, onCancel }: { page: JobPage; onCancel: () => void }) {
  return (
    <section className="panel task-panel" role="status">
      <div className="section-heading">
        <div>
          <h3>
            {page.kind === 'analysis' ? '分析' : '加入游戏库'} ·{' '}
            {page.status === 'cancel_requested' ? '正在取消，等待磁盘操作返回…' : page.phase}
          </h3>
          <p>
            {page.total
              ? `${page.processed} / ${page.total}`
              : `已发现 ${page.change_count} 个目录`}{' '}
            · {(page.elapsed_ms / 1000).toFixed(1)} 秒
          </p>
        </div>
        <button disabled={page.status === 'cancel_requested'} onClick={onCancel}>
          取消任务
        </button>
      </div>
      {page.total > 0 && (
        <ProgressBar label="任务完成进度" max={page.total} value={page.processed} />
      )}
      {page.idle_ms >= 3000 && page.status === 'running' && (
        <p className="muted">目录读取较久，可能正在等待磁盘响应。可以取消当前任务。</p>
      )}
      {Object.entries(page.active).map(([path, current]) => (
        <div className="active-item" key={path}>
          <span className="path">{current}</span>
        </div>
      ))}
    </section>
  );
}
function CandidateRow({
  candidate,
  canLink,
  onLink,
  registeredGame,
  expanded,
  onExpanded,
  choice,
  selected,
  disabled,
  onToggle,
  onChoice,
  onDeep,
  onError,
}: {
  candidate: ScanCandidate;
  canLink: boolean;
  onLink: () => void;
  registeredGame?: Game;
  expanded: boolean;
  onExpanded: (expanded: boolean) => void;
  choice?: Choice;
  selected: boolean;
  disabled: boolean;
  onToggle: (value: boolean) => void;
  onChoice: (value: Choice) => void;
  onDeep: () => void;
  onError: (error: string) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const exe = registeredGame
    ? registeredGame.main_executable
    : choice?.exe === undefined
      ? suggestedPlayer(candidate)
      : choice.exe;
  const qsp = registeredGame
    ? (registeredGame.external_player ?? null)
    : (choice?.external_player ?? qspConfig(candidate));
  const canSelect = canSelectScanCandidate(candidate, choice);
  return (
    <div className="scan-item">
      <div className="candidate-heading">
        <label className="check">
          <input
            type="checkbox"
            disabled={disabled || !!candidate.registered_id || !canSelect}
            checked={selected}
            onChange={(event) => onToggle(event.target.checked)}
          />
          <strong>{candidate.suggested_title}</strong>
        </label>
        <span className="muted">
          {candidate.registered_id ? '已入库' : statusText[candidate.status]}
        </span>
      </div>
      <div className="candidate-controls">
        {!qsp &&
          (registeredGame?.launch_type === 'MTOOL' ||
            (!candidate.registered_id &&
              candidate.mtool_detected &&
              launchFileKind(exe) === 'exe')) && <LaunchBadge label="公共 MTool" />}
        <span className="path" title={candidate.install_path}>
          {qsp
            ? `QSP 主游戏文件：${qsp.game_file || '未选择'}`
            : exe
              ? `启动文件：${exe}`
              : candidate.registered_id
                ? '启动文件未配置，请在游戏详情中设置'
                : candidate.status === 'pending'
                  ? '等待分析…'
                  : '请选择启动文件'}
        </span>
        {!candidate.registered_id && !qsp && (
          <button disabled={disabled} onClick={() => onExpanded(!expanded)}>
            更改启动文件
          </button>
        )}
        {candidate.registered_id ? (
          <span className="registered-version">
            入库版本：
            {displayVersion(registeredGame?.current_version || candidate.suggested_version)}
          </span>
        ) : (
          <label>
            版本
            <input
              aria-label={`${candidate.suggested_title}版本`}
              disabled={disabled || !!candidate.registered_id}
              placeholder="-"
              value={versionInput(choice?.version ?? candidate.suggested_version)}
              onChange={(event) =>
                onChoice({ version: event.target.value || 'Unknown', versionManual: true })
              }
            />
          </label>
        )}
      </div>
      <div className="candidate-meta">
        <span className="path" title={candidate.install_path}>
          {candidate.install_path}
        </span>
        <span>目录修改：{directoryTime(candidate.directory_modified_ms)}</span>
      </div>
      {!!candidate.save_paths?.length && (
        <p className="detected-saves">
          识别存档：{candidate.save_paths.map((path) => path.replace('<GAME>/', '')).join('、')}
        </p>
      )}
      {!candidate.registered_id && canLink && (
        <button className="link-record-button" disabled={disabled} onClick={onLink}>
          关联已有游戏…
        </button>
      )}
      {qsp && !candidate.registered_id && (
        <QspConfiguration
          root={candidate.install_path}
          player={exe}
          config={qsp}
          detection={candidate.qsp}
          disabled={disabled}
          onChange={(player, config) => onChoice({ exe: player, external_player: config })}
          onError={onError}
        />
      )}
      {expanded && !candidate.registered_id && !qsp && (
        <div className="override">
          <select
            aria-label="选择候选启动文件"
            disabled={disabled}
            value={exe || ''}
            onChange={(event) => onChoice({ exe: optional(event.target.value) })}
          >
            <option value="">留待配置</option>
            {exe && !candidate.executables.some((e) => e.relative_path === exe) && (
              <option value={exe}>{exe}</option>
            )}
            {candidate.executables.map((e) => (
              <option key={e.relative_path} value={e.relative_path}>
                {e.relative_path}
              </option>
            ))}
          </select>
          <BrowseButton
            disabled={disabled || choosing}
            onClick={() => {
              setChoosing(true);
              void api
                .chooseLaunchFile(candidate.install_path)
                .then((value) => {
                  if (value)
                    onChoice(
                      isQspFile(value)
                        ? {
                            exe: candidate.qsp?.recommended_player || null,
                            external_player: localQsp(value),
                          }
                        : { exe: value },
                    );
                })
                .catch((error) => onError(String(error)))
                .finally(() => setChoosing(false));
            }}
          >
            {choosing ? '选择中…' : '浏览启动文件…'}
          </BrowseButton>
          <button disabled={disabled} onClick={onDeep}>
            单独深度分析
          </button>
        </div>
      )}
      {candidate.status === 'error' && (
        <p className="error">目录无法完整读取，可检查路径后重试。</p>
      )}
    </div>
  );
}

function DiscardConfirmation({
  onDiscard,
  onKeep,
  actionLabel = '放弃并关闭',
  onSave,
  busy = false,
  error,
}: {
  onDiscard: () => void;
  onKeep: () => void;
  actionLabel?: string;
  onSave?: () => void;
  busy?: boolean;
  error?: string;
}) {
  const showBusy = useDelayedBusy(busy);
  return (
    <Modal
      title={onSave ? '关闭前保存修改？' : '放弃未保存修改？'}
      variant="confirm"
      onClose={onKeep}
      footer={
        <div className="confirmation-actions">
          <button disabled={busy} onClick={onKeep}>
            {onSave ? '取消关闭' : '继续编辑'}
          </button>
          <button disabled={busy} className="warning" onClick={onDiscard}>
            {actionLabel}
          </button>
          {onSave && (
            <button disabled={busy} aria-busy={busy} className="primary" onClick={onSave}>
              {showBusy ? '保存中…' : '保存并关闭'}
            </button>
          )}
        </div>
      }
    >
      <p>资料尚未保存，可以继续编辑或放弃修改。</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
function SettingsPage({
  settings,
  initialSection,
  scrollPositions,
  navigationGuard,
  locked,
  onSave,
  onReset,
  onMigrated,
}: {
  settings: Settings;
  initialSection: SettingsSection;
  scrollPositions: RefObject<Record<SettingsSection, number>>;
  navigationGuard: RefObject<((go: () => void) => void) | null>;
  locked: boolean;
  onSave: (settings: Settings) => Promise<void>;
  onReset: (confirmation: string) => Promise<void>;
  onMigrated: (report: import('./types').LibraryRelocationReport) => void;
}) {
  const [draft, setDraft] = useState(settings);
  const formId = useId();
  const section = initialSection;
  const sectionScroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (sectionScroll.current) sectionScroll.current.scrollTop = scrollPositions.current[section];
  }, [section, scrollPositions]);
  const pendingNavigation = useRef<(() => void) | null>(null);
  useEffect(() => {
    setDraft(settings);
  }, [settings]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [licenseOpen, setLicenseOpen] = useState<'icons' | 'virtual' | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const dirty = JSON.stringify(settings) !== JSON.stringify(draft);
  const [toolChecks, setToolChecks] = useState<ToolCheck[]>([]);
  const [toolMessage, setToolMessage] = useState('');
  useEffect(() => {
    setToolChecks([]);
    setToolMessage('');
  }, [settings]);
  async function toolAction(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setToolMessage('');
    try {
      await action();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  function requestNavigation(go: () => void) {
    if (busy) return;
    if (dirty) {
      pendingNavigation.current = go;
      setConfirmClose(true);
    } else go();
  }
  async function saveSettings() {
    if (busy || locked) return false;
    const form = document.getElementById(formId) as HTMLFormElement | null;
    if (form && !form.reportValidity()) return false;
    setBusy(true);
    setError('');
    try {
      await onSave(draft);
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }
  useWindowCloseGuard({ dirty, busy, save: saveSettings });
  useEffect(() => {
    navigationGuard.current = requestNavigation;
    return () => {
      navigationGuard.current = null;
    };
  });
  function field(key: keyof Settings, value: string) {
    setDraft((current) => ({ ...current, [key]: value }));
  }
  async function browse(key: 'game_root' | 'mtool_root') {
    setBusy(true);
    setError('');
    try {
      const path = await api.chooseDirectory();
      if (path) field(key, path);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className={`settings-page${section === 'library' ? ' settings-page-library' : ''}`}
      aria-label={section === 'mtool' ? 'MTool页面' : '设置页面'}
    >
      <PageHeader
        icon={section === 'mtool' ? 'tool' : 'settings'}
        title={section === 'mtool' ? 'MTool' : '设置'}
        description={
          section === 'mtool'
            ? '配置共享 MTool 的目录与启动程序，配置仅保存在本机。'
            : '选择已有游戏目录，配置扫描线程与本地资料。'
        }
      >
        {section === 'library' && (
          <button
            type="submit"
            form={formId}
            className="primary settings-save"
            disabled={!dirty || busy || locked || confirmClose || resetOpen}
          >
            <Icon name="save" size={16} />
            保存设置
          </button>
        )}
      </PageHeader>
      {confirmClose && (
        <DiscardConfirmation
          actionLabel="放弃并切换"
          onDiscard={() => {
            setConfirmClose(false);
            setDraft(settings);
            pendingNavigation.current?.();
            pendingNavigation.current = null;
          }}
          onKeep={() => {
            setConfirmClose(false);
            pendingNavigation.current = null;
          }}
        />
      )}
      <div
        className="settings-scroll"
        ref={sectionScroll}
        onScroll={(event) => {
          scrollPositions.current[section] = event.currentTarget.scrollTop;
        }}
      >
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            if (!dirty || busy || locked || confirmClose || resetOpen) return;
            void saveSettings();
          }}
        >
          {(error || locked) && (
            <div className={error ? 'error' : 'notice'} role={error ? 'alert' : 'status'}>
              {error || '当前任务或启动请求结束后可修改设置或清空库。'}
            </div>
          )}
          <fieldset disabled={busy || locked || confirmClose || resetOpen}>
            <section className="settings-card panel" hidden={section !== 'library'}>
              <CardTitle
                icon="folder"
                iconSize={22}
                description="扫描根目录中的游戏，游戏文件保留原位。"
              >
                游戏库与扫描
              </CardTitle>
              <div className="form-grid settings-library-fields">
                <label>
                  游戏库根目录（Game Root）
                  <div className="path-input">
                    <input
                      value={draft.game_root}
                      onChange={(event) => field('game_root', event.target.value)}
                    />
                    <BrowseButton type="button" onClick={() => void browse('game_root')}>
                      浏览目录…
                    </BrowseButton>
                  </div>
                </label>
                <label>
                  扫描线程
                  <select
                    value={draft.scan_workers}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        scan_workers: Number(event.target.value),
                      }))
                    }
                  >
                    <option value={1}>低占用 · 1 线程</option>
                    <option value={2}>均衡 · 2 线程（默认）</option>
                    <option value={4}>性能 · 4 线程</option>
                  </select>
                  <span className="muted">保存后用于下一次扫描。</span>
                </label>
              </div>
            </section>
            <section className="settings-card panel" hidden={section !== 'mtool'}>
              <CardTitle icon="tool" iconSize={22} description="让多个游戏使用同一套 MTool。">
                共享 MTool
              </CardTitle>
              <div className="header-actions mtool-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={dirty || !settings.mtool_root}
                  onClick={() =>
                    void toolAction(async () => {
                      await api.runMtool();
                      setToolMessage('MTool 启动请求已发送。');
                    })
                  }
                >
                  <Icon name="play" />
                  运行 MTool
                </button>
                <button
                  type="button"
                  disabled={dirty || !settings.mtool_root}
                  onClick={() =>
                    void toolAction(async () => {
                      setToolChecks(await api.checkMtool());
                      setToolMessage(
                        '文件检查完成，已检查公共 MTool、注入器及 32 / 64 位 Loader。',
                      );
                    })
                  }
                >
                  验证 MTool 文件
                </button>
              </div>
              <p className="muted">
                直接打开共享目录中的 MTool.exe，工作目录使用共享目录。修改配置后请先保存。
              </p>
              {toolMessage && <p role="status">{toolMessage}</p>}
              {!!toolChecks.length && (
                <ul className="tool-checks">
                  {toolChecks.map((check) => (
                    <li key={check.label}>
                      <strong>
                        {check.label} · {check.available ? '可访问' : '需检查'}
                      </strong>
                      <span className="path">{check.path}</span>
                      <span className="muted">{check.message}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="form-grid">
                <label className="full">
                  共享 MTool 目录（Shared MTool Root）
                  <div className="path-input">
                    <input
                      value={draft.mtool_root}
                      onChange={(event) => field('mtool_root', event.target.value)}
                    />
                    <BrowseButton type="button" onClick={() => void browse('mtool_root')}>
                      浏览目录…
                    </BrowseButton>
                  </div>
                </label>
                <label>
                  注入器路径（相对共享目录）
                  <input
                    required
                    value={draft.mtool_injector}
                    onChange={(event) => field('mtool_injector', event.target.value)}
                  />
                </label>
                <label>
                  运行程序路径（相对共享目录）
                  <input
                    required
                    value={draft.mtool_runtime}
                    onChange={(event) => field('mtool_runtime', event.target.value)}
                  />
                </label>
              </div>
            </section>
            <div className="footer-actions" hidden={section !== 'mtool'}>
              <span className="muted">配置保存在本地。</span>
              <button className="primary" disabled={!dirty}>
                保存设置
              </button>
            </div>
          </fieldset>
        </form>
        <section className="about-card panel" hidden={section !== 'library'} aria-label="关于应用">
          <div className="settings-about-heading">
            <CardTitle icon="info" iconSize={22} description="本地游戏管理与存档工具。">
              关于应用
            </CardTitle>
            <div className="settings-build-info">
              <span className="mode">v{appVersion}</span>
              <small className="muted" title="构建提交">
                构建 {typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : '未知'}
              </small>
            </div>
          </div>
          <BrowseButton disabled={busy} onClick={() => void toolAction(api.openDataDirectory)}>
            打开数据目录
          </BrowseButton>
          <div className="settings-licenses">
            <button
              type="button"
              className="settings-license-link"
              onClick={() => setLicenseOpen('icons')}
            >
              <span>开源图标：Lucide · 许可说明</span>
              <Icon name="next" size={16} />
            </button>
            <button
              type="button"
              className="settings-license-link"
              onClick={() => setLicenseOpen('virtual')}
            >
              <span>依赖组件：TanStack Virtual / 存档编解码 · 许可说明</span>
              <Icon name="next" size={16} />
            </button>
          </div>
        </section>
        <details
          className="settings-maintenance panel"
          hidden={section !== 'library'}
          onToggle={(event) => {
            if (!event.currentTarget.open && !busy) {
              setResetOpen(false);
              setConfirmation('');
            }
          }}
        >
          <summary
            onClick={(event) => {
              if (busy) event.preventDefault();
            }}
          >
            <span className="section-icon">
              <Icon name="tool" size={22} />
            </span>
            <span className="maintenance-heading">
              <span className="maintenance-title">
                高级维护 <span className="maintenance-warning">谨慎操作</span>
              </span>
              <span className="muted">仅影响管理记录，游戏与存档文件保留原位。</span>
            </span>
            <span className="maintenance-chevron">
              <Icon name="next" size={18} />
            </span>
          </summary>
          <LibraryRelocation
            root={settings.game_root}
            locked={busy || locked || dirty || confirmClose}
            lockReason={
              dirty
                ? '请先保存或放弃当前设置修改，再预览路径迁移。'
                : '有任务正在执行，请等待完成后再预览迁移。'
            }
            onBusy={setBusy}
            onMigrated={onMigrated}
          />
          <section className="reset-library" aria-label="清空游戏库">
            <h3>清空游戏库</h3>
            <p>清除全部管理记录和设置，游戏与存档文件保持原位。</p>
            {resetOpen ? (
              <Modal
                title="清空游戏库？"
                variant="confirm"
                onClose={() => {
                  if (!busy) {
                    setResetOpen(false);
                    setConfirmation('');
                  }
                }}
              >
                <div role="alert">
                  <p>
                    删除数据库中的全部游戏、别名、存档路径记录、运行历史和设置。游戏与存档文件保持原位。
                  </p>
                  <label>
                    输入“清空数据库”确认
                    <input
                      aria-label="清空确认"
                      value={confirmation}
                      disabled={busy}
                      onChange={(e) => setConfirmation(e.target.value)}
                    />
                  </label>
                  <div className="footer-actions">
                    <button
                      disabled={busy}
                      onClick={() => {
                        setResetOpen(false);
                        setConfirmation('');
                      }}
                    >
                      取消清空
                    </button>
                    <button
                      className="danger"
                      disabled={busy || locked || confirmation !== '清空数据库'}
                      onClick={() => {
                        setBusy(true);
                        setError('');
                        void onReset(confirmation)
                          .catch((reason) => setError(String(reason)))
                          .finally(() => setBusy(false));
                      }}
                    >
                      {busy ? '正在清空…' : '确认清空数据库'}
                    </button>
                  </div>
                </div>
              </Modal>
            ) : (
              <button
                className="danger"
                disabled={busy || locked || confirmClose}
                onClick={() => setResetOpen(true)}
              >
                清空库…
              </button>
            )}
          </section>
        </details>
      </div>
      {licenseOpen && (
        <Modal
          title={licenseOpen === 'icons' ? 'Lucide · 许可说明' : '依赖组件 · 许可说明'}
          className="settings-license-modal"
          onClose={() => setLicenseOpen(null)}
        >
          <CodeBlock>{licenseOpen === 'icons' ? iconLicense : virtualLicense}</CodeBlock>
        </Modal>
      )}
    </section>
  );
}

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

function GameDetail({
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
  const previousGame = useRef(game);
  useEffect(() => {
    const before = previousGame.current;
    previousGame.current = game;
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
  const previousStatus = useRef(game.play_status);
  const pendingStatus = useRef<Promise<PlayStatus> | null>(null);
  useEffect(() => {
    const old = previousStatus.current;
    setDraft((current) =>
      current.play_status === old ? { ...current, play_status: game.play_status } : current,
    );
    previousStatus.current = game.play_status;
  }, [game.play_status]);
  const [aliases, setAliases] = useState(game.aliases.join('\n'));
  const [saves, setSaves] = useState(game.save_paths.join('\n'));
  const [saveToOpen, setSaveToOpen] = useState('');
  const [saveEditorOpen, setSaveEditorOpen] = useState(false);
  const editorSaveBaseline = useRef<string | null>(null);
  async function openSaveEditor() {
    try {
      if (pendingStatus.current) await pendingStatus.current;
      editorSaveBaseline.current = saves;
      setSaveEditorOpen(true);
    } catch (reason) {
      setMessage(String(reason));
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
  const saveFeedbackTimer = useRef<number | null>(null);
  const saveFeedbackOwner = useRef(0);
  useEffect(
    () => () => {
      if (saveFeedbackTimer.current !== null) window.clearTimeout(saveFeedbackTimer.current);
      saveFeedbackTimer.current = null;
      saveFeedbackOwner.current += 1;
    },
    [],
  );
  function beginSaveFeedback(progress: string) {
    if (saveFeedbackTimer.current !== null) window.clearTimeout(saveFeedbackTimer.current);
    const owner = ++saveFeedbackOwner.current;
    const timer = window.setTimeout(() => {
      if (owner !== saveFeedbackOwner.current) return;
      saveFeedbackTimer.current = null;
      setMessage(progress);
    }, 300);
    saveFeedbackTimer.current = timer;
    return (result?: string, saved = false) => {
      if (owner !== saveFeedbackOwner.current) return;
      window.clearTimeout(timer);
      saveFeedbackTimer.current = null;
      if (result) {
        if (saved) setSaved(result);
        else setMessage(result);
      }
    };
  }
  const [confirmClose, setConfirmClose] = useState(false);
  const edit = {
    ...draft,
    play_status: game.play_status,
    tags: appendTag(draft.tags ?? [], tagInput, libraryTags),
    aliases: lines(aliases),
    save_paths: lines(saves),
  };
  const configuration = {
    mtool_strategy: draft.mtool_strategy ?? game.mtool_strategy ?? 'INJECT',
    launch_arguments: draft.launch_arguments,
    main_executable: draft.main_executable,
    working_directory: draft.working_directory,
    launch_type: draft.launch_type,
    external_player: draft.external_player ?? null,
    mtool_target_exe: draft.mtool_target_exe,
    mtool_loader: draft.mtool_loader,
  } satisfies LaunchConfiguration;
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
    if (analysis.review_launch && recommendation) {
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
  const launchChanged = (Object.keys(configuration) as (keyof typeof configuration)[]).some(
    (key) => JSON.stringify(configuration[key] ?? null) !== JSON.stringify(game[key] ?? null),
  );
  // A check of the saved launch file must not block a newly selected file.
  // The backend validates the current paths again before executing anything.
  const launchCheck =
    !launchChanged || pathCheck?.state === 'missing_directory' ? pathCheck : undefined;
  const dirty =
    (
      [
        'canonical_title',
        'display_title',
        'current_version',
        'engine',
        'main_executable',
        'working_directory',
        'launch_arguments',
        'launch_type',
        'mtool_target_exe',
        'mtool_loader',
        'mtool_strategy',
      ] as const
    ).some((key) => draft[key] !== game[key]) ||
    JSON.stringify(draft.external_player ?? null) !==
      JSON.stringify(game.external_player ?? null) ||
    !!tagInput.trim() ||
    JSON.stringify(draft.tags ?? []) !== JSON.stringify(game.tags) ||
    aliases !== game.aliases.join('\n') ||
    saves !== game.save_paths.join('\n');
  const copiedPath = '游戏目录路径已复制。';
  const detailStatus = detailNotice?.message || analysisNotice;
  const close = () => {
    if (busy || pendingStatus.current) return;
    if (dirty) setConfirmClose(true);
    else onClose();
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
      const saved = await api.saveGame({ ...edit, ...(status ? { play_status: status } : {}) });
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
      const saved = await write;
      setDraft((current) => ({ ...current, play_status: saved }));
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
  function useQsp() {
    setDraft((current) => ({
      ...current,
      engine: 'QSP',
      launch_type: 'EXTERNAL_PLAYER',
      main_executable:
        (current.launch_type === 'EXTERNAL_PLAYER' ? current.main_executable : null) ||
        analysis?.qsp?.recommended_player ||
        (launchFileKind(current.main_executable) === 'exe' ? current.main_executable : null),
      external_player:
        current.external_player ??
        (isQspFile(current.main_executable) ? localQsp(current.main_executable) : null) ??
        (analysis ? qspConfig(analysis) : null) ??
        localQsp(),
      working_directory: '.',
      mtool_target_exe: null,
      mtool_loader: null,
    }));
    setDebugText('');
  }
  return (
    <Modal
      title={game.display_title}
      onClose={close}
      variant="detail"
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
                  disabled={busy || confirmClose}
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
            <div className="detail-tabs" role="tablist" aria-label="游戏详情分类">
              {detailTabs.map(([key, label, icon], index) => (
                <button
                  type="button"
                  key={key}
                  id={`${formId}-${key}-tab`}
                  role="tab"
                  aria-selected={detailTab === key}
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
              <CardTitle icon="info">基础信息</CardTitle>
              <div className="form-grid detail-basic-fields">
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
                <p className="muted full detail-name-help">
                  标准名称用于游戏识别与关联。目录名请在「记录与管理 → 重命名目录」修改。
                </p>
                <label>
                  游戏引擎
                  <EngineSelect
                    value={draft.engine}
                    onChange={(engine) => {
                      if (engine === 'QSP') useQsp();
                      else field('engine', engine);
                    }}
                  />
                  <span className="muted">手动修改后会保留；也可选择自定义引擎。</span>
                </label>
                <fieldset className="detail-play-status-field">
                  <legend>游玩状态</legend>
                  <PlayStatusControl
                    value={draft.play_status ?? 'UNPLAYED'}
                    disabled={statusLocked}
                    saving={!!pendingStatus.current}
                    onChange={(status) => void saveStatus(status)}
                  />
                  <span className="muted">更改后自动保存；成功启动标记为正在玩，已通关保留。</span>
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
              <CardTitle icon="play">启动配置</CardTitle>
              {!!analysis?.qsp?.game_files.length && draft.launch_type !== 'EXTERNAL_PLAYER' && (
                <div className="qsp-detection-hint">
                  <span className="muted">目录中发现 .qsp 文件，可选择 QSP 启动。</span>
                  <button type="button" onClick={useQsp}>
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
                      const mode = event.target.value as GameEdit['launch_type'];
                      if (mode === 'EXTERNAL_PLAYER') {
                        useQsp();
                        return;
                      }
                      setDraft((current) => ({
                        ...current,
                        launch_type: mode,
                        mtool_target_exe: mode === 'MTOOL' ? current.main_executable : null,
                        working_directory:
                          mode === 'MTOOL' ? '.' : launchFileParent(current.main_executable),
                        external_player: null,
                      }));
                      setDebugText('');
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
                    <div className="path-input">
                      <input
                        onBlur={(event) => {
                          const file = optional(event.target.value);
                          if (isQspFile(file))
                            setDraft((current) => ({
                              ...current,
                              engine: 'QSP',
                              launch_type: 'EXTERNAL_PLAYER',
                              main_executable: null,
                              external_player: localQsp(file),
                              working_directory: '.',
                            }));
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
                      />
                      <BrowseButton
                        type="button"
                        onClick={() =>
                          void run(async () => {
                            const exe = await api.chooseLaunchFile(game.install_path);
                            if (exe) {
                              if (isQspFile(exe)) {
                                setDraft((current) => ({
                                  ...current,
                                  engine: 'QSP',
                                  launch_type: 'EXTERNAL_PLAYER',
                                  main_executable: analysis?.qsp?.recommended_player || null,
                                  external_player: localQsp(exe),
                                  working_directory: '.',
                                }));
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
                      >
                        浏览启动文件…
                      </BrowseButton>
                    </div>
                    <span className="muted">
                      EXE 直接运行，BAT 请手动选择可信脚本。其他文档用 Windows 默认应用打开，QSP
                      使用本地播放器。
                    </span>
                  </label>
                )}
                {draft.launch_type === 'DIRECT' &&
                  launchFileKind(draft.main_executable) === 'exe' && (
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
                    onStrategy={(strategy) =>
                      setDraft((current) => ({
                        ...current,
                        mtool_strategy: strategy,
                        ...(strategy === 'BAKIN' ? { working_directory: '.' } : {}),
                      }))
                    }
                    loader={draft.mtool_loader}
                    workingDirectory={draft.working_directory}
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
                      value={
                        draft.launch_type === 'MTOOL' && draft.mtool_strategy === 'BAKIN'
                          ? '.'
                          : draft.working_directory
                      }
                      disabled={draft.launch_type === 'MTOOL' && draft.mtool_strategy === 'BAKIN'}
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
              <CardTitle icon="tag">别名管理</CardTitle>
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
              <CardTitle icon="save">存档位置</CardTitle>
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
                  <button type="button" className="save-editor-entry" onClick={openSaveEditor}>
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
      {saveEditorOpen && (
        <SaveEditor
          game={game}
          onClose={() => setSaveEditorOpen(false)}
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
function Warnings({ warnings }: { warnings: string[] }) {
  return warnings.length ? (
    <ul className="warnings">
      {warnings.map((warning, index) => (
        <li key={index}>{warning}</li>
      ))}
    </ul>
  ) : null;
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
