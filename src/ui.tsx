import { useState, useId, useLayoutEffect, useRef } from 'react';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react';
import type { Game } from './types';
import libraryIcon from './assets/lucide/gamepad-2.svg';
import scanIcon from './assets/lucide/folder-search.svg';
import importIcon from './assets/lucide/download.svg';
import toolIcon from './assets/lucide/wrench.svg';
import settingsIcon from './assets/lucide/settings.svg';
import infoIcon from './assets/lucide/info.svg';
import searchIcon from './assets/lucide/search.svg';
import listIcon from './assets/lucide/list.svg';
import gridIcon from './assets/lucide/layout-grid.svg';
import playIcon from './assets/lucide/play.svg';
import folderIcon from './assets/lucide/folder.svg';
import clockIcon from './assets/lucide/clock.svg';
import tagIcon from './assets/lucide/tag.svg';
import saveIcon from './assets/lucide/save.svg';
import updateIcon from './assets/lucide/refresh-cw.svg';
import arrowIcon from './assets/lucide/chevron-left.svg';
import checkIcon from './assets/lucide/check.svg';
import closeIcon from './assets/lucide/x.svg';
import nextIcon from './assets/lucide/chevron-right.svg';
import botIcon from './assets/lucide/bot.svg';
import featherIcon from './assets/lucide/feather.svg';
import flowerIcon from './assets/lucide/flower-2.svg';
import boxesIcon from './assets/lucide/boxes.svg';
import helpIcon from './assets/lucide/circle-help.svg';
import cpuIcon from './assets/lucide/cpu.svg';
import filterIcon from './assets/lucide/filter.svg';
import swordsIcon from './assets/lucide/swords.svg';
import wandIcon from './assets/lucide/wand-sparkles.svg';
import flagIcon from './assets/lucide/flag.svg';
import starIcon from './assets/lucide/star.svg';
import starSvg from './assets/lucide/star.svg?raw';

const filledStarIcon = `data:image/svg+xml,${encodeURIComponent(starSvg.replace('fill="none"', 'fill="currentColor"'))}`;

// Unmodified Lucide 0.468.0 assets; see assets/lucide/README.md for upstream and licenses.
const iconAssets = {
  library: libraryIcon,
  scan: scanIcon,
  import: importIcon,
  tool: toolIcon,
  settings: settingsIcon,
  info: infoIcon,
  search: searchIcon,
  list: listIcon,
  grid: gridIcon,
  play: playIcon,
  folder: folderIcon,
  clock: clockIcon,
  tag: tagIcon,
  save: saveIcon,
  update: updateIcon,
  arrow: arrowIcon,
  check: checkIcon,
  close: closeIcon,
  next: nextIcon,
  bot: botIcon,
  feather: featherIcon,
  flower: flowerIcon,
  boxes: boxesIcon,
  help: helpIcon,
  cpu: cpuIcon,
  filter: filterIcon,
  swords: swordsIcon,
  wand: wandIcon,
  flag: flagIcon,
  star: starIcon,
};
export type IconName = keyof typeof iconAssets;
// Use the WebView top layer so virtual rows and scroll containers cannot clip the menu.
export function QuickMenu({
  label,
  trigger,
  children,
  className,
  disabled,
}: {
  label: string;
  trigger: ReactNode;
  children: ReactNode | (() => ReactNode);
  className: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const menu = panel.current!;
    const button = anchor.current!;
    if (typeof menu.showPopover === 'function') {
      menu.popover = 'auto';
      menu.showPopover();
    }
    const box = button.getBoundingClientRect();
    menu.style.left =
      Math.max(8, Math.min(box.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
    const below = window.innerHeight - box.bottom - 13;
    const above = box.top - 13;
    const down = menu.offsetHeight <= below || below >= above;
    menu.style.maxHeight = Math.max(0, down ? below : above) + 'px';
    menu.style.top = Math.max(8, down ? box.bottom + 5 : box.top - menu.offsetHeight - 5) + 'px';
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const close = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      setOpen(false);
    };
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [open]);
  return (
    <>
      <button
        type="button"
        ref={anchor}
        className={className}
        aria-label={label}
        title={label}
        disabled={disabled}
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setOpen(!open);
        }}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={panel}
          role="group"
          aria-label={label}
          className="quick-menu"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              if ((e.target as Element).closest('select,input')) return;
              const items = Array.from(
                e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
              );
              if (!items.length) return;
              e.preventDefault();
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              items[
                (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
              ].focus();
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              anchor.current?.focus({ preventScroll: true });
              setOpen(false);
            }
          }}
          onToggle={(e) => {
            if (e.newState === 'closed') setOpen(false);
          }}
          onBlur={(e) => {
            if (e.relatedTarget !== anchor.current && !e.currentTarget.contains(e.relatedTarget))
              setOpen(false);
          }}
          onClick={(e) => {
            e.stopPropagation();
            if ((e.target as Element).closest('button')) {
              anchor.current?.focus({ preventScroll: true });
              setOpen(false);
            }
          }}
        >
          {typeof children === 'function' ? children() : children}
        </div>
      )}
    </>
  );
}

