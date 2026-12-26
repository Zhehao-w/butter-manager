import {
  Children,
  isValidElement,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { tagKey } from './tags';
import { GameTags, TagEditor } from './LibraryOrganization';
import { api } from './api';
import {
  importLaunch,
  importTags,
  changeImportTags,
  importQsp,
  needsAssociation,
  versionFile,
  type ImportDraft,
} from './importDraft';
import { ImportAssociation, type AssociationActions } from './ImportAssociation';
import { ImportLaunchFields } from './ImportLaunchFields';
import { supportsLaunchArguments } from './launchArguments';
import { displayVersion, formatTime, launchFileKind, updateHint } from './library';
import { EngineSelect } from './EngineSelect';
import { BrowseButton, Icon } from './ui';
import type { Game, LibraryTag, ImportMatch, ScanCandidate } from './types';

const capsuleTitle = (title: string) => {
  const characters = Array.from(title);
  return characters.length > 32 ? characters.slice(0, 32).join('') + '…' : title;
};
const importStatusLabels = {
  new: '新游戏',
  update: '更新已有游戏',
  same: '已有同版本',
  pending: '待确认关联',
};

type ImportSettingSectionProps = {
  title: string;
  attention?: boolean;
  editor?: () => ReactNode;
  children: ReactNode;
};
function ImportSettingSection({ children }: ImportSettingSectionProps) {
  return <>{children}</>;
}

function ImportCardIssues({ issues, linked }: { issues: string[]; linked: boolean }) {
  const hadIssues = useRef(false);
  if (issues.length) hadIssues.current = true;
  if (!hadIssues.current) return null;
  return (
    <div
      className="import-card-issues"
      role={issues.length ? 'alert' : 'status'}
      style={{ minHeight: Math.max(1, issues.length) * 21 }}
    >
      {issues.length ? (
        issues.map((issue) => (
          <p key={issue}>
            <Icon name="info" size={14} />
            {issue}
          </p>
        ))
      ) : (
        <p className="muted">
          <Icon name="check" size={14} />
          {linked ? '已关联所选游戏。' : '已更新当前选择。'}
        </p>
      )}
    </div>
  );
}

// Keep form controls mounted so folding a card never discards edits.
function ImportSettings({
  preview,
  attention,
  children,
}: {
  preview: ReactNode;
  attention: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(attention);
  const contentId = useId();
  useEffect(() => {
    if (attention) setOpen(true);
  }, [attention]);
  const sections = Children.toArray(children).filter(isValidElement<ImportSettingSectionProps>);
  const attentionTab = sections.find((section) => section.props.attention)?.props.title;
  const [active, setActive] = useState(attentionTab);
  const pickedTab = useRef(false);
  function selectTab(title: string) {
    pickedTab.current = true;
    setActive(title);
  }
  useEffect(() => {
    if (attentionTab && !pickedTab.current) setActive(attentionTab);
  }, [attentionTab]);

  const id = useId();
  // Highlight new issues without moving away from a tab the user selected.
  const selected = sections.some((section) => section.props.title === active)
    ? active
    : (attentionTab ?? sections[0]?.props.title);
  return (
    <div className="import-disclosure">
      {preview}
      <button
        className="import-disclosure-toggle"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="next" size={14} />
        {open ? '收起设置' : '展开设置'}
        {attention && <span className="import-attention-dot" aria-hidden="true" />}
      </button>
      <div id={contentId} hidden={!open} inert={!open} className="import-disclosure-content">
        <div className="import-settings-tabs" role="tablist" aria-label="游戏导入设置">
          {sections.map((section, index) => (
            <button
              key={section.props.title}
              id={`${id}-tab-${index}`}
              role="tab"
              aria-selected={section.props.title === selected}
              aria-controls={`${id}-panel-${index}`}
              tabIndex={section.props.title === selected ? 0 : -1}
              onClick={() => selectTab(section.props.title)}
              onKeyDown={(event) => {
                const next =
                  event.key === 'ArrowRight'
                    ? (index + 1) % sections.length
                    : event.key === 'ArrowLeft'
                      ? (index + sections.length - 1) % sections.length
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? sections.length - 1
                          : null;
                if (next == null) return;
                event.preventDefault();
                selectTab(sections[next].props.title);
                document.getElementById(`${id}-tab-${next}`)?.focus();
              }}
            >
              {section.props.title}
              {section.props.attention && (
                <span className="import-attention-dot" aria-hidden="true" />
              )}
            </button>
          ))}
        </div>
        {sections.map((section, index) => (
          <div
            key={section.props.title}
            id={`${id}-panel-${index}`}
            role="tabpanel"
            aria-labelledby={`${id}-tab-${index}`}
            hidden={section.props.title !== selected}
            className="import-settings-panel"
          >
            {section.props.children}
            {open && section.props.title === selected && section.props.editor?.()}
          </div>
        ))}
      </div>
    </div>
  );
}

export function ImportCandidateCard({
  libraryTags,
  candidate,
  choice,
  existing,
  sourceReplaced,
  recommendations = [],
  hasMtool,
  selected,
  disabled,
  onSelect,
  update,
  action,
  onError,
  ...association
}: AssociationActions & {
  libraryTags: LibraryTag[];
  candidate: ScanCandidate;
  choice: ImportDraft;
  existing?: Game;
  sourceReplaced: boolean;
  recommendations?: ImportMatch[];
  hasMtool: boolean;
  selected: boolean;
  disabled: boolean;
  onSelect: (checked: boolean) => void;
  update: (change: Partial<ImportDraft>) => void;
  action: (fn: () => Promise<void>) => Promise<void>;
  onError: (message: string) => void;
}) {
  const source = candidate.install_path;
  const { tags, automatic } = importTags(choice, candidate, existing);
  const associationIssue = needsAssociation(choice, sourceReplaced, recommendations);
  const hint = existing ? updateHint(choice.version, existing.current_version) : '';
  const sameVersion = hint === '同版本';
  const importStatus = associationIssue
    ? 'pending'
    : !choice.existing_id
      ? 'new'
      : sameVersion
        ? 'same'
        : 'update';
  const saveIssue = !!existing && !existing.save_paths.length && choice.preserve_saves !== false;
  const toolLaunch = !!choice.mtool;
  const launch = importLaunch(choice, existing);
  const { engine, strategy, launchArguments } = launch;
  const hasLaunchArguments = supportsLaunchArguments(choice) && !!launchArguments.trim();
  const invalidTarget = toolLaunch && launchFileKind(choice.executable) !== 'exe';
  const mtoolIssue = invalidTarget || (toolLaunch && !hasMtool);
  const issues = [
    ...(tags.length > 32 ? ['每个游戏最多关联 32 个标签，请移除多余的标签。'] : []),
    ...(associationIssue ? ['发现可能已有的游戏，请选择关联或明确按新游戏导入。'] : []),
    ...(saveIssue ? ['旧游戏未配置存档位置：请先在游戏详情添加位置，或选择使用新包存档。'] : []),
    ...(toolLaunch && engine === 'RPG Developer Bakin' && strategy !== 'BAKIN'
      ? ['已识别 Bakin，建议在启动配置中选择「Bakin 专用启动」。']
      : []),
    ...(toolLaunch && !hasMtool ? ['请先配置公共 MTool，或取消公共 MTool 启动。'] : []),
    ...(invalidTarget ? ['MTool 需要有效的游戏 EXE，请调整启动文件。'] : []),
    ...(choice.external_player
      ? !choice.external_player.game_file
        ? ['请选择 QSP 主游戏文件。']
        : []
      : !choice.executable
        ? ['请手工选择启动文件。']
        : []),
    ...(!choice.title.trim() ? ['游戏名称不能为空。'] : []),
    ...(!choice.target_name.trim() ? ['目标文件夹不能为空。'] : []),
  ];
  const summary = (
    <div className="import-compact-facts">
      <span>
        <span className="muted">版本</span>{' '}
        {existing && !sameVersion && displayVersion(existing.current_version) + ' → '}
        {displayVersion(choice.version)}
      </span>
      <span>
        <span className="muted">引擎</span> {engine === 'Unknown' ? '待确认' : engine}
      </span>
      <span title={choice.executable}>
        <span className="muted">{choice.external_player ? '播放器' : '启动文件'}</span>{' '}
        {choice.executable || '未配置'}
      </span>
      <span title={choice.target_name}>
        <span className="muted">目标文件夹</span> {choice.target_name}
      </span>
    </div>
  );
  return (
    <article className="panel import-item">
      <div className="candidate-heading">
        <input
          type="checkbox"
          aria-label={`选择 ${choice.title}`}
          disabled={disabled}
          checked={selected}
          onChange={(e) => onSelect(e.target.checked)}
        />
        <strong title={choice.title}>{choice.title}</strong>
        <GameTags tags={tags} automatic={automatic} />
        <span className="mode" data-import-status={importStatus}>
          {importStatusLabels[importStatus]}
        </span>
      </div>
      <div className="import-source-row">
        <p className="path import-source-path" title={source}>
          来源：{source}
        </p>
        <div className="import-folder-actions">
          <BrowseButton
            disabled={disabled}
            title={source}
            onClick={() => void action(() => api.openDirectory(source))}
          >
            打开源目录
          </BrowseButton>
        </div>
      </div>
      <div className="import-choice-summary" aria-label="当前导入配置">
        <span
          className={
            'mode' +
            (choice.existing_id ? ' import-linked-game' : '') +
            (associationIssue ? ' association-pending' : '')
          }
          title={existing?.display_title}
        >
          {choice.existing_id && <Icon name="check" size={14} />}
          <span className="import-choice-text">
            {choice.existing_id
              ? `关联已有游戏：${capsuleTitle(existing?.display_title || choice.existing_id)}`
              : associationIssue
                ? '关联待确认'
                : '按新游戏导入'}
          </span>
        </span>
        <span className="mode">
          {existing
            ? choice.preserve_saves !== false
              ? '保留旧存档'
              : '使用新包存档'
            : '使用随包存档'}
        </span>
        {hint && !sameVersion && <span className="mode association-pending">{hint}</span>}
        {choice.remember_association && choice.existing_id && (
          <span className="mode">记住关联</span>
        )}
        {!!candidate.bundled_mtool?.length && (
          <span className={'mode' + (mtoolIssue ? ' association-pending' : '')}>
            {choice.cleanup_mtool ? '随包 MTool：回收清理' : '随包 MTool：保留'}
          </span>
        )}
        {toolLaunch && (
          <span className="mode">
            {strategy === 'BAKIN' ? '公共 MTool · Bakin' : '公共 MTool 启动'}
          </span>
        )}
        {candidate.external_mtool_translation && (
          <span className="mode" title="已识别 MTool 翻译说明和配套字典，推荐使用公共 MTool。">
            外置翻译包
          </span>
        )}
        {hasLaunchArguments && (
          <span className="mode" title={`启动参数：${launchArguments}`}>
            <Icon name="play" size={12} />
            含启动参数
          </span>
        )}
      </div>
      {choice.versionError && (
        <p className="error" role="alert">
          版本识别失败，请手动填写版本。{choice.versionError}
        </p>
      )}
      <ImportCardIssues issues={issues} linked={!!choice.existing_id} />
      <ImportSettings attention={!!issues.length} preview={summary}>
        <ImportSettingSection
          title="基本信息"
          editor={() => {
            const options = [...libraryTags];
            for (const name of candidate.folder_tags?.tags ?? []) {
              if (!options.some((tag) => tagKey(tag.name) === tagKey(name)))
                options.push({ id: '', name });
            }
            return (
              <TagEditor
                tags={tags}
                available={options}
                disabled={disabled}
                automatic={automatic}
                value={choice.tagInput ?? ''}
                onInput={(tagInput) => update({ tagInput })}
                onChange={(next) =>
                  update({ tag_changes: changeImportTags(choice, tags, next, candidate, existing) })
                }
              />
            );
          }}
          attention={!choice.title.trim() || !choice.target_name.trim() || tags.length > 32}
        >
          <div className="form-grid import-edit-grid">
            <label>
              游戏名称
              <input
                value={choice.title}
                disabled={disabled}
                onChange={(e) => update({ title: e.target.value })}
              />
            </label>
            <label>
              目标文件夹
              <input
                value={choice.target_name}
                disabled={disabled}
                onChange={(e) => update({ target_name: e.target.value })}
              />
            </label>
            <label>
              版本
              <input
                value={choice.version === 'Unknown' ? '' : choice.version}
                aria-busy={!!choice.versionRequest}
                placeholder={choice.versionRequest ? '识别中…' : '-'}
                disabled={disabled}
                onChange={(e) =>
                  update({
                    version: e.target.value,
                    version_manual: true,
                  })
                }
              />
            </label>
            <label>
              引擎
              <EngineSelect
                label="引擎"
                value={engine}
                disabled={disabled}
                onChange={(engine) =>
                  update(
                    engine === 'QSP'
                      ? { ...importQsp(choice, candidate), engine_override: true }
                      : {
                          ...choice.beforeQsp,
                          beforeQsp: undefined,
                          engine,
                          engine_override: true,
                          external_player: null,
                        },
                  )
                }
              />
            </label>
          </div>
          <div className="import-row-meta">
            <span className="muted">
              修改时间：
              {formatTime(
                candidate.directory_modified_ms
                  ? new Date(candidate.directory_modified_ms).toISOString()
                  : null,
              )}
            </span>
          </div>
          {!!candidate.warnings.length && (
            <details className="analysis">
              <summary>分析说明</summary>
              {candidate.warnings.map((warning) => (
                <p key={warning}>{warning}</p>
              ))}
            </details>
          )}
        </ImportSettingSection>
        <ImportSettingSection title="启动配置" attention={mtoolIssue || !versionFile(choice)}>
          <ImportLaunchFields
            candidate={candidate}
            choice={choice}
            launch={launch}
            existing={existing}
            disabled={disabled}
            update={update}
            action={action}
            onError={onError}
          />
        </ImportSettingSection>
        <ImportSettingSection title="游戏关联" attention={associationIssue || saveIssue}>
          <ImportAssociation
            {...association}
            choice={choice}
            existing={existing}
            recommendations={recommendations}
            sourceReplaced={sourceReplaced}
            associationIssue={associationIssue}
            sameVersion={sameVersion}
            disabled={disabled}
            update={update}
            action={action}
          />
        </ImportSettingSection>
        {!!candidate.bundled_mtool?.length && (
          <ImportSettingSection title="随包 MTool">
            <div className="import-mtool-review">
              <label className="check import-mtool-choice">
                <input
                  type="checkbox"
                  checked={!!choice.cleanup_mtool}
                  disabled={disabled}
                  onChange={(event) => update({ cleanup_mtool: event.target.checked })}
                />
                <span>导入成功后清理随包 MTool</span>
              </label>
              <div className="import-mtool-details">
                {candidate.bundled_mtool.map((bundle) => (
                  <div className="import-mtool-path" key={bundle.folder}>
                    <span className="path">{bundle.folder}/</span>
                    {!!bundle.bats.length && (
                      <span className="muted">关联脚本：{bundle.bats.join('、')}</span>
                    )}
                  </div>
                ))}
                <p className="muted">回收整个一级目录（含全部文件）及关联脚本；取消勾选则保留。</p>
              </div>
            </div>
          </ImportSettingSection>
        )}
      </ImportSettings>
    </article>
  );
}
