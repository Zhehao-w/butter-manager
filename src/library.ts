import type { Game } from './types';

// All library views receive the same immutable array until a record changes.
const gameIndexes = new WeakMap<readonly Game[], ReadonlyMap<string, Game>>();
export function indexGames(games: readonly Game[]): ReadonlyMap<string, Game> {
  let index = gameIndexes.get(games);
  if (!index) {
    index = new Map(games.map((game) => [game.id, game]));
    gameIndexes.set(games, index);
  }
  return index;
}

export const foldCase = (text: string) => text.toLocaleLowerCase();
export const normalizeSearch = (text: string) => foldCase(text.normalize('NFKC'));

export function gameSearchFields(game: Game) {
  return [game.display_title, game.canonical_title, game.install_path, ...game.aliases];
}

export const bytesText = (bytes: number) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(2)} GB`
    : bytes >= 1024 ** 2
      ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
      : bytes >= 1024
        ? `${(bytes / 1024).toFixed(1)} KB`
        : `${bytes} B`;
export const librarySortOptions = [
  ['name-asc', '游戏名 · 正序', '名称正序'],
  ['name-desc', '游戏名 · 倒序', '名称倒序'],
  ['added-desc', '入库时间 · 最新', '最新入库'],
  ['added-asc', '入库时间 · 最早', '最早入库'],
  ['played-desc', '运行时间 · 最近', '最近运行'],
  ['played-asc', '运行时间 · 最早', '最早运行'],
] as const;
export type LibrarySort = (typeof librarySortOptions)[number][0];
export const librarySorts = librarySortOptions.map(([sort]) => sort);

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const compareNames = (a: Game, b: Game) =>
  collator.compare(a.display_title, b.display_title) || a.id.localeCompare(b.id);
function compareGames(sort: LibrarySort) {
  const direction = sort.endsWith('desc') ? -1 : 1;
  const byName = sort.startsWith('name');
  const field = sort.startsWith('added') ? 'created_at' : 'last_launched_at';
  return (a: Game, b: Game) => {
    if (byName) return direction * compareNames(a, b);
    const left = a[field],
      right = b[field];
    if (!left || !right) return left ? -1 : right ? 1 : compareNames(a, b);
    return direction * left.localeCompare(right) || compareNames(a, b);
  };
}

export function sortGames(games: Game[], sort: LibrarySort, playingOrder?: LibrarySort): Game[] {
  const compare = compareGames(sort);
  if (!playingOrder) return [...games].sort(compare);
  const comparePlaying = playingOrder === sort ? compare : compareGames(playingOrder);
  return [...games].sort((a, b) => {
    const aPlaying = a.play_status === 'PLAYING';
    const bPlaying = b.play_status === 'PLAYING';
    if (aPlaying !== bPlaying) return aPlaying ? -1 : 1;
    return (aPlaying ? comparePlaying : compare)(a, b);
  });
}
export function formatTime(value: string | null | undefined): string {
  if (!value) return '尚未运行';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

export function versionInput(value: string): string {
  return !value.trim() || value.trim().toLowerCase() === 'unknown' ? '' : value;
}
export function displayVersion(value: string): string {
  return versionInput(value) || '-';
}
export function launchFileKind(value: string | null) {
  if (!value) return null;
  if (/\.exe$/i.test(value)) return 'exe';
  if (/\.bat$/i.test(value)) return 'bat';
  return 'document';
}

export const launchFileParent = (file: string | null) =>
  file?.replaceAll('\\', '/').split('/').slice(0, -1).join('/') || '.';

const versionKey = (value: string) =>
  value
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/^(?:version|ver|v)[. _-]*(?=\d)/, '');
const unknownVersion = (key: string) => ['', '-', 'unknown', '未知', '未识别'].includes(key);

// Do not infer an ordering for chapters, dates with suffixes or edition labels.
export function updateHint(incoming: string, installed: string) {
  const next = versionKey(incoming),
    old = versionKey(installed);
  if (unknownVersion(next) || unknownVersion(old)) return '版本未知';
  if (next === old) return '同版本';
  if (![next, old].every((key) => /^\d+(?:\.\d+)*$/.test(key))) return '';
  const a = next.split('.').map(Number),
    b = old.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff < 0 ? '版本降低' : '';
  }
  return '';
}

export const optional = (value: string) => value.trim() || null;
