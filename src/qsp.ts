import type { ExternalPlayer, Game, ScanCandidate } from './types';
import { launchFileKind } from './library';
export const isQspFile = (file: string | null): boolean => !!file && /\.qsp$/i.test(file);

export const localQsp = (file: string | null = null): ExternalPlayer => ({
  player_type: 'QSP',
  scope: 'GAME_LOCAL',
  game_file: file,
});
export const qspConfig = (candidate: ScanCandidate): ExternalPlayer | null =>
  candidate.qsp
    ? localQsp(
        candidate.status === 'ready' && candidate.qsp.game_files.length === 1
          ? candidate.qsp.game_files[0]
          : null,
      )
    : null;
export function qspLaunch(
  candidate?: ScanCandidate | null,
  file?: string,
  fallback?: string | null,
) {
  return {
    player:
      candidate?.qsp?.recommended_player ??
      (!file && launchFileKind(fallback ?? null) === 'exe' ? fallback : null) ??
      null,
    config: file ? localQsp(file) : (candidate && qspConfig(candidate)) || localQsp(),
  };
}
export function suggestedPlayer(candidate: ScanCandidate): string | null {
  if (candidate.qsp) return candidate.qsp.recommended_player;
  const [first, second] = candidate.executables;
  return first && first.score !== second?.score ? first.relative_path : null;
}
export const launchLabel = (game: Game): string =>
  game.launch_type === 'EXTERNAL_PLAYER'
    ? 'QSP 播放器'
    : game.launch_type === 'MTOOL'
      ? 'MTool'
      : launchFileKind(game.main_executable) === 'bat'
        ? 'BAT 启动'
        : launchFileKind(game.main_executable) === 'document'
          ? '默认应用'
          : '直接启动';
