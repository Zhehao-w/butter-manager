import { useState } from 'react';
import { GameTags } from './LibraryOrganization';
import { api } from './api';
import { LaunchBadge } from './gameStatus';
import { displayVersion, launchFileKind, optional, versionInput } from './library';
import { isQspFile, localQsp, qspConfig, suggestedPlayer } from './qsp';
import { QspConfiguration } from './QspConfiguration';
import { canSelectScanCandidate, directoryTime, type ScanChoice as Choice } from './scan';
import type { Game, ScanCandidate } from './types';
import { BrowseButton } from './ui';

const statusText: Record<string, string> = {
  pending: '待分析',
  ready: '待确认',
  skipped: '已跳过',
  incomplete: '扫描未完整完成',
  error: '需检查目录',
};

export function CandidateRow({
  candidate,
  canLink,
  onLink,
  registeredGame,
  expanded,
  onExpanded,
  choice,
  selected,
  disabled,
  onToggle,
  onChoice,
  onDeep,
  onError,
}: {
  candidate: ScanCandidate;
  canLink: boolean;
  onLink: () => void;
  registeredGame?: Game;
  expanded: boolean;
  onExpanded: (expanded: boolean) => void;
  choice?: Choice;
  selected: boolean;
  disabled: boolean;
  onToggle: (value: boolean) => void;
  onChoice: (value: Choice) => void;
  onDeep: () => void;
  onError: (error: string) => void;
}) {
  const [choosing, setChoosing] = useState(false);
  const exe = registeredGame
    ? registeredGame.main_executable
    : choice?.exe === undefined
      ? suggestedPlayer(candidate)
      : choice.exe;
  const qsp = registeredGame
    ? (registeredGame.external_player ?? null)
    : (choice?.external_player ?? qspConfig(candidate));
  const title = candidate.folder_tags?.title ?? candidate.suggested_title;
  const canSelect = canSelectScanCandidate(candidate, choice);
  return (
    <div className="scan-item">
      <div className="candidate-heading">
        <label className="check">
          <input
            type="checkbox"
            disabled={disabled || !!candidate.registered_id || !canSelect}
            checked={selected}
            onChange={(event) => onToggle(event.target.checked)}
          />
          <strong title={candidate.suggested_title}>{title}</strong>
          {candidate.folder_tags && (
            <GameTags
              tags={registeredGame?.tags ?? candidate.folder_tags.tags}
              autoIds={registeredGame?.auto_tag_ids}
            />
          )}
        </label>
        <span className="muted">
          {candidate.registered_id ? '已入库' : statusText[candidate.status]}
        </span>
      </div>
      <div className="candidate-controls">
        {!qsp &&
          (registeredGame?.launch_type === 'MTOOL' ||
            (!candidate.registered_id &&
              candidate.mtool_detected &&
              launchFileKind(exe) === 'exe')) && <LaunchBadge label="公共 MTool" />}
        <span className="path" title={candidate.install_path}>
          {qsp
            ? `QSP 主游戏文件：${qsp.game_file || '未选择'}`
            : exe
              ? `启动文件：${exe}`
              : candidate.registered_id
                ? '启动文件未配置，请在游戏详情中设置'
                : candidate.status === 'pending'
                  ? '等待分析…'
                  : '请选择启动文件'}
        </span>
        {!candidate.registered_id && !qsp && (
          <button disabled={disabled} onClick={() => onExpanded(!expanded)}>
            更改启动文件
          </button>
        )}
        {candidate.registered_id ? (
          <span className="registered-version">
            入库版本：
            {displayVersion(registeredGame?.current_version || candidate.suggested_version)}
          </span>
        ) : (
          <label>
            版本
            <input
              aria-label={`${title}版本`}
              disabled={disabled || !!candidate.registered_id}
              placeholder="-"
              value={versionInput(choice?.version ?? candidate.suggested_version)}
              onChange={(event) =>
                onChoice({ version: event.target.value || 'Unknown', versionManual: true })
              }
            />
          </label>
        )}
      </div>
      <div className="candidate-meta">
        <span className="path" title={candidate.install_path}>
          {candidate.install_path}
        </span>
        <span>目录修改：{directoryTime(candidate.directory_modified_ms)}</span>
      </div>
      {!!candidate.save_paths?.length && (
        <p className="detected-saves">
          识别存档：{candidate.save_paths.map((path) => path.replace('<GAME>/', '')).join('、')}
        </p>
      )}
      {!candidate.registered_id && canLink && (
        <button className="link-record-button" disabled={disabled} onClick={onLink}>
          关联已有游戏…
        </button>
      )}
      {qsp && !candidate.registered_id && (
        <QspConfiguration
          root={candidate.install_path}
          player={exe}
          config={qsp}
          detection={candidate.qsp}
          disabled={disabled}
          onChange={(player, config) => onChoice({ exe: player, external_player: config })}
          onError={onError}
        />
      )}
      {expanded && !candidate.registered_id && !qsp && (
        <div className="override">
          <select
            aria-label="选择候选启动文件"
            disabled={disabled}
            value={exe || ''}
            onChange={(event) => onChoice({ exe: optional(event.target.value) })}
          >
            <option value="">留待配置</option>
            {exe && !candidate.executables.some((e) => e.relative_path === exe) && (
              <option value={exe}>{exe}</option>
            )}
            {candidate.executables.map((e) => (
              <option key={e.relative_path} value={e.relative_path}>
                {e.relative_path}
              </option>
            ))}
          </select>
          <BrowseButton
            disabled={disabled || choosing}
            onClick={() => {
              setChoosing(true);
              void api
                .chooseLaunchFile(candidate.install_path)
                .then((value) => {
                  if (value)
                    onChoice(
                      isQspFile(value)
                        ? {
                            exe: candidate.qsp?.recommended_player || null,
                            external_player: localQsp(value),
                          }
                        : { exe: value },
                    );
                })
                .catch((error) => onError(String(error)))
                .finally(() => setChoosing(false));
            }}
          >
            {choosing ? '选择中…' : '浏览启动文件…'}
          </BrowseButton>
          <button disabled={disabled} onClick={onDeep}>
            单独深度分析
          </button>
        </div>
      )}
      {candidate.status === 'error' && (
        <p className="error">目录无法完整读取，可检查路径后重试。</p>
      )}
    </div>
  );
}
