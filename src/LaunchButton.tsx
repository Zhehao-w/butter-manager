import type { ComponentPropsWithoutRef } from 'react';
import type { Game, LibraryPathCheck } from './types';
import { Icon } from './ui';

export function launchBlockReason(game: Game, check?: LibraryPathCheck): string | undefined {
  if (check && check.state !== 'available') return check.message;
  if (game.launch_type === 'DIRECT' && !game.main_executable) return '请先配置启动文件';
  if (game.launch_type === 'MTOOL' && !game.mtool_target_exe && !game.main_executable)
    return '请先配置游戏启动文件';
  if (
    game.launch_type === 'EXTERNAL_PLAYER' &&
    (!game.main_executable || !game.external_player?.game_file)
  )
    return '请先配置 QSP 播放器和游戏文件';
  return undefined;
}

export function LaunchButton({
  launching,
  showProgress,
  progressLabel = '启动中…',
  iconSize,
  disabled,
  ...props
}: Omit<ComponentPropsWithoutRef<'button'>, 'children'> & {
  launching: boolean;
  showProgress: boolean;
  progressLabel?: string;
  iconSize?: number;
}) {
  return (
    <button
      type="button"
      {...props}
      data-launch-pending={launching && !showProgress}
      aria-busy={launching}
      disabled={disabled || launching}
    >
      <Icon name="play" size={iconSize} />
      {showProgress ? progressLabel : '启动'}
    </button>
  );
}
