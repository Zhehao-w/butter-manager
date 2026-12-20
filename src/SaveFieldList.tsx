import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

const rowHeight = 56;

export function SaveFieldList<T>({
  fields,
  label,
  getKey,
  row,
  resetKey,
  children,
}: {
  fields: T[];
  label: string;
  getKey: (item: T) => string;
  row: (item: T) => ReactNode;
  resetKey: string;
  children: ReactNode;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: fields.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => rowHeight,
    overscan: 8,
    enabled: fields.length > 80,
    getItemKey: (index) => getKey(fields[index]),
  });
  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
    virtual.measure();
  }, [resetKey, virtual]);
  return (
    <div
      className="save-editor-fields"
      ref={viewport}
      role="region"
      aria-label={label}
      style={{ '--save-editor-row-height': `${rowHeight}px` } as CSSProperties}
    >
      {fields.length > 80 ? (
        <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>
          {virtual.getVirtualItems().map((item) => (
            <div
              key={item.key}
              style={{
                position: 'absolute',
                width: '100%',
                top: 0,
                transform: `translateY(${item.start}px)`,
                height: item.size,
              }}
            >
              {row(fields[item.index])}
            </div>
          ))}
        </div>
      ) : (
        fields.map(row)
      )}
      {children}
    </div>
  );
}
