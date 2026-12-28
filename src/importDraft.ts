import { suggestedMtoolStrategy, type VersionLookup } from './scan';
import { qspConfig, qspLaunch, suggestedPlayer } from './qsp';
import { launchArgumentsError, supportsLaunchArguments } from './launchArguments';
import { appendTag, tagKey } from './tags';
import type { Game, LibraryTag, ImportMatch, ImportSelection, ScanCandidate } from './types';

export type ImportDraft = ImportSelection &
  VersionLookup & {
    tagInput?: string;
    beforeQsp?: Pick<ImportSelection, 'executable' | 'mtool'>;
  };
export const versionFile = (choice: ImportSelection) =>
  choice.external_player ? choice.external_player.game_file : choice.executable || null;

export const leaf = (path: string) =>
  path.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) || '';
export function initialSelection(c: ScanCandidate): ImportSelection {
  return {
    source: c.install_path,
    title: c.folder_tags?.title ?? c.suggested_title,
    target_name: leaf(c.install_path),
    version: c.suggested_version,
    engine: c.engine,
    mtool_strategy: suggestedMtoolStrategy(c),
    executable: suggestedPlayer(c) || '',
    external_player: qspConfig(c),
    mtool:
      !c.qsp && (!!c.bundled_mtool?.length || !!c.mtool_detected || !!c.external_mtool_translation),
    ...(c.bundled_mtool?.length ? { cleanup_mtool: true } : {}),
    existing_id: null,
    new_override: false,
    preserve_saves: true,
    saves_confirmed: false,
  };
}

export function mergeCandidate(candidate: ScanCandidate, draft?: ImportDraft): ImportDraft {
  if (!draft) return initialSelection(candidate);
  if (
    draft.engine_override ||
    draft.executable !== suggestedPlayer(candidate) ||
    draft.engine !== 'Unknown' ||
    candidate.engine === 'Unknown'
  )
    return draft;
  return {
    ...draft,
    engine: candidate.engine,
    ...(!draft.strategy_manual && candidate.engine === 'RPG Developer Bakin'
      ? { mtool_strategy: 'BAKIN' as const }
      : {}),
  };
}

export function needsAssociation(choice: ImportDraft, replaced: boolean, matches?: ImportMatch[]) {
  return !choice.existing_id && !choice.new_override && (replaced || !!matches?.length);
}

// Undefined inherits an installed value. An explicit empty string clears it.
export const inheritedLaunch = {
  mtool_strategy: undefined,
  working_directory: undefined,
  launch_arguments: undefined,
  mtool_loader: undefined,
} satisfies Partial<ImportSelection>;

export function importQsp(
  draft: ImportDraft,
  candidate?: ScanCandidate,
  file?: string,
): Partial<ImportDraft> {
  const { player, config } = qspLaunch(candidate, file, draft.executable);
  return {
    beforeQsp: { executable: draft.executable, mtool: draft.mtool },
    engine: 'QSP',
    executable: player ?? '',
    external_player: config,
    mtool: false,
  };
}

export function automaticStrategy(
  engine: string,
  linked: boolean,
  candidate: ScanCandidate | undefined,
  file: string,
) {
  if (engine === 'RPG Developer Bakin') return 'BAKIN';
  if (candidate && file !== suggestedPlayer(candidate))
    return linked && engine === 'Unknown' ? undefined : 'INJECT';
  return linked ? undefined : suggestedMtoolStrategy(candidate);
}

export function associate(
  draft: ImportDraft,
  id: string | null,
  candidate?: ScanCandidate,
): ImportDraft {
  if (draft.existing_id === id) return id ? draft : { ...draft, new_override: true };
  // Switching targets clears overrides tied to the previous installation.
  const switchingGames = !!draft.existing_id && !!id;
  const strategy_manual = !switchingGames && draft.strategy_manual;
  const engine =
    !draft.engine_override && candidate && draft.executable === suggestedPlayer(candidate)
      ? candidate.engine
      : draft.engine;
  return {
    ...draft,
    ...inheritedLaunch,
    launch_arguments: switchingGames ? undefined : draft.launch_arguments,
    tag_changes: draft.tag_changes && {
      ...draft.tag_changes,
      removed_ids: [],
      removed: draft.tag_changes.removed.filter(
        (name) =>
          !candidate || candidate.folder_tags?.tags.some((label) => tagKey(label) === tagKey(name)),
      ),
    },
    existing_id: id,
    new_override: !id,
    remember_association: !!id,
    saves_confirmed: false,
    preserve_saves: true,
    engine,
    strategy_manual,
    mtool_strategy: strategy_manual
      ? draft.mtool_strategy
      : automaticStrategy(
          draft.engine_override ? 'Unknown' : engine,
          !!id,
          candidate,
          draft.executable,
        ),
  };
}

