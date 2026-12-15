import { useEffect, useState } from 'react';
import { api, errorMessage } from '../api';
import type { DashboardData } from '../types';

const ago = (iso: string | null, now: number) => {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`;
};

const timeFmt = (iso: string, tz: string) => {
  const d = new Date(iso);
  const sameDay = d.toLocaleDateString('en-CA', { timeZone: tz }) === new Date().toLocaleDateString('en-CA', { timeZone: tz });
  return d.toLocaleString('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit', ...(sameDay ? {} : { day: 'numeric', month: 'short' }) });
};

/** Headline numbers for the desk, computed server-side from the database (see backend/src/routes/dashboard.ts). */
export function Dashboard({ version }: { version: number }) {
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api<DashboardData>('/api/dashboard').then(d => { if (live) { setData(d); setError(''); } }).catch(e => { if (live) setError(errorMessage(e, 'Could not load today’s figures.')); });
    return () => { live = false; };
  }, [version]);

  if (error && !data) return <section className="panel dashboard" aria-label="Today at the desk"><p className="notice error" role="alert">{error}</p></section>;
  const p = data?.parcels, c = data?.compartments;
  const tiles: { label: string; value: number | undefined; note?: string; tone?: 'warn' }[] = [
    { label: 'Registered today', value: p?.registeredToday },
    { label: 'Waiting for a compartment', value: p?.awaitingStorage },
    { label: 'Awaiting pickup', value: p?.awaitingPickup },
    { label: `Uncollected > ${data?.overdueAfterDays ?? 3} days`, value: p?.overdue, tone: p && p.overdue > 0 ? 'warn' : undefined },
    { label: 'Collected today', value: p?.collectedToday },
    { label: 'Compartments free', value: c?.available, note: c ? `of ${c.total}${c.outOfService ? ` · ${c.outOfService} out of service` : ''}` : undefined },
  ];
  const lk = data?.locker;
  const now = data ? Date.parse(data.generatedAt) : 0;
  return <section className="panel dashboard" aria-labelledby="dash-title" aria-busy={!data}>
    <div className="section-heading"><div><span className="eyebrow">TODAY AT THE DESK</span><h2 id="dash-title">Overview</h2></div>{error && <span className="refresh is-stale" role="status">Couldn’t refresh — showing last figures</span>}</div>
    {lk && <p className={`locker-status ${lk.online ? 'on' : 'off'}`} data-testid="locker-status">
      <span aria-hidden="true">{lk.online ? '●' : '○'}</span>
      {!lk.configured ? <><strong>No locker configured.</strong> Add a hardware_devices row so light commands can be delivered.</>
        : lk.online ? <><strong>Locker online</strong> · last check-in {ago(lk.lastSeenAt, now)}{lk.openCommands ? ` · ${lk.openCommands} light command${lk.openCommands > 1 ? 's' : ''} in progress` : ''}</>
        : <><strong>Locker offline</strong> · last check-in {ago(lk.lastSeenAt, now)}. Light commands will wait until the ESP32 reconnects; check its power and Wi-Fi.{lk.openCommands ? ` ${lk.openCommands} waiting.` : ''}</>}
    </p>}
    <div className="stat-row">
      {tiles.map(t => <div key={t.label} className={`stat-tile ${t.tone ?? ''}`}>
        <span className="stat-label">{t.tone === 'warn' && <span aria-hidden="true">⚠ </span>}{t.label}</span>
        <strong className="stat-value">{t.value ?? <span className="stat-skeleton" aria-hidden="true" />}</strong>
        {t.note && <span className="stat-note">{t.note}</span>}
      </div>)}
    </div>
    {data && <div className="activity">
      <h3>Recent activity</h3>
      {data.recent.length === 0 ? <p className="hint">No parcel activity yet.</p> :
        <ol className="activity-list">{data.recent.map((e, i) => <li key={`${e.at}-${i}`}>
          <time dateTime={e.at}>{timeFmt(e.at, data.timezone)}</time>
          <span className={`pill ${e.kind.toLowerCase()}`}>{e.kind}</span>
          <span className="activity-text"><span className="mono">{e.trackingId}</span> · {e.registrationNo}{e.slotNo !== null ? ` · Slot ${e.slotNo}, Compartment ${e.compartmentNo}` : ''}{e.source ? ` · by ${e.source}` : ''}</span>
        </li>)}</ol>}
    </div>}
  </section>;
}
