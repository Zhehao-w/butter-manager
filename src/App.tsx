import { engineLabel } from './engines';
import { GameDetail } from './GameDetail';
import { LaunchButton, launchBlockReason } from './LaunchButton';
import { DiscardConfirmation } from './DiscardConfirmation';
import { useSelectionMotion } from './motion';
import { createElement, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { useVirtualizer } from '@tanstack/react-virtual';
import { version as appVersion } from '../package.json';
import { useStableVirtualizer } from './useStableVirtualizer';
import { api } from './api';
import { mergeScanGame, mergeLibrary, sameLaunch } from './gameSync';
import { useLibraryReorder } from './useLibraryReorder';
import { useNotifications, NotificationToast } from './notifications';
import { appIcon, sidebarCharacter } from './appearance';
import {
  Warnings,
  Icon,
  Modal,
  GameMark,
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
  optional,
  displayVersion,
  formatTime,
  gameSearchFields,
  indexGames,
  launchFileKind,
  librarySortOptions,
  librarySorts,
  normalizeSearch,
  sortGames,
  versionInput,
} from './library';
import type { LibrarySort } from './library';
import { activeJob, useJob } from './useJob';
import { TaskBanner, TaskProgress } from './TaskBanner';
import { scanResults, directoryTime, canSelectScanCandidate } from './scan';
import type { ScanSort, ScanChoice } from './scan';
import type {
  Game,
  LibraryTag,
  PlayStatus,
  LaunchConfiguration,
  JobPage,
  ScanCandidate,
  Settings,
  LibraryPathCheck,
  ToolCheck,
  ImportRecoveryIssue,
} from './types';
import { PathBadge, RelocationEditor } from './maintenance';
import { ImportPage } from './ImportPage';
import { LibraryDuplicates } from './LibraryDuplicates';
import { QspConfiguration } from './QspConfiguration';
import { WindowTitleBar } from './WindowTitleBar';
import { LibraryRelocation } from './LibraryRelocation';
import {
  FavoriteButton,
  GameTags,
  LibraryBatchActions,
  LibrarySelectAll,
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
  engineQuickGroups,
  emptyFilters,
  matchesFilters,
} from './gameStatus';
import { isQspFile, localQsp, qspConfig, suggestedPlayer } from './qsp';

declare const __BUILD_COMMIT__: string;

const statusText: Record<string, string> = {
  pending: '待分析',
  ready: '待确认',
  skipped: '已跳过',
  incomplete: '扫描未完整完成',
  error: '需检查目录',
};
type SettingsSection = 'library' | 'mtool';
type Choice = ScanChoice;
const LIBRARY_CARD_HEIGHT = 288;
const PLAYING_SORTS = ['follow', ...librarySorts] as const;

export default function App() {
  const [compactTools, setCompactTools] = useState(
    () => window.matchMedia?.('(max-width: 1150px)').matches ?? false,
  );
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 1150px)');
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
    const [, tags] = await Promise.all([refreshLibrary(), api.libraryTags()]);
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
  const page = settingsOpen
    ? settingsSection
    : previewOpen
      ? 'scan'
      : importOpen
        ? 'import'
        : 'games';
  const sidebar = useSelectionMotion(page, true);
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
  async function startLibraryCheck(quiet = false, ids?: string[]) {
    checkQuiet.current = quiet;
    setShowCheckBanner(!quiet);
    setStarting(true);
    await action(async () => {
      const id = await api.startLibraryCheck(ids);
      if (id) setTaskId(id);
    });
    setStarting(false);
  }
  function acceptRelocated(saved: Game) {
    const old = gamesById.get(saved.id);
    if (old) autoSelected.current.add(old.install_path);
    refreshLibraryAfterMaintenance();
    setGames((current) => current.map((game) => (game.id === saved.id ? saved : game)));
    invalidateGames([saved.id]);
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
    void startLibraryCheck(true, [saved.id]);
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
    invalidateGames([id]);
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
  function invalidateGames(ids: string[]) {
    function withoutIds<T>(current: Record<string, T>) {
      const next = { ...current };
      for (const id of ids) delete next[id];
      return next;
    }
    setPathChecks(withoutIds);
    setAnalyses(withoutIds);
    setAnalysisNotices(withoutIds);
  }
  async function refreshLibrary(imported?: string[]) {
    const epoch = ++libraryEpoch.current;
    const library = await api.games();
    if (epoch !== libraryEpoch.current) return;
    setGames((current) => mergeLibrary(current, gamesById, library));
    if (imported) {
      const affected = new Set(imported);
      for (const game of library) {
        const before = gamesById.get(game.id);
        if (
          !before ||
          before.updated_at !== game.updated_at ||
          before.install_path !== game.install_path ||
          before.current_version !== game.current_version ||
          !sameLaunch(before, game)
        )
          affected.add(game.id);
      }
      if (affected.size) {
        const ids = [...affected];
        invalidateGames(ids);
        await startLibraryCheck(true, ids);
      }
    }
  }
  function refreshLibraryAfterMaintenance(imported?: string[]) {
    return refreshLibrary(imported).catch((reason) =>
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
  const rowHeight = compactTools ? 66 : 72;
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
    estimateSize: () => (layout === 'list' ? rowHeight : LIBRARY_CARD_HEIGHT),
    gap: layout === 'list' ? 3 : 16,
    paddingStart: 3,
    paddingEnd: 3,
    overscan: 6,
    initialOffset: () => viewScroll.current.library,
    enabled: virtualized && !previewOpen && !importOpen && !settingsOpen,
  });
  useLayoutEffect(() => {
    virtualizer.measure();
  }, [rowHeight, layout, virtualizer]);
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
      <aside className="sidebar" ref={sidebar}>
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
                    '--library-row-height': `${rowHeight}px`,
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
                          <td title={g.engine === 'Unknown' ? '引擎未识别' : g.engine}>
                            {g.engine === 'Unknown' ? '-' : engineLabel(g.engine)}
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
                                <span>
                                  {g.engine === 'Unknown' ? '引擎未识别' : engineLabel(g.engine)}
                                </span>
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
              onUpdated={refreshLibraryAfterMaintenance}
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
              invalidateGames([saved.id]);
              void startLibraryCheck(true, [saved.id]);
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
