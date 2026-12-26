import type { Dispatch, SetStateAction } from 'react';
import { api } from './api';
import { pathKey } from './paths';
import type { ScanCandidate, ExternalPlayer, MToolStrategy } from './types';
import { qspConfig, suggestedPlayer } from './qsp';

export type ScanSort =
  | 'unregistered-first'
  | 'registered-first'
  | 'name-asc'
  | 'name-desc'
  | 'modified-desc'
  | 'modified-asc';
export type VersionLookup = {
  versionRequest?: symbol;
  versionError?: string;
};

// Only the latest file selection may update the version. Manual input clears the request.
export function requestVersion<T extends VersionLookup>(
  candidate: ScanCandidate,
  file: string | null,
  setChoices: Dispatch<SetStateAction<Record<string, T>>>,
) {
  const path = candidate.install_path;
  const versionRequest = Symbol();
  function finish(version: string, versionError?: string) {
    setChoices((current) =>
      current[path]?.versionRequest === versionRequest
        ? {
            ...current,
            [path]: { ...current[path], version, versionRequest: undefined, versionError },
          }
        : current,
    );
  }
  void api
    .suggestVersion(candidate.suggested_title, file)
    .then(([version]) => finish(version))
    .catch((reason) => finish('Unknown', String(reason)));
  return { version: 'Unknown', versionRequest, versionError: undefined };
}

export type ScanChoice = VersionLookup & {
  exe?: string | null;
  external_player?: ExternalPlayer | null;
  version?: string;
  versionManual?: boolean;
  beforeQsp?: string | null;
};
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
export function scanLaunch(candidate: ScanCandidate, choice?: ScanChoice) {
  return {
    executable: choice?.exe === undefined ? suggestedPlayer(candidate) : choice.exe,
    external_player: choice?.external_player ?? qspConfig(candidate),
  };
}

export function canSelectScanCandidate(candidate: ScanCandidate, choice?: ScanChoice): boolean {
  if (candidate.registered_id) return false;
  const { executable, external_player } = scanLaunch(candidate, choice);
  if (external_player) return !!external_player.game_file;
  if (!executable && candidate.executables.length > 1) return false;
  return (
    candidate.status === 'ready' ||
    (candidate.status === 'incomplete' && !!executable) ||
    !!choice?.exe
  );
}
export const folderName = (path: string) =>
  path
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || path;

export function scanResults(
  candidates: ScanCandidate[],
  search: string,
  sort: ScanSort,
  choices: Record<string, ScanChoice> = {},
): ScanCandidate[] {
  const needle = search.trim().normalize('NFKC').toLocaleLowerCase();
  return candidates
    .filter((candidate) => {
      const choice = choices[candidate.install_path];
      return [
        candidate.suggested_title,
        candidate.folder_tags?.title,
        candidate.install_path,
        candidate.engine,
        scanLaunch(candidate, choice).executable ?? '',
        choice?.external_player?.game_file ?? candidate.qsp?.game_files.join('\n') ?? '',
        choice?.version ?? candidate.suggested_version,
      ]
        .join('\n')
        .normalize('NFKC')
        .toLocaleLowerCase()
        .includes(needle);
    })
    .sort((a, b) => {
      const name =
        collator.compare(folderName(a.install_path), folderName(b.install_path)) ||
        a.install_path.localeCompare(b.install_path);
      if (sort.startsWith('name')) return sort === 'name-desc' ? -name : name;
      if (sort.endsWith('first')) {
        const registered = Number(!!a.registered_id) - Number(!!b.registered_id);
        if (registered) return sort === 'unregistered-first' ? registered : -registered;
      }
      const left = a.directory_modified_ms,
        right = b.directory_modified_ms;
      if (left == null || right == null) return left != null ? -1 : right != null ? 1 : name;
      return (sort === 'modified-asc' ? left - right : right - left) || name;
    });
}

const directoryDateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hour12: false,
});
export function directoryTime(ms: number | null): string {
  return ms == null ? '-' : directoryDateFormat.format(ms);
}

// Static BAT evidence supplies strategy only for the target already chosen by analysis.
export function suggestedMtoolStrategy(
  candidate: ScanCandidate | undefined,
  executable = candidate ? suggestedPlayer(candidate) : null,
): MToolStrategy {
  if (!candidate) return 'INJECT';
  if (candidate.engine === 'RPG Developer Bakin') return 'BAKIN';

  const strategies = new Set(
    candidate.bats.flatMap(({ recipe }) =>
      recipe && executable && pathKey(recipe.target_exe) === pathKey(executable)
        ? [recipe.mtool_strategy ?? 'INJECT']
        : [],
    ),
  );
  return strategies.size === 1 ? [...strategies][0] : 'INJECT';
}
