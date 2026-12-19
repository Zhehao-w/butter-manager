import { useExitMotion } from './motion';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from './ui';

type Notice = { id: number; message: string; kind: 'info' | 'error'; saved?: boolean };

const progressDelay = 300;

export function useDelayedBusy(busy: boolean) {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!busy) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), progressDelay);
    return () => clearTimeout(timer);
  }, [busy]);
  return busy && visible;
}

export function useNotifications() {
  const [notice, setNotice] = useState<Notice | null>(null);
  const serial = useRef(0);
  const show = useCallback((message: string, kind: Notice['kind'], saved = false) => {
    if (message) setNotice({ id: ++serial.current, message, kind, saved });
    else setNotice((current) => (current?.kind === kind ? null : current));
  }, []);
  const setToast = useCallback((message: string) => show(message, 'info'), [show]);
  const setSaved = useCallback((message: string) => show(message, 'info', true), [show]);
  const setError = useCallback((message: string) => show(message, 'error'), [show]);
  const dismiss = useCallback((id: number) => {
    setNotice((current) => (current?.id === id ? null : current));
  }, []);
  return { notice, setToast, setSaved, setError, dismiss };
}

export function SaveSuccessMark({ size = 14 }: { size?: number }) {
  return (
    <span className="save-success-mark" aria-hidden="true">
      <Icon name="check" size={size} />
    </span>
  );
}
export function NotificationToast({
  notice,
  onDismiss,
}: {
  notice: Notice;
  onDismiss: (id: number) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const exit = useExitMotion<HTMLDivElement>(() => onDismiss(notice.id));
  useEffect(() => {
    if (paused) return;
    const timer = setTimeout(exit.dismiss, notice.kind === 'error' ? 6000 : 3000);
    return () => clearTimeout(timer);
  }, [notice.id, notice.kind, paused, onDismiss]);
  return (
    <div
      ref={exit.ref}
      className={`toast ${notice.kind === 'error' ? 'toast-error' : ''}`}
      role={notice.kind === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      {notice.saved ? (
        <SaveSuccessMark size={20} />
      ) : (
        <Icon name={notice.kind === 'error' ? 'info' : 'check'} />
      )}
      <span className="toast-message">{notice.message}</span>
      <button aria-label="关闭通知" onClick={exit.dismiss}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

export function useSaveFeedback(
  setMessage: (text: string) => void,
  setSaved: (text: string) => void,
) {
  const saveFeedbackTimer = useRef<number | null>(null);
  const saveFeedbackOwner = useRef(0);
  useEffect(
    () => () => {
      if (saveFeedbackTimer.current !== null) window.clearTimeout(saveFeedbackTimer.current);
      saveFeedbackTimer.current = null;
      saveFeedbackOwner.current += 1;
    },
    [],
  );
  return function beginSaveFeedback(progress: string) {
    if (saveFeedbackTimer.current !== null) window.clearTimeout(saveFeedbackTimer.current);
    const owner = ++saveFeedbackOwner.current;
    const timer = window.setTimeout(() => {
      if (owner !== saveFeedbackOwner.current) return;
      saveFeedbackTimer.current = null;
      setMessage(progress);
    }, progressDelay);
    saveFeedbackTimer.current = timer;
    return (result?: string, saved = false) => {
      if (owner !== saveFeedbackOwner.current) return;
      window.clearTimeout(timer);
      saveFeedbackTimer.current = null;
      if (result) {
        if (saved) setSaved(result);
        else setMessage(result);
      }
    };
  };
}
