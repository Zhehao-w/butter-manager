import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { version as appVersion } from '../package.json';
import { api } from './api';
import { DiscardConfirmation } from './DiscardConfirmation';
import { KeywordSettings, mergeKeywords } from './KeywordSettings';
import { LibraryRelocation } from './LibraryRelocation';
import type { Settings, ToolCheck, LibraryRelocationReport } from './types';
import { PathInput, BrowseButton, CardTitle, CodeBlock, Icon, Modal, PageHeader } from './ui';
import { useWindowCloseGuard } from './windowClose';

declare const __BUILD_COMMIT__: string;
export type SettingsSection = 'library' | 'mtool';

function LicenseText({ icons }: { icons: boolean }) {
  const [credits, setCredits] = useState<typeof import('./iconCredits') | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void import('./iconCredits').then(setCredits, () => setFailed(true));
  }, []);
  if (failed) return <p role="alert">许可说明加载失败，请关闭后重试。</p>;
  if (!credits) return <p role="status">正在加载许可说明…</p>;
  return <CodeBlock>{icons ? credits.iconLicense : credits.virtualLicense}</CodeBlock>;
}

export function SettingsPage({
  settings,
  initialSection,
  scrollPositions,
  navigationGuard,
  locked,
  onSave,
  onReset,
  onMigrated,
}: {
  settings: Settings;
  initialSection: SettingsSection;
  scrollPositions: RefObject<Record<SettingsSection, number>>;
  navigationGuard: RefObject<((go: () => void) => void) | null>;
  locked: boolean;
  onSave: (settings: Settings) => Promise<void>;
  onReset: (confirmation: string) => Promise<void>;
  onMigrated: (report: LibraryRelocationReport) => void;
}) {
  const [draft, setDraft] = useState(settings);
  const [keywordInput, setKeywordInput] = useState('');
  const pending = mergeKeywords(draft.custom_tag_keywords, keywordInput);
  const formId = useId();
  const section = initialSection;
  const sectionScroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (sectionScroll.current) sectionScroll.current.scrollTop = scrollPositions.current[section];
  }, [section, scrollPositions]);
  const pendingNavigation = useRef<(() => void) | null>(null);
  useEffect(() => {
    setDraft(settings);
    setKeywordInput('');
  }, [settings]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmClose, setConfirmClose] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [licenseOpen, setLicenseOpen] = useState<'icons' | 'virtual' | null>(null);
  const [confirmation, setConfirmation] = useState('');
  const dirty =
    !!pending.error ||
    pending.words.length !== draft.custom_tag_keywords.length ||
    JSON.stringify(settings) !== JSON.stringify(draft);
  const [toolChecks, setToolChecks] = useState<ToolCheck[]>([]);
  const [toolMessage, setToolMessage] = useState('');
  useEffect(() => {
    setToolChecks([]);
    setToolMessage('');
  }, [settings]);
  async function toolAction(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setToolMessage('');
    try {
      await action();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  function requestNavigation(go: () => void) {
    if (busy) return;
    if (dirty) {
      pendingNavigation.current = go;
      setConfirmClose(true);
    } else go();
  }
  async function saveSettings() {
    if (busy || locked || pending.error) return false;
    const form = document.getElementById(formId) as HTMLFormElement | null;
    if (form && !form.reportValidity()) return false;
    setBusy(true);
    setError('');
    try {
      await onSave({ ...draft, custom_tag_keywords: pending.words });
      setKeywordInput('');
      return true;
    } catch (reason) {
      setError(String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }
  useWindowCloseGuard({ dirty, busy, save: saveSettings });
  useEffect(() => {
    navigationGuard.current = requestNavigation;
    return () => {
      navigationGuard.current = null;
    };
  });
  function field(key: keyof Settings, value: string) {
    setDraft((current) => ({ ...current, [key]: value }));
  }
  async function browse(key: 'game_root' | 'mtool_root') {
    setBusy(true);
    setError('');
    try {
      const path = await api.chooseDirectory();
      if (path) field(key, path);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className={`settings-page${section === 'library' ? ' settings-page-library' : ''}`}
      aria-label={section === 'mtool' ? 'MTool页面' : '设置页面'}
    >
      <PageHeader
        icon={section === 'mtool' ? 'tool' : 'settings'}
        title={section === 'mtool' ? 'MTool' : '设置'}
        description={
          section === 'mtool'
            ? '配置共享 MTool 的目录与启动程序，配置仅保存在本机。'
            : '管理游戏库目录、扫描选项与自动标签。'
        }
      >
        {section === 'library' && (
          <button
            type="submit"
            form={formId}
            className="primary settings-save"
            disabled={!dirty || !!pending.error || busy || locked || confirmClose || resetOpen}
          >
            <Icon name="save" size={16} />
            保存设置
          </button>
        )}
      </PageHeader>
      {confirmClose && (
        <DiscardConfirmation
          actionLabel="放弃并切换"
          onDiscard={() => {
            setConfirmClose(false);
            setDraft(settings);
            setKeywordInput('');
            pendingNavigation.current?.();
            pendingNavigation.current = null;
          }}
          onKeep={() => {
            setConfirmClose(false);
            pendingNavigation.current = null;
          }}
        />
      )}
      <div
        className="settings-scroll"
        ref={sectionScroll}
        onScroll={(event) => {
          scrollPositions.current[section] = event.currentTarget.scrollTop;
        }}
      >
        <form
          id={formId}
          onSubmit={(event) => {
            event.preventDefault();
            if (!dirty || busy || locked || confirmClose || resetOpen) return;
            void saveSettings();
          }}
        >
          {(error || locked) && (
            <div className={error ? 'error' : 'notice'} role={error ? 'alert' : 'status'}>
              {error || '当前任务或启动请求结束后可修改设置或清空库。'}
            </div>
          )}
          <fieldset disabled={busy || locked || confirmClose || resetOpen}>
            <section className="settings-card panel" hidden={section !== 'library'}>
              <CardTitle
                icon="folder"
                iconSize={22}
                description="扫描根目录中的游戏，游戏文件保留原位。"
              >
                游戏库与扫描
              </CardTitle>
              <div className="form-grid settings-library-fields">
                <label>
                  游戏库根目录（Game Root）
                  <PathInput
                    value={draft.game_root}
                    onChange={(event) => field('game_root', event.target.value)}
                    browseLabel="浏览目录…"
                    onBrowse={() => void browse('game_root')}
                  />
                </label>
                <label>
                  扫描线程
                  <select
                    value={draft.scan_workers}
                    onChange={(event) =>
                      setDraft((current) => ({
                        ...current,
                        scan_workers: Number(event.target.value),
                      }))
                    }
                  >
                    <option value={1}>低占用 · 1 线程</option>
                    <option value={2}>均衡 · 2 线程（默认）</option>
                    <option value={4}>性能 · 4 线程</option>
                  </select>
                  <span className="muted">保存后用于下一次扫描。</span>
                </label>
              </div>
            </section>
            <section className="settings-card panel" hidden={section !== 'mtool'}>
              <CardTitle icon="tool" iconSize={22} description="让多个游戏使用同一套 MTool。">
                共享 MTool
              </CardTitle>
              <div className="header-actions mtool-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={dirty || !settings.mtool_root}
                  onClick={() =>
                    void toolAction(async () => {
                      await api.runMtool();
                      setToolMessage('MTool 启动请求已发送。');
                    })
                  }
                >
                  <Icon name="play" />
                  运行 MTool
                </button>
                <button
                  type="button"
                  disabled={dirty || !settings.mtool_root}
                  onClick={() =>
                    void toolAction(async () => {
                      setToolChecks(await api.checkMtool());
                      setToolMessage(
                        '文件检查完成，已检查公共 MTool、注入器及 32 / 64 位 Loader。',
                      );
                    })
                  }
                >
                  验证 MTool 文件
                </button>
              </div>
              <p className="muted">
                直接打开共享目录中的 MTool.exe，工作目录使用共享目录。修改配置后请先保存。
              </p>
              {toolMessage && <p role="status">{toolMessage}</p>}
              {!!toolChecks.length && (
                <ul className="tool-checks">
                  {toolChecks.map((check) => (
                    <li key={check.label}>
                      <strong>
                        {check.label} · {check.available ? '可访问' : '需检查'}
                      </strong>
                      <span className="path">{check.path}</span>
                      <span className="muted">{check.message}</span>
                    </li>
                  ))}
                </ul>
              )}
              <div className="form-grid">
                <label className="full">
                  共享 MTool 目录（Shared MTool Root）
                  <PathInput
                    value={draft.mtool_root}
                    onChange={(event) => field('mtool_root', event.target.value)}
                    browseLabel="浏览目录…"
                    onBrowse={() => void browse('mtool_root')}
                  />
                </label>
                <label>
                  注入器路径（相对共享目录）
                  <input
                    required
                    value={draft.mtool_injector}
                    onChange={(event) => field('mtool_injector', event.target.value)}
                  />
                </label>
                <label>
                  运行程序路径（相对共享目录）
                  <input
                    required
                    value={draft.mtool_runtime}
                    onChange={(event) => field('mtool_runtime', event.target.value)}
                  />
                </label>
              </div>
            </section>
            <div className="footer-actions" hidden={section !== 'mtool'}>
              <span className="muted">配置保存在本地。</span>
              <button className="primary" disabled={!dirty}>
                保存设置
              </button>
            </div>
          </fieldset>
        </form>
        <section className="about-card panel" hidden={section !== 'library'} aria-label="关于应用">
          <div className="settings-about-heading">
            <CardTitle icon="info" iconSize={22} description="本地游戏管理与存档工具。">
              关于应用
            </CardTitle>
            <div className="settings-build-info">
              <span className="mode">v{appVersion}</span>
              <small className="muted" title="构建提交">
                构建 {typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : '未知'}
              </small>
            </div>
          </div>
          <BrowseButton disabled={busy} onClick={() => void toolAction(api.openDataDirectory)}>
            打开数据目录
          </BrowseButton>
          <div className="settings-licenses">
            <button
              type="button"
              className="settings-license-link"
              onClick={() => setLicenseOpen('icons')}
            >
              <span>开源图标：Lucide · 许可说明</span>
              <Icon name="next" size={16} />
            </button>
            <button
              type="button"
              className="settings-license-link"
              onClick={() => setLicenseOpen('virtual')}
            >
              <span>依赖组件：TanStack Virtual / 存档编解码 · 许可说明</span>
              <Icon name="next" size={16} />
            </button>
          </div>
        </section>
        {section === 'library' && (
          <KeywordSettings
            words={draft.custom_tag_keywords}
            input={keywordInput}
            pending={pending}
            onInput={setKeywordInput}
            onChange={(words) => setDraft({ ...draft, custom_tag_keywords: words })}
            disabled={busy || locked || confirmClose || resetOpen}
          />
        )}
        <details
          className="settings-maintenance panel"
          hidden={section !== 'library'}
          onToggle={(event) => {
            if (!event.currentTarget.open && !busy) {
              setResetOpen(false);
              setConfirmation('');
            }
          }}
        >
          <summary
            onClick={(event) => {
              if (busy) event.preventDefault();
            }}
          >
            <span className="section-icon">
              <Icon name="tool" size={22} />
            </span>
            <span className="maintenance-heading">
              <span className="maintenance-title">
                高级维护 <span className="maintenance-warning">谨慎操作</span>
              </span>
              <span className="muted">仅影响管理记录，游戏与存档文件保留原位。</span>
            </span>
            <span className="maintenance-chevron">
              <Icon name="next" size={18} />
            </span>
          </summary>
          <LibraryRelocation
            root={settings.game_root}
            locked={busy || locked || dirty || confirmClose}
            lockReason={
              dirty
                ? '请先保存或放弃当前设置修改，再预览路径迁移。'
                : '有任务正在执行，请等待完成后再预览迁移。'
            }
            onBusy={setBusy}
            onMigrated={onMigrated}
          />
          <section className="reset-library" aria-label="清空游戏库">
            <h3>清空游戏库</h3>
            <p>清除全部管理记录、自定义图标和设置，游戏与存档文件保持原位。</p>
            {resetOpen ? (
              <Modal
                title="清空游戏库？"
                variant="confirm"
                onClose={() => {
                  if (!busy) {
                    setResetOpen(false);
                    setConfirmation('');
                  }
                }}
              >
                <div role="alert">
                  <p>
                    删除数据库中的全部游戏、别名、存档路径记录、运行历史和设置，并清除自定义图标。游戏与存档文件保持原位。
                  </p>
                  <label>
                    输入“清空数据库”确认
                    <input
                      aria-label="清空确认"
                      value={confirmation}
                      disabled={busy}
                      onChange={(e) => setConfirmation(e.target.value)}
                    />
                  </label>
                  <div className="footer-actions">
                    <button
                      disabled={busy}
                      onClick={() => {
                        setResetOpen(false);
                        setConfirmation('');
                      }}
                    >
                      取消清空
                    </button>
                    <button
                      className="danger"
                      disabled={busy || locked || confirmation !== '清空数据库'}
                      onClick={() => {
                        setBusy(true);
                        setError('');
                        void onReset(confirmation)
                          .catch((reason) => setError(String(reason)))
                          .finally(() => setBusy(false));
                      }}
                    >
                      {busy ? '正在清空…' : '确认清空数据库'}
                    </button>
                  </div>
                </div>
              </Modal>
            ) : (
              <button
                className="danger"
                disabled={busy || locked || confirmClose}
                onClick={() => setResetOpen(true)}
              >
                清空库…
              </button>
            )}
          </section>
        </details>
      </div>
      {licenseOpen && (
        <Modal
          title={licenseOpen === 'icons' ? 'Lucide · 许可说明' : '依赖组件 · 许可说明'}
          className="settings-license-modal"
          onClose={() => setLicenseOpen(null)}
        >
          <LicenseText icons={licenseOpen === 'icons'} />
        </Modal>
      )}
    </section>
  );
}
