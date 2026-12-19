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
  return mergeUnedited(draft, before, incoming);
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
    tags: current.tags,
    play_status: current.play_status,
  };
}
