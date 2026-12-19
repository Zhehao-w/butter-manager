import { useLayoutEffect, useRef } from 'react';

export const motionEnabled = () =>
  window.matchMedia?.('(prefers-reduced-motion: no-preference)').matches === true;

// Measure the two live buttons so resizing never invalidates a saved coordinate.
export function useSelectionMotion(selection: string, vertical = false) {
  const group = useRef<HTMLDivElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const from = previous.current;
    const to =
      group.current?.querySelector<HTMLElement>('[aria-current="page"], [aria-selected="true"]') ??
      null;
    previous.current = to;
    if (!from || !to || from === to || !motionEnabled() || !to.animate) return;
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    const dx = a.left - b.left;
    const dy = a.top - b.top + (vertical ? (a.height - b.height) / 2 : 0);
    const animation = to.animate([{ translate: `${dx}px ${dy}px` }, { translate: '0 0' }], {
      pseudoElement: '::before',
      duration: vertical ? 180 : 160,
      easing: 'cubic-bezier(.2,.8,.2,1)',
    });
    return () => animation.cancel();
  }, [selection, vertical]);
  return group;
}

// Only start after the caller's dirty/busy checks. Never run a stale close after unmount.
export function useExitMotion<T extends HTMLElement>(close: () => void) {
  const ref = useRef<T>(null);
  const pending = useRef<Animation | null>(null);
  useLayoutEffect(
    () => () => {
      pending.current?.cancel();
      pending.current = null;
    },
    [],
  );
  function dismiss() {
    if (pending.current) return;
    const node = ref.current;
    if (!node?.animate || !motionEnabled()) return close();
    const dialog = node.tagName === 'DIALOG';
    const animation = node.animate(
      [
        { opacity: 1, translate: '0 0' },
        { opacity: 0, translate: dialog ? '0 4px' : '0 8px' },
      ],
      { duration: dialog ? 120 : 160, easing: 'ease-in', fill: 'forwards' },
    );
    pending.current = animation;
    node.inert = true;
    const finish = () => {
      if (pending.current !== animation) return;
      pending.current = null;
      node.inert = false;
      close();
    };
    void animation.finished.then(finish, finish);
  }
  return { ref, dismiss };
}
