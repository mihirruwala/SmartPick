import { ReactNode, useEffect, useRef } from 'react';

/** Accessible modal for consequential actions: focus moves in, Tab is trapped, Escape cancels, focus is restored. */
export function ConfirmDialog({ title, eyebrow, children, confirmLabel, busyLabel, busy, canConfirm, error, onConfirm, onCancel }: {
  title: string; eyebrow?: string; children: ReactNode; confirmLabel: string; busyLabel: string; busy: boolean; canConfirm: boolean; error?: string; onConfirm: () => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const cancelRef = useRef(onCancel); cancelRef.current = onCancel;
  const busyRef = useRef(busy); busyRef.current = busy;

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('input, button:not([disabled])');
    first?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busyRef.current) { e.preventDefault(); cancelRef.current(); }
      if (e.key === 'Tab' && ref.current) {
        const items = [...ref.current.querySelectorAll<HTMLElement>('input:not([disabled]), button:not([disabled]), select, [href]')];
        if (!items.length) return;
        const [a, z] = [items[0], items[items.length - 1]];
        if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
        else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); previous?.focus?.(); };
  }, []);

  return <div className="scanner-backdrop" role="presentation" onMouseDown={e => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
    <section ref={ref} className="scanner-dialog confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
      <div className="section-heading"><div>{eyebrow && <span className="eyebrow">{eyebrow}</span>}<h2 id="confirm-title">{title}</h2></div></div>
      {children}
      {error && <p className="notice error" role="alert">{error}</p>}
      <div className="scanner-actions">
        <button type="button" className="btn btn-primary" disabled={!canConfirm || busy} onClick={onConfirm}>{busy ? busyLabel : confirmLabel}</button>
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </section>
  </div>;
}
