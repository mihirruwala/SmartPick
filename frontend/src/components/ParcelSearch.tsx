import { FormEvent, useEffect, useRef, useState } from 'react';
import { api, ApiError, errorMessage } from '../api';
import type { ParcelPage } from '../types';

const PAGE_SIZE = 10;
const dateFmt = (iso: string | null) => iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

/** Server-side search across all parcels: tracking ID, registration number, student name; status filter; pagination. */
export function ParcelSearch({ version }: { version: number }) {
  const [input, setInput] = useState('');
  const [query, setQuery] = useState({ q: '', status: '', page: 1 });
  const [data, setData] = useState<ParcelPage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    abort.current?.abort();
    const controller = new AbortController(); abort.current = controller;
    const params = new URLSearchParams({ page: String(query.page), pageSize: String(PAGE_SIZE) });
    if (query.q) params.set('q', query.q);
    if (query.status) params.set('status', query.status);
    setLoading(true);
    api<ParcelPage>(`/api/parcels?${params}`, { signal: controller.signal })
      .then(d => { setData(d); setError(''); })
      .catch(e => { if (!(e instanceof ApiError && e.kind === 'aborted')) setError(errorMessage(e, 'Could not load parcels.')); })
      .finally(() => { if (abort.current === controller) setLoading(false); });
    return () => controller.abort();
  }, [query, version]);

  function submit(e: FormEvent) { e.preventDefault(); setQuery(q => ({ ...q, q: input.trim(), page: 1 })); }
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return <section className="panel parcels" aria-labelledby="parcels-title">
    <div className="section-heading"><div><span className="eyebrow">RECORDS</span><h2 id="parcels-title">All parcels</h2></div><span className="refresh" role="status">{loading ? 'Loading…' : data ? `${data.total} found` : ''}</span></div>
    <form className="inline-form" onSubmit={submit} role="search">
      <label className="visually-hidden" htmlFor="parcel-search">Search parcels</label>
      <input id="parcel-search" value={input} onChange={e => setInput(e.target.value)} placeholder="Tracking ID, registration number or student name" maxLength={64} autoComplete="off" spellCheck={false} />
      <label className="visually-hidden" htmlFor="parcel-status">Status</label>
      <select id="parcel-status" className="select" value={query.status} onChange={e => setQuery(q => ({ ...q, status: e.target.value, page: 1 }))}>
        <option value="">All statuses</option><option value="REGISTERED">Registered</option><option value="STORED">Stored</option><option value="COLLECTED">Collected</option>
      </select>
      <button type="submit" className="btn btn-secondary">Search</button>
      {(query.q || query.status) && <button type="button" className="btn btn-ghost" onClick={() => { setInput(''); setQuery({ q: '', status: '', page: 1 }); }}>Clear</button>}
    </form>
    {error && <p className="notice error" role="alert">{error} <button type="button" className="btn btn-ghost btn-compact" onClick={() => setQuery(q => ({ ...q }))}>Retry</button></p>}
    {data && data.items.length === 0 && !error && <p className="hint">{query.q || query.status ? 'No parcels match this search.' : 'No parcels have been registered yet.'}</p>}
    {data && data.items.length > 0 && <div className="table-wrap" aria-busy={loading}>
      <table className="data-table">
        <thead><tr><th scope="col">Tracking ID</th><th scope="col">Student</th><th scope="col">Status</th><th scope="col">Location</th><th scope="col">Payment</th><th scope="col">Registered</th></tr></thead>
        <tbody>{data.items.map(p => <tr key={p.parcel_id}>
          <td className="mono" data-label="Tracking ID">{p.tracking_id}</td>
          <td data-label="Student"><span><span className="mono">{p.registration_no}</span><small>{p.student_name}</small></span></td>
          <td data-label="Status"><span><span className={`pill ${p.parcel_status.toLowerCase()}`}>{p.parcel_status}</span></span></td>
          <td data-label="Location">{p.slot_no !== null && p.parcel_status === 'STORED' ? `Slot ${p.slot_no} · C${p.compartment_no}` : '—'}</td>
          <td data-label="Payment">{p.payment_type === 'COD' ? `COD · ${p.payment_status === 'PAID' ? 'paid' : 'due'}` : 'Prepaid'}</td>
          <td data-label="Registered">{dateFmt(p.created_at)}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {data && data.total > data.pageSize && <nav className="pager" aria-label="Parcel pages">
      <button type="button" className="btn btn-ghost btn-compact" disabled={query.page <= 1 || loading} onClick={() => setQuery(q => ({ ...q, page: q.page - 1 }))}>← Previous</button>
      <span>Page {query.page} of {pages}</span>
      <button type="button" className="btn btn-ghost btn-compact" disabled={query.page >= pages || loading} onClick={() => setQuery(q => ({ ...q, page: q.page + 1 }))}>Next →</button>
    </nav>}
  </section>;
}
