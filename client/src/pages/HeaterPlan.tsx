import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Flame, Thermometer } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

// Opened from the night-before notification: heat the engine for this flight? Yes at the
// suggested time, another time, or no. Also shows a plan that's already set, so it can be cancelled.

interface Plan {
  id: string; status: string; title: string | null; reservation_start: string; reservation_changed: boolean
  suggested_at: string; on_at: string | null; off_at: string | null; turned_on_at: string | null; turned_off_at: string | null
  note: string | null; heater: string | null; temp: number | null; unit: string; online: boolean; shutoff_hours: number; planned_off_at: string
  mine: boolean; can_act: boolean; test: boolean; simulate: boolean
}

const fmtTime = (d: string) => new Date(d).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
const fmtDay = (d: string) => {
  const t = new Date(d), today = new Date(), tom = new Date(); tom.setDate(today.getDate() + 1)
  return t.toDateString() === today.toDateString() ? 'today' : t.toDateString() === tom.toDateString() ? 'tomorrow'
    : t.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
}
// <input type="time"> value for an instant, and back (on the reservation's day, or the day before
// if the time is later than the start, e.g. 23:30 for a 7 AM flight).
const toHHMM = (d: string) => { const t = new Date(d); return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}` }
function fromHHMM(hhmm: string, start: string) {
  const [h, m] = hhmm.split(':').map(Number)
  const t = new Date(start); t.setHours(h, m, 0, 0)
  if (t.getTime() > new Date(start).getTime()) t.setDate(t.getDate() - 1)
  return t.toISOString()
}

export function HeaterPlan() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [plan, setPlan] = useState<Plan | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [time, setTime] = useState('')

  useEffect(() => {
    api.get<Plan>(`/heater/plans/${id}`).then(p => { setPlan(p); setTime(toHHMM(p.on_at ?? p.suggested_at)) }).catch(e => setErr(e instanceof Error ? e.message : 'Not found'))
  }, [id])

  async function act(body: object) {
    setBusy(true); setErr('')
    try {
      await api.post<Plan>(`/heater/plans/${id}`, body)
      // Back to the Dashboard after any answer; its heater card shows where things stand.
      navigate('/')
    }
    catch (e) { setErr(e instanceof Error ? e.message : 'Failed') }
    finally { setBusy(false) }
  }

  if (!plan) return <div className="p-4 text-sm text-muted-foreground">{err || 'Loading…'}</div>
  const heater = plan.heater ?? 'engine heater'
  const open = ['asked', 'declined', 'cancelled'].includes(plan.status) && !plan.reservation_changed && new Date(plan.reservation_start) > new Date()

  return (
    <div className="mx-auto max-w-md space-y-4 p-4">
      <div className="pt-2">
        {plan.test && (
          <p className="mb-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            Test run{plan.simulate ? ' — the heater won’t actually be switched' : ' — the heater WILL be switched'}. The heater “turns off” 5 minutes after it comes on.
          </p>
        )}
        <p className="text-xs text-muted-foreground">Pre-flight heat</p>
        <h1 className="text-xl font-semibold">{plan.title || 'Reservation'}</h1>
        <p className="text-sm text-muted-foreground">
          {fmtDay(plan.reservation_start)} at {fmtTime(plan.reservation_start)}
          {plan.reservation_changed && <span className="text-destructive"> · this reservation has changed</span>}
        </p>
      </div>

      <Card>
        <CardContent className="flex items-center justify-between gap-3 p-4">
          <span className="flex items-center gap-1.5 text-sm text-muted-foreground"><Thermometer className="h-4 w-4" /> Hangar now</span>
          <span className="text-2xl font-bold tabular-nums">{plan.temp != null ? `${Math.round(plan.temp)}°${plan.unit}` : '—'}</span>
        </CardContent>
      </Card>

      {plan.status === 'scheduled' && plan.on_at && (
        <Card><CardContent className="space-y-3 p-4">
          <p className="flex items-center gap-2 text-sm font-medium"><Flame className="h-4 w-4 text-orange-500" />
            {heater} comes on {fmtDay(plan.on_at)} at {fmtTime(plan.on_at)}</p>
          <p className="text-xs text-muted-foreground">It turns off by itself at {fmtTime(plan.planned_off_at)}, {plan.shutoff_hours} hours after your flight time. You’ll get a notification when it comes on.</p>
          {plan.can_act && <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setPicking(true)}>Change time</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => act({ action: 'cancel' })}>Cancel heat</Button>
          </div>}
        </CardContent></Card>
      )}

      {plan.status === 'on' && (
        <Card><CardContent className="space-y-3 p-4">
          <p className="flex items-center gap-2 text-sm font-medium"><Flame className="h-4 w-4 text-orange-500" />
            {heater} is on{plan.turned_on_at ? ` since ${fmtTime(plan.turned_on_at)}` : ''}</p>
          {plan.off_at && <p className="text-xs text-muted-foreground">Turns off by itself at {fmtTime(plan.off_at)}.{!plan.online && ' The hangar box is offline right now.'}</p>}
          {plan.can_act && <Button size="sm" variant="outline" disabled={busy} onClick={() => act({ action: 'cancel' })}>Turn it off now</Button>}
        </CardContent></Card>
      )}

      {open && plan.can_act && !picking && (
        <div className="space-y-2">
          {plan.status !== 'asked' && <p className="text-xs text-muted-foreground">{plan.status === 'declined' ? 'You said no heat for this flight.' : 'Heat was cancelled for this flight.'} You can still set it:</p>}
          <Button className="h-12 w-full text-base" disabled={busy} onClick={() => act({ action: 'schedule', on_at: plan.suggested_at })}>
            {new Date(plan.suggested_at) <= new Date() ? 'Yes, turn it on now' : `Yes, turn it on at ${fmtTime(plan.suggested_at)}`}
          </Button>
          <Button className="h-11 w-full" variant="outline" disabled={busy} onClick={() => setPicking(true)}>Pick another time</Button>
          {plan.status === 'asked' && (
            <Button className="h-11 w-full" variant="ghost" disabled={busy} onClick={() => act({ action: 'decline' })}>No thanks</Button>
          )}
        </div>
      )}

      {picking && plan.can_act && (
        <Card><CardContent className="space-y-3 p-4">
          <p className="text-sm">Turn the {heater} on at:</p>
          <input type="time" value={time} onChange={e => setTime(e.target.value)} step={300}
            className="h-12 w-full rounded-md border bg-background px-3 text-lg tabular-nums" />
          <div className="flex gap-2">
            <Button className="flex-1" disabled={busy || !time} onClick={() => act({ action: 'schedule', on_at: fromHHMM(time, plan.reservation_start) })}>Set</Button>
            <Button variant="ghost" disabled={busy} onClick={() => setPicking(false)}>Back</Button>
          </div>
        </CardContent></Card>
      )}

      {plan.status === 'declined' && !open && <p className="text-sm text-muted-foreground">No heat for this flight.</p>}
      {plan.status === 'done' && <p className="text-sm text-muted-foreground">The {heater} came on{plan.turned_on_at ? ` at ${fmtTime(plan.turned_on_at)}` : ''} and turned off{plan.turned_off_at ? ` at ${fmtTime(plan.turned_off_at)}` : ''}{plan.note ? ` (${plan.note})` : ''}.</p>}
      {plan.status === 'failed' && <p className="text-sm text-destructive">The heater didn’t turn on: {plan.note}</p>}
      {plan.status === 'expired' && <p className="text-sm text-muted-foreground">This flight has started; there was no answer about heat.</p>}
      {!plan.can_act && <p className="text-xs text-muted-foreground">This is another member’s flight.</p>}
      {err && <p className="text-sm text-destructive">{err}</p>}

      <Button variant="ghost" size="sm" onClick={() => navigate('/')}>← Dashboard</Button>
    </div>
  )
}
