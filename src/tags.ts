import type { Game, LibraryTag } from './types';
export const tagKey = (name: string) =>
  name.trim().normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');
export function appendTag(tags: LibraryTag[], name: string, available: LibraryTag[]) {
  const key = tagKey(name);
  if (!key || tags.some((tag) => tagKey(tag.name) === key)) return tags;
  return [
    ...tags,
    available.find((tag) => tagKey(tag.name) === key) ?? { id: '', name: name.trim() },
  ];
}
export type TagSource = { automatic?: Set<string>; autoIds?: string[] };

export function tagTone(tag: LibraryTag | string, source: TagSource) {
  const name = tagKey(typeof tag === 'string' ? tag : tag.name);
  if (typeof tag !== 'string' && !source.automatic?.has(name) && !source.autoIds?.includes(tag.id))
    return undefined;
  if (name.endsWith('补丁')) return 'patch';
  if (name === 'dlc') return 'dlc';
  if (name === '后日谈') return 'story';
  if (name.startsWith('全cg')) return 'cg';
  if (name.startsWith('全回想')) return 'replay';
  if (/中文|汉化|翻|官中/.test(name)) return 'translation';
  return 'edition';
}

export function tagStats(games: Game[]) {
  const counts = new Map<string, number>();
  const autoIds = new Set<string>();
  for (const game of games) {
    for (const tag of game.tags) counts.set(tag.id, (counts.get(tag.id) ?? 0) + 1);
    for (const id of game.auto_tag_ids ?? []) autoIds.add(id);
  }
  return { counts, autoIds };
}
