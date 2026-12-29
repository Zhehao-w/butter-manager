import { api } from './api';
import { displayVersion } from './library';
import { BrowseButton, Icon } from './ui';
import type { Game, ImportMatch } from './types';
import type { ImportDraft } from './importDraft';

export type AssociationActions = {
  canLink: boolean;
  canDelete: boolean;
  onAssociate: (id: string | null) => void;
  onLink: () => void;
  onDelete: () => void;
};
export function ImportAssociation({
  choice,
  existing,
  recommendations,
  sourceReplaced,
  associationIssue,
  sameVersion,
  disabled,
  update,
  action,
  canLink,
  canDelete,
  onAssociate,
  onDelete,
  onLink,
}: AssociationActions & {
  choice: ImportDraft;
  existing?: Game;
  recommendations: ImportMatch[];
  sourceReplaced: boolean;
  associationIssue: boolean;
  sameVersion: boolean;
  disabled: boolean;
  update: (change: Partial<ImportDraft>) => void;
  action: (fn: () => Promise<void>) => Promise<void>;
}) {
  const source = choice.source;
  const associations =
    existing && !recommendations.some((match) => match.id === existing.id)
      ? [
          {
            id: existing.id,
            title: existing.display_title,
            reason: '手动选择的关联游戏',
            auto_associate: false,
            remembered: false,
          },
          ...recommendations,
        ]
      : recommendations;
  return (
    <>
      {sourceReplaced && <p className="notice">来源目录已更换，请重新确认游戏关联。</p>}
      <div
        className={
          associations.length
            ? `import-match-recommendations${choice.existing_id ? ' associated' : choice.new_override ? ' overridden' : ' needs-confirmation'}`
            : undefined
        }
      >
        {!!associations.length && (
          <>
            <div className="import-match-heading">
              <Icon name={choice.existing_id ? 'check' : 'info'} size={16} />
              <strong>
                {choice.existing_id
                  ? '已关联库中游戏'
                  : choice.new_override
                    ? '已有游戏推荐 · 当前按新游戏导入'
                    : '发现可能已有的游戏，请确认关联'}
              </strong>
              {choice.existing_id && !choice.new_override && (
                <label
                  className="check import-memory-choice"
                  title="导入提交成功后保存；下次优先推荐，仍需确认。不添加名称别名。"
                >
                  <input
                    type="checkbox"
                    aria-label="记住本次关联"
                    disabled={disabled}
                    checked={!!choice.remember_association}
                    onChange={(event) =>
                      update({
                        remember_association: event.target.checked,
                      })
                    }
                  />
                  记住关联
                  <Icon name="info" size={13} />
                </label>
              )}
            </div>
            {associations.map((match) => (
              <div className="import-match-option" key={match.id}>
                <div className="import-match-game-row">
                  <button
                    aria-label={
                      (choice.existing_id === match.id ? '已关联：' : '关联：') + match.title
                    }
                    className={
                      choice.existing_id === match.id
                        ? 'import-match-selected'
                        : 'import-match-candidate'
                    }
                    disabled={disabled || choice.existing_id === match.id}
                    onClick={() => onAssociate(match.id)}
                  >
                    <span className="import-association-title" title={match.title}>
                      {choice.existing_id === match.id ? '已关联：' : '关联：'}
                      {match.title}
                    </span>
                  </button>
                  {choice.existing_id === match.id && (
                    <BrowseButton
                      disabled={disabled || !existing}
                      title={existing?.install_path}
                      onClick={() => void action(() => api.openFolder(match.id))}
                    >
                      打开关联目录
                    </BrowseButton>
                  )}
                </div>
                <div className="import-match-explanation">
                  <span className="import-match-kind">
                    {match.remembered
                      ? '关联记忆'
                      : choice.existing_id === match.id
                        ? '关联理由'
                        : match.auto_associate === false
                          ? '弱关联'
                          : '名称匹配'}
                  </span>
                  <span>{match.reason}</span>
                </div>
              </div>
            ))}
          </>
        )}
        <div className="import-association-actions">
          {(choice.existing_id || associationIssue) && (
            <button disabled={disabled} onClick={() => onAssociate(null)}>
              改为新游戏
            </button>
          )}
          <button disabled={disabled || !canLink} onClick={onLink}>
            关联已有游戏…
          </button>
          {sameVersion && (
            <button className="danger" disabled={disabled || !canDelete} onClick={onDelete}>
              删除导入副本…
            </button>
          )}
        </div>
      </div>
      {existing && (
        <section className="import-associated-saves" aria-label="关联游戏存档处理">
          <strong>存档处理</strong>
          <div className="update-save-review">
            <p>
              {displayVersion(existing.current_version)} → {displayVersion(choice.version)} ·{' '}
              {existing.install_path}
            </p>
            {existing.save_paths.length ? (
              existing.save_paths.map((path) => (
                <p className="path" key={path}>
                  {path}
                </p>
              ))
            ) : (
              <p>未配置存档位置。选择保留时会自动查找内部存档，遗漏的位置可在游戏详情中添加。</p>
            )}
            <div className="import-save-options" role="radiogroup" aria-label="存档处理">
              <label className={choice.preserve_saves !== false ? 'selected' : ''}>
                <input
                  type="radio"
                  name={`save-treatment-${source}`}
                  checked={choice.preserve_saves !== false}
                  disabled={disabled}
                  onChange={() => update({ preserve_saves: true })}
                />
                保留旧存档
                <span className="muted">推荐</span>
              </label>
              <label className={choice.preserve_saves === false ? 'selected' : ''}>
                <input
                  type="radio"
                  name={`save-treatment-${source}`}
                  checked={choice.preserve_saves === false}
                  disabled={disabled}
                  onChange={() => update({ preserve_saves: false })}
                />
                使用新包存档
              </label>
            </div>
            <p>
              {choice.preserve_saves !== false
                ? '内部旧存档覆盖到新版相同位置；外部存档不操作。'
                : '不迁移内部旧存档，使用新包存档；外部存档不操作。'}
            </p>
            <p className="muted">旧版移入回收站，清空后无法回退。</p>
          </div>
        </section>
      )}
    </>
  );
}
