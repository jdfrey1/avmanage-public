import { useEffect, useState } from 'react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

interface FlyStoStatus { hasApiKey: boolean; running: boolean; attached: number; uploaded: number; errors: number }

export function FlyStoSettings() {
  const [status, setStatus] = useState<FlyStoStatus | null>(null)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  const load = () => api.get<FlyStoStatus>('/flysto/status').then(setStatus).catch(() => {})
  useEffect(() => { load() }, [])

  async function save(value: string) {
    setBusy(true); setMsg('')
    try {
      const r = await api.post<{ hasApiKey: boolean }>('/flysto/api-key', { api_key: value })
      setKey(''); setMsg(r.hasApiKey ? 'Saved — uploading any logs not yet in FlySto' : 'Removed')
      await load()
    } catch { setMsg('Failed to save') } finally { setBusy(false) }
  }

  async function sync() {
    setBusy(true); setMsg('')
    try { await api.post('/flysto/sync', {}); setMsg('Sync started — logs upload one at a time in the background') }
    catch { setMsg('Could not start sync') } finally { setBusy(false) }
  }

  const pending = status ? status.attached - status.uploaded : 0

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Each Garmin data log attached to a flight is uploaded to <a href="https://www.flysto.net" target="_blank" rel="noopener noreferrer" className="text-primary hover:underline">FlySto</a> for
        flight analysis, one at a time. Logs already in FlySto are recognised and not sent twice. Create an API key in your FlySto account settings.
        Crew isn't set by the app — FlySto's public API doesn't support it yet.
      </p>
      {status && (
        <p className="text-xs">
          API key: <span className="font-medium">{status.hasApiKey ? 'saved' : 'not set'}</span>
          {status.hasApiKey && <>
            {' · '}{status.uploaded} of {status.attached} logs in FlySto
            {pending > 0 && <> · {pending} waiting{status.running && ' (uploading…)'}</>}
            {status.errors > 0 && <span className="text-destructive"> · {status.errors} failed</span>}
          </>}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex-1 min-w-[12rem] space-y-1.5">
          <Label>FlySto API key</Label>
          <Input type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} placeholder="Paste key" />
        </div>
        <Button size="sm" variant="outline" disabled={busy || !key.trim()} onClick={() => save(key)}>Save</Button>
        {status?.hasApiKey && <>
          <Button size="sm" variant="outline" disabled={busy} onClick={sync}>Sync now</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => save('')}>Remove</Button>
        </>}
      </div>
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}
    </div>
  )
}