export function importLaunch(draft: ImportSelection, installed?: Game) {
  const strategy = draft.mtool_strategy ?? installed?.mtool_strategy ?? 'INJECT';
  return {
    strategy,
    engine:
      !draft.engine_override && draft.engine === 'Unknown' && installed
        ? installed.engine
        : draft.engine,
    launchArguments: draft.launch_arguments ?? installed?.launch_arguments ?? '',
    workingDirectory:
      draft.mtool && strategy === 'BAKIN'
        ? '.'
        : (draft.working_directory ?? installed?.working_directory ?? '.'),
    loader: draft.mtool_loader ?? installed?.mtool_loader ?? '',
  };
}

export function importTags(draft: ImportDraft, candidate: ScanCandidate, installed?: Game) {
  const changes = draft.tag_changes;
  const removed = new Set(changes?.removed.map(tagKey));
  const manual =
    installed?.tags.filter(
      (tag) => !installed.auto_tag_ids?.includes(tag.id) && !changes?.removed_ids?.includes(tag.id),
    ) ?? [];
  const chosen = new Map(
    [...manual, ...(changes?.added ?? [])].map((tag) => [tagKey(tag.name), tag]),
  );

  const automatic = new Set<string>();
  for (const name of candidate.folder_tags?.tags ?? []) {
    const key = tagKey(name);
    if (chosen.has(key) || removed.has(key) || installed?.ignored_folder_tags?.includes(key))
      continue;
    automatic.add(key);
    chosen.set(key, { id: '', name });
  }
  return { tags: [...chosen.values()], automatic };
}

export function changeImportTags(
  draft: ImportDraft,
  current: LibraryTag[],
  next: LibraryTag[],
  candidate: ScanCandidate,
  installed?: Game,
) {
  const removedIds = new Set(draft.tag_changes?.removed_ids);
  const labels = new Set(candidate.folder_tags?.tags.map(tagKey));
  const changes = draft.tag_changes;
  const added = new Map(changes?.added.map((tag) => [tagKey(tag.name), tag]));
  const removed = new Map(changes?.removed.map((name) => [tagKey(name), name]));
  for (const tag of current) {
    const key = tagKey(tag.name);
    if (next.some((t) => tagKey(t.name) === key)) continue;
    added.delete(key);
    if (labels.has(key)) removed.set(key, tag.name);
    if (installed?.tags.some((t) => t.id === tag.id) && !installed.auto_tag_ids?.includes(tag.id))
      removedIds.add(tag.id);
  }
  for (const tag of next) {
    const key = tagKey(tag.name);
    if (current.some((t) => tagKey(t.name) === key)) continue;
    removed.delete(key);
    if (!removedIds.delete(tag.id)) added.set(key, tag);
  }
  return {
    removed_ids: [...removedIds],
    added: [...added.values()],
    removed: [...removed.values()],
  };
}

export function prepareSelection(
  draft: ImportDraft,
  installed: Game | undefined,
  candidate: ScanCandidate,
  libraryTags: LibraryTag[],
) {
  const { versionRequest, versionError: _error, beforeQsp: _qsp, tagInput, ...selection } = draft;
  const { tags } = importTags(draft, candidate, installed);
  const next = tagInput?.trim() ? appendTag(tags, tagInput, libraryTags) : tags;
  if (next.some((tag) => Array.from(tag.name).length > 40))
    return { selection, issue: '每个标签最多 40 个字符。' };
  if (next.length > 32)
    return { selection, issue: '每个游戏最多关联 32 个标签，请移除多余的标签。' };
  if (next !== tags)
    selection.tag_changes = changeImportTags(draft, tags, next, candidate, installed);
  const launch = importLaunch(draft, installed);
  selection.engine = launch.engine;
  const error = launchArgumentsError(launch.launchArguments);
  const direct = supportsLaunchArguments(draft);
  if (!direct && error) delete selection.launch_arguments;
  return { selection, issue: versionRequest ? '正在识别启动文件版本…' : direct ? error : '' };
}
