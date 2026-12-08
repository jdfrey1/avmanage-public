import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { FileText, Pencil, Trash2, Upload } from 'lucide-react'
import { api } from '@/lib/api'
import { useUrlState } from '@/lib/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

// Ledger → Fuel: what fuel actually costs, built up from receipts forwarded to the shared email (or
// attached on a flight) and costs typed in on flights. Burn per hour comes from the Garmin data
// logs. Fuel receipts are information only; they never post to the ledger.

interface Summary {
  priced_flights: number; priced_gallons: number; priced_cost: number; avg_price: number | null
  gallons_added: number; hours: number; flights: number
  burn_gph: number | null; burn_logs: number; est_cost_per_hour: number | null
  by_airport: { airport: string; vendor: string | null; fills: number; gallons: number; avg_price: number | null; last_date: string | null }[]
  needs_attention: number
  fills: { id: string; flight_date: string; route: string | null; gallons: number | null; cost: number | null; price: number | null; receipt_id: string | null }[]
}
interface Receipt {
  id: string; flight_id: string | null; source: 'email' | 'upload'; filename: string | null; receipt_date: string | null
  airport: string | null; vendor: string | null; gallons: number | null; price_per_gal: number | null; total: number | null
  status: 'matched' | 'unmatched' | 'error'; detail: string | null; has_file: boolean; flight_date: string | null; route: string | null
}

type Range = 'all' | 'ytd' | '12mo'
const RANGES: readonly Range[] = ['all', 'ytd', '12mo']
const RANGE_LABELS: Record<Range, string> = { all: 'All time', ytd: 'Year to date', '12mo': 'Last 12 months' }
const iso = (d: Date) => d.toLocaleDateString('en-CA')
function rangeQuery(r: Range) {
  const now = new Date()
  if (r === 'ytd') return `?start=${now.getFullYear()}-01-01&end=${iso(now)}`
  if (r === '12mo') { const s = new Date(now); s.setFullYear(now.getFullYear() - 1); return `?start=${iso(s)}&end=${iso(now)}` }
  return ''
}
const money = (n: number) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const fmtDay = (d: string) => new Date(d + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

function Stat({ value, label, sub }: { value: string; label: string; sub?: string }) {
  return (
    <div className="min-w-0 rounded-lg border bg-card px-2.5 py-3">
      <p className="truncate text-lg font-bold tabular-nums">{value}</p>
      <p className="text-xs text-muted-foreground">{label}</p>
      {sub && <p className="text-[11px] text-muted-foreground">{sub}</p>}
    </div>
  )
}

function ReceiptEditor({ r, fills, onDone }: { r: Receipt; fills: Summary['fills']; onDone: () => void }) {
  const [f, setF] = useState({
    receipt_date: r.receipt_date ?? '', airport: r.airport ?? '', vendor: r.vendor ?? '',
    gallons: r.gallons?.toString() ?? '', price_per_gal: r.price_per_gal?.toString() ?? '', total: r.total?.toString() ?? '',
    flight_id: r.flight_id ?? '',
  })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF(p => ({ ...p, [k]: e.target.value }))
  async function save() {
    setSaving(true); setError('')
    try { await api.patch(`/fuel/receipts/${r.id}`, { ...f, flight_id: f.flight_id || null }); onDone() }
    catch (err) { setError(err instanceof Error ? err.message : 'Failed to save') }
    finally { setSaving(false) }
  }
  return (
    <div className="space-y-2 rounded-md border bg-background p-2.5 text-xs">
      <div className="grid grid-cols-3 gap-2">
        <label className="space-y-0.5">Date<Input type="date" value={f.receipt_date} onChange={set('receipt_date')} className="h-7 text-xs" /></label>
        <label className="space-y-0.5">Airport<Input value={f.airport} onChange={set('airport')} className="h-7 text-xs" /></label>
        <label className="space-y-0.5">FBO<Input value={f.vendor} onChange={set('vendor')} className="h-7 text-xs" /></label>
        <label className="space-y-0.5">Gallons<Input type="number" step="0.01" value={f.gallons} onChange={set('gallons')} className="h-7 text-xs" /></label>
        <label className="col-span-2 space-y-0.5">Total $ (incl. taxes & fees)<Input type="number" step="0.01" value={f.total} onChange={set('total')} className="h-7 text-xs" /></label>
      </div>
      <label className="block space-y-0.5">Flight
        <select value={f.flight_id} onChange={set('flight_id')} className="h-7 w-full rounded-md border border-input bg-background px-1.5 text-xs">
          <option value="">Not attached to a flight</option>
          {fills.map(x => <option key={x.id} value={x.id}>{fmtDay(x.flight_date)} · {x.route ?? '—'}{x.gallons != null ? ` · ${x.gallons} gal` : ''}</option>)}
        </select>
      </label>
      {error && <p className="text-destructive">{error}</p>}
      <div className="flex gap-2">
        <Button size="sm" className="h-7 flex-1 text-xs" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</Button>
        <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onDone}>Cancel</Button>
      </div>
    </div>
  )
}

