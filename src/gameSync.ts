import { tagKey } from './tags';
import type { Game, GameEdit, LaunchConfiguration } from './types';

export function launchConfiguration(game: GameEdit) {
  return {
    mtool_strategy: game.mtool_strategy ?? 'INJECT',
    launch_arguments: game.launch_arguments ?? '',
    main_executable: game.main_executable,
    working_directory: game.working_directory,
    launch_type: game.launch_type,
    external_player: game.external_player ?? null,
    mtool_target_exe: game.mtool_target_exe,
    mtool_loader: game.mtool_loader,
  } satisfies LaunchConfiguration;
}
export function sameLaunch(left: GameEdit, right: GameEdit) {
  return same(launchConfiguration(left), launchConfiguration(right));
}
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

// Launch settings form one unit: never mix a manual target with a stale detected mode.
function mergeUnedited<T extends GameEdit>(current: T, before: Game, incoming: Game): T {
  const next = { ...current };
  const launch = launchConfiguration(current);
  const launchUnchanged = same(launch, launchConfiguration(before));
  for (const key of Object.keys(incoming) as (keyof Game)[]) {
    if (Object.hasOwn(launch, key) && !launchUnchanged) continue;
    if (same(current[key as keyof T], before[key])) {
      Object.assign(next, { [key]: incoming[key] });
    }
  }
  return next;
}

export function mergeDetailDraft(draft: GameEdit, before: Game, incoming: Game): GameEdit {
  const next = mergeUnedited(draft, before, incoming);
  if (!draft.tags || same(draft.tags, before.tags) || same(before.tags, incoming.tags)) return next;
  const original = new Set(before.tags.map((t) => t.id));
  const selected = new Set(draft.tags.map((t) => t.id));
  const tags = incoming.tags.filter((t) => !original.has(t.id) || selected.has(t.id));
  for (const tag of draft.tags) {
    if (!original.has(tag.id) && !tags.some((t) => tagKey(t.name) === tagKey(tag.name)))
      tags.push(tag);
  }
  return { ...next, tags };
}

export function mergeScanGame(current: Game, before: Game | undefined, incoming: Game): Game {
  if (
    !before ||
    current.install_path !== before.install_path ||
    incoming.install_path !== before.install_path
  )
    return current;
  return {
    ...mergeUnedited(current, before, incoming),
    favorite: current.favorite,
    // Scans can add tags, but never remove existing ones or undo a later manual edit.
    tags:
      same(current.tags, before.tags) &&
      before.tags.every((tag) => incoming.tags.some((next) => next.id === tag.id))
        ? incoming.tags
        : current.tags,
    play_status: current.play_status,
  };
}

// A full refresh can finish after a local save. Preserve later edits and avoid
// resurrecting records removed while the request was in flight.
export function mergeLibrary(current: Game[], before: ReadonlyMap<string, Game>, incoming: Game[]) {
  const live = new Map(current.map((game) => [game.id, game]));
  const result: Game[] = [];
  for (const game of incoming) {
    const old = before.get(game.id);
    const now = live.get(game.id);
    live.delete(game.id);
    if (!old) result.push(now ?? game);
    else if (now)
      result.push(
        now === old
          ? game
          : now.install_path !== old.install_path
            ? now
            : mergeUnedited(now, old, game),
      );
  }
  for (const game of live.values()) if (!before.has(game.id)) result.push(game);
  return result;
}
