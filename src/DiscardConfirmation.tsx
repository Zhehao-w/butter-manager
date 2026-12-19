import { Modal } from './ui';
import { useDelayedBusy } from './notifications';

export function DiscardConfirmation({
  onDiscard,
  onKeep,
  actionLabel = '放弃并关闭',
  onSave,
  busy = false,
  error,
}: {
  onDiscard: () => void;
  onKeep: () => void;
  actionLabel?: string;
  onSave?: () => void;
  busy?: boolean;
  error?: string;
}) {
  const showBusy = useDelayedBusy(busy);
  return (
    <Modal
      title={onSave ? '关闭前保存修改？' : '放弃未保存修改？'}
      variant="confirm"
      onClose={onKeep}
      footer={
        <div className="confirmation-actions">
          <button disabled={busy} onClick={onKeep}>
            {onSave ? '取消关闭' : '继续编辑'}
          </button>
          <button disabled={busy} className="warning" onClick={onDiscard}>
            {actionLabel}
          </button>
          {onSave && (
            <button disabled={busy} aria-busy={busy} className="primary" onClick={onSave}>
              {showBusy ? '保存中…' : '保存并关闭'}
            </button>
          )}
        </div>
      }
    >
      <p>资料尚未保存，可以继续编辑或放弃修改。</p>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
