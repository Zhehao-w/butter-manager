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
export type ScanChoice = {
  exe?: string | null;
  external_player?: ExternalPlayer | null;
  version?: string;
  versionManual?: boolean;
};
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
export function canSelectScanCandidate(candidate: ScanCandidate, choice?: ScanChoice): boolean {
  if (candidate.registered_id) return false;
  const exe = choice?.exe === undefined ? suggestedPlayer(candidate) : choice.exe;
  const qsp = choice?.external_player ?? qspConfig(candidate);
  if (!qsp && !exe && candidate.executables.length > 1) return false;
  return (
    (candidate.status === 'ready' ||
      (candidate.status === 'incomplete' && !!exe) ||
      !!choice?.exe ||
      !!qsp?.game_file) &&
    (!qsp || !!qsp.game_file)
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
        choice?.exe ?? suggestedPlayer(candidate) ?? '',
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
