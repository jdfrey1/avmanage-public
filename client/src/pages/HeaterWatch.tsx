import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { Flame } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

// Heat turned on by hand: when the safety shutoff will turn it off, and keep it on / turn it off.
interface Watch {
  id: string; channel: number; channel_name: string | null; status: string; started_at: string; off_at: string
  reason: string | null; keep_on: boolean; ended_at: string | null; note: string | null
}
const fmtTime = (d: string) => new Date(d).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

export function HeaterWatch() {
  const { id } = useParams()
  const navigate = useNavigate()
  const [w, setW] = useState<Watch | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { api.get<Watch>(`/heater/watches/${id}`).then(setW).catch(e => setErr(e instanceof Error ? e.message : 'Not found')) }, [id])

  const [picking, setPicking] = useState(false)
  const [time, setTime] = useState('')

  // The next time the clock reads hh:mm (later today, else tomorrow).
  function nextAt(hhmm: string) {
    const [h, m] = hhmm.split(':').map(Number)
    const t = new Date(); t.setHours(h, m, 0, 0)
    if (t.getTime() <= Date.now() + 60000) t.setDate(t.getDate() + 1)
    return t.toISOString()
  }

  async function act(action: string, extra: object = {}) {
    if (action === 'off' && !confirm(`Turn the ${w?.channel_name ?? 'heater'} off now?`)) return
    setBusy(true); setErr('')
    try { await api.post(`/heater/watches/${id}`, { action, ...extra }); navigate('/') }
    catch (e) { setErr(e instanceof Error ? e.message : 'Failed') }
    finally { setBusy(false) }
  }

  if (!w) return <div className="p-4 text-sm text-muted-foreground">{err || 'Loading…'}</div>
  const name = w.channel_name ?? `Output ${w.channel}`
  return (
    <div className="mx-auto max-w-md space-y-4 p-4">
      <div className="pt-2">
        <p className="text-xs text-muted-foreground">Safety shutoff</p>
        <h1 className="flex items-center gap-2 text-xl font-semibold"><Flame className="h-5 w-5 text-orange-500" /> {name}</h1>
        <p className="text-sm text-muted-foreground">Turned on by hand at {fmtTime(w.started_at)}</p>
      </div>
      {w.status === 'active' ? (
        <>
          <Card><CardContent className="space-y-1 p-4">
            {w.keep_on
              ? <p className="text-sm font-medium">Staying on until someone turns it off</p>
              : <>
                  <p className="text-sm font-medium">Turns off by itself at {fmtTime(w.off_at)}</p>
                  {w.reason && <p className="text-xs text-muted-foreground">{w.reason[0].toUpperCase() + w.reason.slice(1)}. You’ll get a reminder 30 minutes before.</p>}
                </>}
          </CardContent></Card>
          <div className="space-y-2">
            <Button className="h-11 w-full" variant="outline" disabled={busy} onClick={() => act('extend')}>Keep on for 2 hours from now</Button>
            {picking ? (
              <div className="flex gap-2">
                <input type="time" value={time} onChange={e => setTime(e.target.value)} step={300}
                  className="h-11 min-w-0 flex-1 rounded-md border bg-background px-3 text-base tabular-nums" />
                <Button className="h-11" disabled={busy || !time} onClick={() => act('at', { off_at: nextAt(time) })}>Set</Button>
                <Button className="h-11" variant="ghost" disabled={busy} onClick={() => setPicking(false)}>Back</Button>
              </div>
            ) : (
              <Button className="h-11 w-full" variant="outline" disabled={busy}
                onClick={() => { const t = new Date(w.off_at); setTime(`${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`); setPicking(true) }}>
                Turn off at a set time…
              </Button>
            )}
            {w.keep_on
              ? <Button className="h-11 w-full" variant="outline" disabled={busy} onClick={() => act('auto')}>Turn the automatic shutoff back on</Button>
              : <Button className="h-11 w-full" variant="outline" disabled={busy} onClick={() => act('keep')}>Keep on until I turn it off</Button>}
            <Button className="h-11 w-full" variant="ghost" disabled={busy} onClick={() => act('off')}>Turn it off now</Button>
          </div>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">
          {w.status === 'off' ? `Turned off${w.ended_at ? ` at ${fmtTime(w.ended_at)}` : ''} (${w.note}).`
            : w.status === 'handed' ? 'A pre-flight heat plan took over.' : `It was turned off${w.ended_at ? ` around ${fmtTime(w.ended_at)}` : ''}.`}
        </p>
      )}
      {err && <p className="text-sm text-destructive">{err}</p>}
      <Button variant="ghost" size="sm" onClick={() => navigate('/')}>← Dashboard</Button>
    </div>
  )
}
