import { useEffect, useState } from 'react'
import { Flame, Thermometer } from 'lucide-react'
import { useAuth } from '@/context/AuthContext'
import { useNavigate } from 'react-router-dom'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Modal } from '@/components/Modal'
import { LineChart, timeTicks } from '@/components/LineChart'

// Dashboard → hangar SwitcheOn box: the hangar temperature and a switch for each output (engine
// and cabin heaters). A switch request is only queued; the box picks it up at its next check-in
// (every few minutes), so a change shows as waiting until then.

export interface SwitcheOnChannel { channel: number; name: string | null; on: boolean; pending: boolean | null }
export interface SwitcheOnBox {
  id: string; location: string | null; online: boolean; temp: number | null; unit: 'F' | 'C'
  last_checkin: string | null; channels: SwitcheOnChannel[]
}
export interface SwitcheOnStatus {
  configured: boolean; email: string | null; live: string; error: string | null; boxes: SwitcheOnBox[]
}

function ago(iso: string | null) {
  if (!iso) return null
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} hr ago`
}

function Toggle({ on, waiting, disabled, onClick, label }: { on: boolean; waiting: boolean; disabled: boolean; onClick: () => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled}
      onClick={e => { e.stopPropagation(); onClick() }}
      className={cn('relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50',
        on ? 'bg-orange-500' : 'bg-muted-foreground/30', waiting && 'animate-pulse')}>
      <span className={cn('inline-block h-4 w-4 rounded-full bg-white shadow transition-transform', on ? 'translate-x-4' : 'translate-x-0.5')} />
    </button>
  )
}

interface HeatPlan { id: string; status: string; on_at: string | null; off_at: string | null; suggested_at: string; name: string; user_id: string; reservation_start: string }
interface HeatWatch { id: string; channel: number; channel_name: string | null; off_at: string; keep_on: boolean }
const fmtClock = (d: string) => new Date(d).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

export function HangarHeater() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [status, setStatus] = useState<SwitcheOnStatus | null>(null)
  const [busy, setBusy] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  const [plans, setPlans] = useState<HeatPlan[]>([])
  useEffect(() => { api.get<HeatPlan[]>('/heater/plans').then(setPlans).catch(() => {}) }, [status])
  const plan = plans.find(p => p.status === 'on') ?? plans.find(p => p.status === 'scheduled')
  const [watches, setWatches] = useState<HeatWatch[]>([])
  useEffect(() => { api.get<HeatWatch[]>('/heater/watches').then(setWatches).catch(() => {}) }, [status])
  const notSet = plans.find(p => (p.status === 'declined' || p.status === 'cancelled') && p.user_id === user?.id)  // mine, said no

  const load = () => api.get<SwitcheOnStatus>('/switcheon/status').then(setStatus).catch(() => {})
  const box = status?.boxes[0]
  const waiting = !!box?.channels.some(c => c.pending != null)
  useEffect(() => {
    load()
    const t = setInterval(load, waiting ? 15000 : 60000)
    return () => clearInterval(t)
  }, [waiting])

  if (!status?.configured || !box) return null

  async function flip(c: SwitcheOnChannel) {
    const want = !(c.pending ?? c.on)
    if (!confirm(`Turn the ${c.name ?? `output ${c.channel}`} ${want ? 'on' : 'off'}?`)) return
    setBusy(c.channel); setError('')
    try {
      const b = await api.post<SwitcheOnBox>('/switcheon/switch', { box_id: box!.id, channel: c.channel, on: want })
      setStatus(s => s && { ...s, boxes: s.boxes.map(x => x.id === b.id ? b : x) })
    } catch (err) { setError(err instanceof Error ? err.message : 'Switch failed') }
    finally { setBusy(null) }
  }

  // When each output that's on turns off by itself: a pre-flight plan (the engine heater), a
  // safety-shutoff watch, or nothing.
  const autoOff = new Map<number, { text: string; href: string | null }>()
  for (const c of box.channels) if (c.on) autoOff.set(c.channel, { text: 'no auto-off · set one', href: `start:${c.channel}` })
  for (const w of watches) autoOff.set(w.channel, { text: w.keep_on ? 'no auto-off (kept on)' : `auto-off ${fmtClock(w.off_at)}`, href: `/heater/watch/${w.id}` })
  const planOn = plans.find(p => p.status === 'on')
  const engine = box.channels.find(c => /engine/i.test(c.name || '')) ?? box.channels[0]
  if (planOn?.off_at && engine) autoOff.set(engine.channel, { text: `auto-off ${fmtClock(planOn.off_at)}`, href: `/heater/${planOn.id}` })

  // "set one": start the safety shutoff for a heater that's on without one, then show it.
  async function openAutoOff(href: string) {
    if (!href.startsWith('start:')) return navigate(href)
    setError('')
    try {
      const w = await api.post<{ id: string }>('/heater/watches', { channel: Number(href.slice(6)) })
      navigate(`/heater/watch/${w.id}`)
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not set the auto-off') }
  }

  const list = (big = false) => (
    <ChannelList channels={box.channels} busy={busy} onFlip={flip} big={big} autoOff={autoOff} onOpen={openAutoOff} />
  )

  return (
    <>
    {/* Phones: one row under the header (temperature, then the switches); wider: a panel beside it.
        Tapping anywhere but a switch opens the trend window. */}
    <div role="button" tabIndex={0} title="Show the hangar temperature trend"
      onClick={() => setOpen(true)} onKeyDown={e => { if (e.key === 'Enter') setOpen(true) }}
      className="w-full cursor-pointer rounded-lg border bg-card px-2.5 py-2 text-xs transition-colors hover:bg-muted/40 sm:w-auto sm:min-w-[9.5rem]">
      <div className="flex items-center gap-3 sm:block">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <span className="flex items-center gap-1 text-muted-foreground"><Thermometer className="h-3 w-3" /> Hangar</span>
        <span className="text-base font-bold tabular-nums leading-none">{fmtTemp(box)}</span>
      </div>
      <div className="min-w-0 flex-1 border-l pl-3 sm:mt-1.5 sm:border-l-0 sm:pl-0">{list()}</div>
      </div>
      <p className={cn('mt-1 text-[10px]', box.online ? 'text-muted-foreground' : 'text-destructive')}>
        {box.online ? `Checked in ${ago(box.last_checkin) ?? 'recently'}` : 'Box offline — changes apply when it reconnects'}
      </p>
      {!plan && notSet && (
        <button type="button" onClick={e => { e.stopPropagation(); navigate(`/heater/${notSet.id}`) }}
          className="mt-1 block text-left text-[10px] text-muted-foreground underline-offset-2 hover:underline">
          Preheat not scheduled for your {fmtClock(notSet.reservation_start)} flight
        </button>
      )}
      {plan?.status === 'scheduled' && (
        <button type="button" onClick={e => { e.stopPropagation(); navigate(`/heater/${plan.id}`) }}
          className="mt-1 block text-left text-[10px] font-medium text-orange-600 hover:underline dark:text-orange-400">
          {`Heat on ${fmtClock(plan.on_at!)} for ${plan.name.split(' ')[0]}’s flight`}
        </button>
      )}
      {error && <p className="mt-1 text-[10px] text-destructive">{error}</p>}
    </div>
    {open && (
      <Modal title="Hangar" onClose={() => setOpen(false)}
        subtitle={`${box.location ? `${box.location} · ` : ''}${box.online ? `box online, checked in ${ago(box.last_checkin) ?? 'recently'}` : 'box offline — changes apply when it reconnects'}`}>
        <HeaterDetail box={box} list={list(true)} error={error} />
      </Modal>
    )}
    </>
  )
}

const fmtTemp = (b: SwitcheOnBox) => b.temp != null ? `${Math.round(b.temp)}°${b.unit}` : '—'

function ChannelList({ channels, busy, onFlip, big, autoOff, onOpen }: {
  channels: SwitcheOnChannel[]; busy: number | null; onFlip: (c: SwitcheOnChannel) => void; big: boolean
  autoOff: Map<number, { text: string; href: string | null }>; onOpen: (href: string) => void
}) {
  return (
    <ul className={big ? 'space-y-3' : 'space-y-1'}>
      {channels.map(c => (
        <li key={c.channel} className="flex min-w-0 items-center justify-between gap-2">
          <span className={cn('min-w-0 truncate', big && 'text-sm')}>
            {c.name ?? `Output ${c.channel}`}
            {c.pending != null && (
              <span className={cn('block text-amber-600 dark:text-amber-400', big ? 'text-xs' : 'text-[10px]')}>
                turning {c.pending ? 'on' : 'off'}{big ? ' at the next check-in' : ''}…
              </span>
            )}
            {c.pending == null && autoOff.get(c.channel) && (() => {
              const a = autoOff.get(c.channel)!
              const cls = cn('block text-left', big ? 'text-xs' : 'text-[10px]',
                a.text.startsWith('auto-off') ? 'text-orange-600 dark:text-orange-400' : 'text-muted-foreground')
              // In the Hangar window, a heater with no auto-off gets a clear button to set one.
              if (big && a.href?.startsWith('start:')) return (
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  no auto-off
                  <button type="button" onClick={e => { e.stopPropagation(); onOpen(a.href!) }}
                    className="rounded-md border border-orange-500/60 px-2 py-0.5 font-medium text-orange-600 hover:bg-orange-500/10 dark:text-orange-400">
                    Set auto-off
                  </button>
                </span>
              )
              return a.href
                ? <button type="button" className={cn(cls, 'hover:underline')} onClick={e => { e.stopPropagation(); onOpen(a.href!) }}>{a.text}</button>
                : <span className={cls}>{a.text}</span>
            })()}
          </span>
          <Toggle on={c.pending ?? c.on} waiting={c.pending != null} disabled={busy != null} label={c.name ?? `Output ${c.channel}`} onClick={() => onFlip(c)} />
        </li>
      ))}
    </ul>
  )
}

// ── Trend window ─────────────────────────────────────────────────────────────────────────────
interface Reading { at: string; temp: number | null; status: number | null }
const RANGES = [{ h: 24, label: '24 hours' }, { h: 24 * 7, label: '7 days' }, { h: 24 * 30, label: '30 days' }]
const CH_COLORS = ['bg-orange-500', 'bg-rose-500', 'bg-amber-400', 'bg-violet-500']

function HeaterDetail({ box, list, error }: { box: SwitcheOnBox; list: React.ReactNode; error: string }) {
  const [hours, setHours] = useState(24)
  const [rows, setRows] = useState<Reading[] | null>(null)
  useEffect(() => {
    api.get<Reading[]>(`/switcheon/history?box_id=${encodeURIComponent(box.id)}&hours=${hours}`).then(setRows).catch(() => setRows([]))
  }, [box.id, hours, box.last_checkin])

  const now = Date.now(), from = now - hours * 3600000
  const pts = (rows ?? []).map(r => ({ t: Math.max(new Date(r.at).getTime(), from), temp: r.temp, status: r.status }))
  const t0 = pts[0]?.t ?? from
  const x = pts.map(p => (p.t - t0) / 1000)
  const temps = pts.map(p => p.temp).filter((v): v is number => v != null)
  const xLabel = (sec: number) => {
    const d = new Date(t0 + sec * 1000)
    if (hours <= 24) return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    const day = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    return hours <= 24 * 7 ? `${day} ${d.toLocaleTimeString('en-US', { hour: 'numeric' })}` : day
  }
  // Clock ticks for a day; midnight ticks for longer ranges (timeTicks stops at 6-hour steps).
  let ticks: number[] = []
  if (x.length >= 2) {
    if (hours <= 24) ticks = timeTicks(x, t0)
    else {
      const step = (hours <= 24 * 7 ? 1 : 5) * 86400000
      const d = new Date(t0); d.setHours(24, 0, 0, 0)
      for (let a = d.getTime(); a <= t0 + x[x.length - 1] * 1000; a += step) ticks.push((a - t0) / 1000)
    }
  }

  // Each output's on stretches, as % of the window, for the bars under the chart.
  const span = now - from
  const stretches = (bit: number) => pts.flatMap((p, i) => {
    if (p.status == null || !(p.status & bit)) return []
    const end = pts[i + 1]?.t ?? now
    return [{ l: ((p.t - from) / span) * 100, w: ((end - p.t) / span) * 100 }]
  })
  const onHours = (bit: number) => (stretches(bit).reduce((a, s) => a + s.w, 0) / 100) * hours
  const fmtDur = (h: number) => h < 1 ? `${Math.round(h * 60)} min` : `${h.toFixed(1)} hr`

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-[auto_1fr] sm:items-start">
        <div className="rounded-lg border px-4 py-3">
          <p className="flex items-center gap-1 text-xs text-muted-foreground"><Thermometer className="h-3.5 w-3.5" /> Hangar now</p>
          <p className="text-3xl font-bold tabular-nums">{fmtTemp(box)}</p>
          {temps.length > 0 && (
            <p className="text-xs tabular-nums text-muted-foreground">
              Low {Math.round(Math.min(...temps))}° · High {Math.round(Math.max(...temps))}° (last {RANGES.find(r => r.h === hours)?.label})
            </p>
          )}
        </div>
        <div className="rounded-lg border px-4 py-3">
          {list}
          {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex gap-1">
          {RANGES.map(r => (
            <button key={r.h} type="button" onClick={() => { setRows(null); setHours(r.h) }}
              className={cn('rounded-full border px-2.5 py-0.5 text-xs', hours === r.h ? 'border-primary bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground')}>
              {r.label}
            </button>
          ))}
        </div>
        {rows == null ? <p className="text-xs text-muted-foreground">Loading…</p>
          : temps.length < 2 ? (
            <p className="text-xs text-muted-foreground">
              Not enough readings yet. The app records each check-in from the box (about every 5½ minutes), so the trend fills in over time.
            </p>
          ) : (
            <>
              <LineChart title="Hangar temperature" unit={`°${box.unit}`} x={x} xTicks={ticks} xLabel={xLabel}
                series={[{ label: 'Temp', values: pts.map(p => p.temp), color: '#3b82f6' }]} height={220} />
              <div className="space-y-1.5 pl-10 pr-2">
                {box.channels.map((c, i) => {
                  const bit = 1 << (c.channel - 1), h = onHours(bit)
                  return (
                    <div key={c.channel}>
                      <div className="flex justify-between text-[11px] text-muted-foreground">
                        <span>{c.name ?? `Output ${c.channel}`}</span>
                        <span className="tabular-nums">{h > 0 ? `on ${fmtDur(h)}` : 'off the whole time'}</span>
                      </div>
                      <div className="relative h-2 overflow-hidden rounded bg-muted">
                        {stretches(bit).map((st, k) => (
                          <span key={k} className={cn('absolute inset-y-0', CH_COLORS[i % CH_COLORS.length])}
                            style={{ left: `${st.l}%`, width: `${Math.max(st.w, 0.4)}%` }} />
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            </>
          )}
      </div>
    </div>
  )
}

// Dashboard banner: a heater question waiting for my answer (on any device I'm signed in on).
export function HeaterQuestion() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [plans, setPlans] = useState<HeatPlan[]>([])
  useEffect(() => {
    const load = () => api.get<HeatPlan[]>('/heater/plans').then(setPlans).catch(() => {})
    load()
    const t = setInterval(load, 60000)
    const onVis = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', onVis)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis) }
  }, [])
  const q = plans.find(p => p.status === 'asked' && p.user_id === user?.id)
  // Open a waiting question straight away, once per question on this device (going back to
  // the Dashboard then leaves the banner instead of jumping again).
  useEffect(() => {
    if (!q) return
    const key = `heater-opened-${q.id}`
    try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1') } catch { return }
    navigate(`/heater/${q.id}`)
  }, [q?.id])
  if (!q) return null
  const day = new Date(q.reservation_start).toDateString() === new Date().toDateString() ? 'today' : 'tomorrow'
  return (
    <button type="button" onClick={() => navigate(`/heater/${q.id}`)}
      className="flex w-full items-center gap-3 rounded-lg border border-orange-500/50 bg-orange-500/10 px-3 py-2.5 text-left transition-colors hover:bg-orange-500/20">
      <Flame className="h-5 w-5 shrink-0 text-orange-500" />
      <span className="min-w-0 flex-1 text-sm">
        <span className="font-medium">Heat the engine for your flight {day} at {fmtClock(q.reservation_start)}?</span>
        <span className="block text-xs text-muted-foreground">Suggested: on at {fmtClock(q.suggested_at)}</span>
      </span>
      <span className="shrink-0 rounded-md bg-orange-500 px-2.5 py-1 text-xs font-medium text-white">Answer</span>
    </button>
  )
}