export function SearchField({
  label,
  placeholder,
  value,
  onChange,
}: {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="search">
      <Icon name="search" />
      <label className="sr-only" htmlFor={inputId}>
        {label}
      </label>
      <input
        id={inputId}
        ref={input}
        placeholder={placeholder}
        autoComplete="off"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value.length > 0 && (
        <button
          type="button"
          className="search-clear"
          aria-label={`清空${label}`}
          title="清空搜索"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onChange('');
            input.current?.focus();
          }}
        >
          <Icon name="close" size={16} />
        </button>
      )}
    </div>
  );
}
export function SortField({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <label className="sort-control">
      排序
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
        {children}
      </select>
    </label>
  );
}
export function BrowseButton({
  children,
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" {...props} className={`browse-button ${className}`}>
      <Icon name="folder" size={16} />
      {children}
    </button>
  );
}
export function PathInput({
  browseLabel,
  onBrowse,
  ...input
}: InputHTMLAttributes<HTMLInputElement> & {
  browseLabel: string;
  onBrowse: () => void;
}) {
  return (
    <div className="path-input">
      <input {...input} />
      <BrowseButton disabled={input.disabled || input.readOnly} onClick={onBrowse}>
        {browseLabel}
      </BrowseButton>
    </div>
  );
}

export function CodeBlock({ children }: { children: ReactNode }) {
  return (
    <div className="code-scroll-shell">
      <pre>{children}</pre>
    </div>
  );
}
export function PageHeader({
  icon,
  title,
  description,
  children,
}: {
  icon: IconName;
  title: ReactNode;
  description: string;
  children?: ReactNode;
}) {
  return (
    <header className="page-heading">
      <div className="page-heading-main">
        <span className="page-icon">
          <Icon name={icon} size={30} />
        </span>
        <div className="page-heading-text">
          <h1>{title}</h1>
          <p title={description}>{description}</p>
        </div>
      </div>
      {children}
    </header>
  );
}
export function Icon({
  name,
  size = 20,
  filled = false,
}: {
  name: IconName;
  size?: number;
  filled?: boolean;
}) {
  const mask = `url("${name === 'star' && filled ? filledStarIcon : iconAssets[name]}")`;
  return (
    <span
      className="icon"
      aria-hidden="true"
      style={{ width: size, height: size, maskImage: mask, WebkitMaskImage: mask }}
    />
  );
}
export function engineTone(engine: string) {
  const tones: Record<string, string> = {
    Unity: 'unity',
    "Ren'Py": 'renpy',
    'RPG Maker MV': 'rpg',
    'RPG Maker MZ': 'rpg',
    'RPG Maker (legacy)': 'rpg',
    Godot: 'godot',
    'RPG Developer Bakin': 'bakin',
    'NW.js': 'web',
    HTML: 'web',
    QSP: 'qsp',
  };
  return tones[engine] || 'unknown';
}
export function GameMark({ game, large = false }: { game: Game; large?: boolean }) {
  const tone = engineTone(game.engine);
  return (
    <span className={`game-mark tone-${tone}${large ? ' large' : ''}`} aria-hidden="true">
      <Icon name="library" size={large ? 50 : 23} />
    </span>
  );
}
export function CardTitle({
  icon,
  iconSize = 20,
  children,
  description,
}: {
  icon: IconName;
  iconSize?: number;
  children: ReactNode;
  description?: string;
}) {
  return (
    <div className="card-title">
      <span className="section-icon">
        <Icon name={icon} size={iconSize} />
      </span>
      <div>
        <h3>{children}</h3>
        {description && <p>{description}</p>}
      </div>
    </div>
  );
}
const openDialogs: HTMLDialogElement[] = [];

export function Modal({
  title,
  onClose,
  children,
  variant,
  dialogRef,
  showClose = true,
  closeIconOnly = false,
  footer,
  headerActions,
  hero,
  className = '',
}: {
  variant?: 'detail' | 'confirm' | 'filters' | 'record';
  dialogRef?: React.RefObject<HTMLDialogElement | null>;
  showClose?: boolean;
  closeIconOnly?: boolean;
  footer?: ReactNode;
  headerActions?: ReactNode;
  hero?: ReactNode;
  className?: string;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const localRef = useRef<HTMLDialogElement>(null);
  const ref = dialogRef ?? localRef;
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    const previous = openDialogs.at(-1);
    if (previous) previous.dataset.modalCovered = '';
    openDialogs.push(dialog);
    return () => {
      dialog.close();
      openDialogs.splice(openDialogs.indexOf(dialog), 1);
      delete dialog.dataset.modalCovered;
      const front = openDialogs.at(-1);
      if (front) delete front.dataset.modalCovered;
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal ${variant ? `modal-${variant}` : ''} ${hero ? 'modal-with-hero' : ''} ${className}`}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="modal-header">
        {!hero && <h2>{title}</h2>}
        <div className="modal-header-actions">
          {headerActions}
          {showClose && (
            <button
              type="button"
              className={closeIconOnly ? 'modal-close-icon' : undefined}
              aria-label="关闭弹窗"
              onClick={onClose}
            >
              <Icon name="close" size={16} />
              {!closeIconOnly && '关闭'}
            </button>
          )}
        </div>
      </div>
      {hero}
      <div className="modal-scroll-shell">
        <div
          className="modal-body"
          role="region"
          aria-label={
            variant === 'confirm'
              ? '确认内容'
              : variant === 'filters'
                ? '筛选内容'
                : variant === 'record'
                  ? '导入记录内容'
                  : variant === 'detail'
                    ? '游戏详情内容'
                    : title + '内容'
          }
        >
          {children}
        </div>
      </div>
      {footer && <div className="modal-footer">{footer}</div>}
    </dialog>
  );
}

export function Warnings({ warnings }: { warnings: string[] }) {
  return warnings.length ? (
    <ul className="warnings">
      {warnings.map((warning, index) => (
        <li key={index}>{warning}</li>
      ))}
    </ul>
  ) : null;
}
