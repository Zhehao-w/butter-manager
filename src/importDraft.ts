import { suggestedMtoolStrategy } from './scan';
import { qspConfig, qspLaunch, suggestedPlayer } from './qsp';
import { launchArgumentsError, supportsLaunchArguments } from './launchArguments';
import type { Game, ImportMatch, ImportSelection, ScanCandidate } from './types';

export type ImportDraft = ImportSelection & {
  versionRequest?: symbol;
  versionError?: string;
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

export function automaticStrategy(engine: string, linked: boolean, candidate?: ScanCandidate) {
  if (engine === 'RPG Developer Bakin') return 'BAKIN';
  return linked ? undefined : suggestedMtoolStrategy(candidate);
}

export function associate(
  draft: ImportDraft,
  id: string | null,
  installed: Game | undefined,
  candidate?: ScanCandidate,
): ImportDraft {
  if (id && draft.existing_id === id) return draft;
  const inheritEngine =
    !draft.engine_override &&
    (candidate
      ? candidate.engine === 'Unknown' && draft.executable === suggestedPlayer(candidate)
      : draft.engine === 'Unknown');
  // Switching targets clears overrides tied to the previous installation.
  const strategy_manual = !draft.existing_id && draft.strategy_manual;
  const detectedEngine = draft.engine_override || inheritEngine ? 'Unknown' : draft.engine;
  return {
    ...draft,
    ...inheritedLaunch,
    existing_id: id,
    new_override: !id,
    remember_association: !!id,
    saves_confirmed: false,
    preserve_saves: true,
    engine: inheritEngine ? (installed?.engine ?? 'Unknown') : draft.engine,
    strategy_manual,
    mtool_strategy: strategy_manual
      ? draft.mtool_strategy
      : automaticStrategy(detectedEngine, !!id, candidate),
  };
}

export function importLaunch(draft: ImportSelection, installed?: Game) {
  const strategy = draft.mtool_strategy ?? installed?.mtool_strategy ?? 'INJECT';
  return {
    strategy,
    launchArguments: draft.launch_arguments ?? installed?.launch_arguments ?? '',
    workingDirectory:
      draft.mtool && strategy === 'BAKIN'
        ? '.'
        : (draft.working_directory ?? installed?.working_directory ?? '.'),
    loader: draft.mtool_loader ?? installed?.mtool_loader ?? '',
  };
}

export function prepareSelection(draft: ImportDraft, installed?: Game) {
  const { versionRequest, versionError: _error, beforeQsp: _qsp, ...selection } = draft;
  const error = launchArgumentsError(importLaunch(draft, installed).launchArguments);
  const direct = supportsLaunchArguments(draft);
  if (!direct && error) delete selection.launch_arguments;
  return { selection, issue: versionRequest ? '正在识别启动文件版本…' : direct ? error : '' };
}
