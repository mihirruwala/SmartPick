import { useState } from 'react';
import { api, errorMessage } from '../api';
import type { Parcel } from '../types';
import { ConfirmDialog } from './ConfirmDialog';

export type HandoverParcel = Parcel & { payment_type?: string; payment_status?: string };

/**
 * Operator hand-over: a decoded barcode is not proof of identity, so the operator confirms they
 * checked the card (and collected COD cash). The server re-checks state, ownership and payment.
 */
export function HandoverDialog({ parcel, registrationNo, onDone, onCancel }: { parcel: HandoverParcel; registrationNo: string; onDone: (message: string) => void; onCancel: () => void }) {
  const [idChecked, setIdChecked] = useState(false);
  const [paymentReceived, setPaymentReceived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const codDue = parcel.payment_type === 'COD' && parcel.payment_status !== 'PAID';

  async function confirm() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const r = await api<{ status: string; slotNo: number; compartmentNo: number; paymentRecorded: boolean }>(`/api/parcels/${encodeURIComponent(parcel.parcel_id)}/collect`, { method: 'POST', body: JSON.stringify({ registrationNo, idChecked, ...(codDue ? { paymentReceived } : {}) }) });
      onDone(`Parcel ${parcel.tracking_id} handed over${r.paymentRecorded ? ' and COD payment recorded' : ''}. Slot ${r.slotNo}, Compartment ${r.compartmentNo} is free again.`);
    } catch (e) { setError(errorMessage(e, 'Could not record the hand-over.')); setBusy(false); }
  }

  return <ConfirmDialog eyebrow="MARK COLLECTED AT THE DESK" title="Confirm pickup" confirmLabel="Mark as collected" busyLabel="Recording…" busy={busy} canConfirm={idChecked && (!codDue || paymentReceived)} error={error} onConfirm={() => void confirm()} onCancel={onCancel}>
    <dl className="handover-summary">
      <dt>Student</dt><dd className="mono">{registrationNo}</dd>
      <dt>Tracking ID</dt><dd className="mono">{parcel.tracking_id}</dd>
      <dt>Location</dt><dd>Slot {parcel.slot_no} · Compartment {parcel.compartment_no}</dd>
      <dt>Payment</dt><dd>{parcel.payment_type === 'COD' ? (codDue ? 'Cash on delivery — not yet paid' : 'Cash on delivery — paid') : 'Prepaid'}</dd>
    </dl>
    <label className="check-row"><input type="checkbox" checked={idChecked} onChange={e => setIdChecked(e.target.checked)} /> I checked the student’s ID card and it matches {registrationNo}.</label>
    {codDue && <label className="check-row"><input type="checkbox" checked={paymentReceived} onChange={e => setPaymentReceived(e.target.checked)} /> I collected the cash-on-delivery payment.</label>}
    <p className="hint">Normally the locker sensor records the pickup when the student takes the parcel. Use this only for a parcel handed over at the desk, or when the sensor missed a pickup. It frees the compartment and can’t be undone from the desk.</p>
  </ConfirmDialog>;
}
