import { api } from './api';
import { importQsp, inheritedLaunch, type ImportDraft, type importLaunch } from './importDraft';
import { MToolStrategyField } from './MToolStrategyField';
import { LaunchArgumentsField } from './LaunchArgumentsField';
import { supportsLaunchArguments } from './launchArguments';
import { launchFileKind } from './library';
import { QspConfiguration } from './QspConfiguration';
import { isQspFile, suggestedPlayer } from './qsp';
import type { ScanCandidate } from './types';
import { BrowseButton, PathInput } from './ui';

export function ImportLaunchFields({
  candidate,
  choice,
  launch,
  linked,
  disabled,
  update,
  action,
  onError,
}: {
  candidate: ScanCandidate;
  choice: ImportDraft;
  launch: ReturnType<typeof importLaunch>;
  linked: boolean;
  disabled: boolean;
  update: (change: Partial<ImportDraft>) => void;
  action: (fn: () => Promise<void>) => Promise<void>;
  onError: (message: string) => void;
}) {
  const source = candidate.install_path;
  const { strategy, launchArguments, workingDirectory, loader } = launch;
  const toolLaunch = choice.mtool;
  const fixedDirectory = toolLaunch && strategy === 'BAKIN';
  return (
    <>
      {choice.external_player ? (
        <QspConfiguration
          root={source}
          player={choice.executable || null}
          config={choice.external_player}
          detection={candidate.qsp}
          disabled={disabled}
          onChange={(player, config) =>
            update({
              executable: player || '',
              external_player: config,
              mtool: false,
            })
          }
          onError={onError}
        />
      ) : (
        <div className="import-launch-row">
          <div className="import-launch-file">
            <strong>启动文件</strong>
            <span className="path" title={choice.executable}>
              {choice.executable || '请手工选择'}
            </span>
          </div>
          <BrowseButton
            disabled={disabled}
            onClick={() =>
              void action(async () => {
                const file = await api.chooseLaunchFile(source);
                if (!file) return;
                if (isQspFile(file)) {
                  update(importQsp(choice, candidate, file));
                  return;
                }
                const exe = launchFileKind(file) === 'exe';
                const engine =
                  choice.engine_override || !exe
                    ? choice.engine
                    : file === suggestedPlayer(candidate)
                      ? candidate.engine
                      : await api.selectedLaunchEngine(source, file);
                update({
                  executable: file,
                  engine,
                  ...(!exe ? { mtool: false } : {}),
                  ...(!choice.strategyManual && !choice.engine_override && engine !== choice.engine
                    ? {
                        mtool_strategy: engine === 'RPG Developer Bakin' ? 'BAKIN' : 'INJECT',
                      }
                    : {}),
                });
              })
            }
          >
            更改启动文件
          </BrowseButton>
          <label>
            <input
              type="checkbox"
              checked={choice.mtool}
              disabled={disabled}
              onChange={(e) => update({ mtool: e.target.checked })}
            />
            公共 MTool
          </label>
        </div>
      )}
      {toolLaunch && !choice.external_player && (
        <div className="form-grid">
          <MToolStrategyField
            value={strategy}
            onChange={(value) =>
              update({
                mtool_strategy: value,
                strategyManual: true,
                ...(value === 'BAKIN' ? { working_directory: '.' } : {}),
              })
            }
            disabled={disabled}
          />
        </div>
      )}
      {supportsLaunchArguments(choice) && (
        <div className="form-grid">
          <LaunchArgumentsField
            value={launchArguments}
            onChange={(value) => update({ launch_arguments: value })}
            disabled={disabled}
          />
        </div>
      )}
      {linked && (
        <details className="import-launch-update">
          <summary>更新启动配置</summary>
          <p className="muted">
            {choice.engine === 'RPG Developer Bakin' && toolLaunch
              ? '优先推荐 Bakin 专用启动，其他配置默认继承旧版。'
              : '默认继承旧配置。新版目录或游戏位数改变时，可在此调整。'}
          </p>
          <div className="form-grid">
            <div className="import-working-directory">
              <label htmlFor={`import-working-directory-${encodeURIComponent(source)}`}>
                工作目录（相对新版游戏目录）
              </label>

              <PathInput
                browseLabel="浏览文件夹…"
                id={`import-working-directory-${encodeURIComponent(source)}`}
                readOnly={fixedDirectory}
                value={workingDirectory}
                disabled={disabled}
                onChange={(e) => update({ working_directory: e.target.value })}
                onBrowse={() =>
                  void action(async () => {
                    const directory = await api.chooseWorkingDirectory(source, workingDirectory);
                    if (directory !== null) update({ working_directory: directory });
                  })
                }
              />
            </div>
            {choice.mtool && strategy === 'INJECT' && (
              <label>
                MTool loader（相对公共 MTool 目录）
                <input
                  value={loader}
                  placeholder="自动识别；留空可改为自动"
                  disabled={disabled}
                  onChange={(e) => update({ mtool_loader: e.target.value })}
                />
              </label>
            )}
          </div>
          <button
            disabled={disabled}
            onClick={() => update({ ...inheritedLaunch, strategyManual: true })}
          >
            恢复继承旧配置
          </button>
        </details>
      )}
      {!!candidate.save_paths?.length && (
        <p className="detected-saves">
          识别存档：
          {candidate.save_paths.map((path) => path.replace('<GAME>/', '')).join('、')}
        </p>
      )}
    </>
  );
}
