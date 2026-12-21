import type { LibraryTag } from './types';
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