export function FuelView() {
  const [range, setRange] = useUrlState<Range>('frange', 'all', RANGES)
  const [summary, setSummary] = useState<Summary | null>(null)
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [editId, setEditId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  async function load() {
    const [s, r] = await Promise.all([api.get<Summary>(`/fuel/summary${rangeQuery(range)}`), api.get<Receipt[]>('/fuel/receipts')])
    setSummary(s); setReceipts(r)
  }
  useEffect(() => { load().catch(() => setMsg('Failed to load')) }, [range])

  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setBusy(true); setMsg('')
    try {
      const fd = new FormData(); fd.append('file', file)
      const r = await api.upload<Receipt>('/fuel/receipts', fd)
      setMsg(r.status === 'matched' ? 'Read and matched to a flight' : r.status === 'error' ? `Couldn’t read it: ${r.detail}` : 'Read — not matched to a flight yet; pick one below')
      await load()
    } catch (err) { setMsg(err instanceof Error ? err.message : 'Upload failed') }
    finally { setBusy(false) }
  }

  async function remove(r: Receipt) {
    if (!confirm('Delete this receipt? The flight’s fuel cost from it is cleared too.')) return
    await api.delete(`/fuel/receipts/${r.id}`); await load()
  }

  if (!summary) return <p className="p-4 text-sm text-muted-foreground">{msg || 'Loading…'}</p>
  const s = summary

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {RANGES.map(r => (
            <button key={r} type="button" onClick={() => setRange(r)}
              className={cn('rounded-full border px-3 py-1 text-xs transition-colors',
                range === r ? 'border-primary bg-primary/10 font-medium text-primary' : 'border-border text-muted-foreground hover:text-foreground')}>
              {RANGE_LABELS[r]}
            </button>
          ))}
        </div>
        <Button size="sm" variant="outline" className="h-7 gap-1 text-xs" disabled={busy} onClick={() => fileRef.current?.click()}>
          <Upload className="h-3.5 w-3.5" /> {busy ? 'Reading…' : 'Add receipt'}
        </Button>
        <input ref={fileRef} type="file" accept="application/pdf,image/*" className="hidden" onChange={upload} />
      </div>
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}

      <div className="grid grid-cols-3 gap-2">
        <Stat value={s.avg_price != null ? money(s.avg_price) : '—'} label="Avg $/gal"
          sub={s.avg_price != null ? 'incl. taxes & fees' : 'No prices yet'} />
        <Stat value={s.burn_gph != null ? s.burn_gph.toFixed(1) : '—'} label="Gal / engine hr"
          sub={s.burn_logs ? `${s.burn_logs} Garmin logs` : undefined} />
        <Stat value={s.est_cost_per_hour != null ? money(s.est_cost_per_hour) : '—'} label="Fuel $ / hr" sub="burn × avg $/gal" />
      </div>
      <p className="text-xs text-muted-foreground">
        {s.gallons_added.toFixed(1)} gal added over {s.hours.toFixed(1)} flight hrs
        {s.priced_cost > 0 && <> · {money(s.priced_cost)} spent on {s.priced_gallons.toFixed(1)} priced gal</>}.
        Forward fuel receipts to the shared email, or attach one on a flight; costs can also be typed in on the flight.
      </p>

      {s.by_airport.length > 0 && (
        <div className="space-y-1.5">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">By airport</h2>
          <table className="w-full text-xs tabular-nums">
            <thead><tr className="text-muted-foreground"><th className="text-left font-normal">Airport</th><th className="text-right font-normal">Fills</th><th className="text-right font-normal">Gal</th><th className="text-right font-normal">Avg $/gal</th><th className="text-right font-normal">Last</th></tr></thead>
            <tbody>{s.by_airport.map(a => (
              <tr key={a.airport} className="border-t">
                <td className="py-1">{a.airport}{a.vendor && <span className="text-muted-foreground"> · {a.vendor}</span>}</td>
                <td className="text-right">{a.fills}</td>
                <td className="text-right">{a.gallons?.toFixed(1) ?? '—'}</td>
                <td className="text-right">{a.avg_price != null ? money(a.avg_price) : '—'}</td>
                <td className="text-right">{a.last_date ? fmtDay(a.last_date) : '—'}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}

      <div className="space-y-1.5">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Fuel stops</h2>
        {s.fills.length === 0 ? <p className="text-xs text-muted-foreground">No fuel added on flights in this period.</p> : (
          <ul className="space-y-1">{s.fills.map(x => (
            <li key={x.id} className="flex items-center gap-2 rounded-md border bg-card px-2.5 py-1.5 text-xs">
              <Link to={`/flights/${x.id}/edit`} className="min-w-0 flex-1 truncate hover:underline">
                {fmtDay(x.flight_date)} · {x.route ?? '—'}
              </Link>
              <span className="tabular-nums text-muted-foreground">{x.gallons != null ? `${x.gallons} gal` : ''}</span>
              <span className={cn('w-24 text-right tabular-nums', x.cost == null && 'text-muted-foreground')}>
                {x.cost != null ? <>{money(x.cost)}{x.price != null && <span className="block text-[10px] text-muted-foreground">{money(x.price)}/gal</span>}</> : 'no cost'}
              </span>
              {x.receipt_id && (
                <a href={`/api/fuel/receipts/${x.receipt_id}/file`} target="_blank" rel="noreferrer" title="Receipt" className="text-muted-foreground hover:text-foreground">
                  <FileText className="h-3.5 w-3.5" />
                </a>
              )}
            </li>
          ))}</ul>
        )}
      </div>

      {receipts.length > 0 && (
        <div className="space-y-1.5">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Receipts{s.needs_attention > 0 && <span className="ml-1 normal-case text-amber-600 dark:text-amber-400">· {s.needs_attention} not matched</span>}
          </h2>
          <ul className="space-y-1">{receipts.map(r => editId === r.id ? (
            <li key={r.id}><ReceiptEditor r={r} fills={s.fills} onDone={() => { setEditId(null); load() }} /></li>
          ) : (
            <li key={r.id} className={cn('flex items-center gap-2 rounded-md border bg-card px-2.5 py-1.5 text-xs', r.status !== 'matched' && 'border-amber-400/60')}>
              <span className="min-w-0 flex-1">
                <span className="block truncate">
                  {r.receipt_date ? fmtDay(r.receipt_date) : 'No date'} · {r.airport ?? '?'}{r.vendor && ` · ${r.vendor}`}
                </span>
                <span className="block truncate text-muted-foreground">
                  {r.status === 'matched' ? `Flight ${r.flight_date ? fmtDay(r.flight_date) : ''} · ${r.route ?? ''}`
                    : r.status === 'error' ? `Couldn’t read: ${r.detail ?? ''}` : 'Not matched to a flight'}
                  {r.source === 'email' && ' · emailed'}
                </span>
              </span>
              <span className="text-right tabular-nums">
                {r.total != null ? money(r.total) : '—'}
                {r.gallons != null && <span className="block text-[10px] text-muted-foreground">{r.gallons} gal</span>}
              </span>
              {r.has_file && (
                <a href={`/api/fuel/receipts/${r.id}/file`} target="_blank" rel="noreferrer" title="View receipt" className="text-muted-foreground hover:text-foreground">
                  <FileText className="h-3.5 w-3.5" />
                </a>
              )}
              <button type="button" title="Edit" className="text-muted-foreground hover:text-foreground" onClick={() => setEditId(r.id)}><Pencil className="h-3.5 w-3.5" /></button>
              <button type="button" title="Delete" className="text-muted-foreground hover:text-destructive" onClick={() => remove(r)}><Trash2 className="h-3.5 w-3.5" /></button>
            </li>
          ))}</ul>
        </div>
      )}
    </div>
  )
}
