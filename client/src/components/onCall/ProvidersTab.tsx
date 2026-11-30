import React from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { apiError, fmtWeek, providerBody, type ProviderForm } from '@/lib/onCallView'
import { Banner, ReasonDialog, useOnCall, useOnCallWrite } from './shared'
import { ArrowDown, ArrowUp, ListOrdered, Send, UserPlus } from 'lucide-react'
import apiClient from '@/lib/apiClient'

interface Provider {
  id: number
  fullName: string
  npi: string | null
  phone: string
  email: string | null
  region: string
  rotationOrder: number | null
  active: boolean
  upcomingWeeks: string[]
  upcomingOverrides: number
  directsRegions: string[]
  phoneDialable: boolean
}

type Form = ProviderForm

const EMPTY: Form = { fullName: '', phone: '', email: '', npi: '', region: '', newRegion: false, inRotation: true }

export function ProvidersTab() {
  const q = useOnCall<{ providers: Provider[]; regions: string[] }>('/providers')
  const write = useOnCallWrite()
  const [edit, setEdit] = React.useState<{ id: number | null; form: Form; original: Form | null } | null>(null)
  const [toggle, setToggle] = React.useState<Provider | null>(null)
  const [del, setDel] = React.useState<Provider | null>(null)
  const [order, setOrder] = React.useState<number[] | null>(null)
  const [orderOpen, setOrderOpen] = React.useState(false)
  const [filter, setFilter] = React.useState('')
  // The day-before notice (v282): its mode, and the last send-now's result.
  const status = useOnCall<{ notice: { mode: string; sendHourPt: number; disabledBecause?: string } | null }>('/status')
  const [notice, setNotice] = React.useState<Provider | null>(null)
  const [noticeStart, setNoticeStart] = React.useState('')
  // The exact shift a refused (409) send resolved to: a resend is bound to it,
  // so a schedule change or a shift starting in between cannot send another
  // shift's notice (review of #539, round 10). Cleared when the start changes.
  const [bound, setBound] = React.useState<{ providerId: number; startsAt: string } | null>(null)
  // While a send is in flight the shift field is locked, so a 409's shift is
  // always the one the admin is looking at (review of #539, round 12).
  const [noticePending, setNoticePending] = React.useState(false)
  const [resend, setResend] = React.useState(false)
  const [noticeResult, setNoticeResult] = React.useState<{ tone: 'info' | 'warn' | 'error'; text: string } | null>(null)
  const noticeMode = status.data?.notice?.mode ?? 'off'

  if (q.isLoading) return <p className="text-muted-foreground">Loading…</p>
  if (q.error) return <Banner tone="error">{apiError(q.error)}</Banner>
  if (!q.data?.providers) return null
  const providers = q.data.providers
  const byId = new Map(providers.map((p) => [p.id, p]))
  const rotation = providers.filter((p) => p.rotationOrder !== null).sort((a, b) => (a.rotationOrder ?? 0) - (b.rotationOrder ?? 0))
  const shown = providers.filter((p) => `${p.fullName} ${p.region} ${p.npi ?? ''}`.toLowerCase().includes(filter.toLowerCase()))

  const openEdit = (p: Provider | null) => {
    const form: Form = p
      ? { fullName: p.fullName, phone: p.phone ?? '', email: p.email ?? '', npi: p.npi ?? '', region: p.region, newRegion: false, inRotation: p.rotationOrder !== null }
      : EMPTY
    setEdit({ id: p?.id ?? null, form, original: p ? form : null })
  }
  const setF = (patch: Partial<Form>) => setEdit((e) => (e ? { ...e, form: { ...e.form, ...patch } } : e))
  const move = (i: number, d: -1 | 1) =>
    setOrder((o) => {
      if (!o) return o
      const n = [...o]
      const j = i + d
      if (j < 0 || j >= n.length) return o
      ;[n[i], n[j]] = [n[j], n[i]]
      return n
    })

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <Label>Search</Label>
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="name, region, NPI" />
        </div>
        <div className="flex-1" />
        <Button variant="outline" onClick={() => setOrder(rotation.map((p) => p.id))} disabled={order !== null}>
          <ListOrdered className="mr-1 h-4 w-4" /> Reorder rotation
        </Button>
        <Button onClick={() => openEdit(null)}>
          <UserPlus className="mr-1 h-4 w-4" /> Add provider
        </Button>
      </div>

      <p className="text-xs text-muted-foreground">
        Day-before notice: <Badge variant={noticeMode === 'live' ? 'success' : 'secondary'}>{noticeMode}</Badge>{' '}
        {noticeMode === 'test'
          ? 'texts and emails go to the test phone and test address only.'
          : noticeMode === 'live'
            ? `the provider whose shift starts tomorrow gets a text and an email at ${status.data?.notice?.sendHourPt ?? 10}:00 Pacific.`
            : `nothing is sent (ON_CALL_NOTICE_MODE)${status.data?.notice?.disabledBecause ? `: ${status.data.notice.disabledBecause}` : ''}.`}
      </p>
      {noticeResult && <Banner tone={noticeResult.tone}>{noticeResult.text}</Banner>}

      {order && (
        <Card>
          <CardContent className="space-y-2 pt-4">
            <p className="text-sm text-muted-foreground">
              Rotation order decides who `Extend schedule` gives the next weeks to. Weeks already scheduled do not change.
            </p>
            <ol className="max-h-96 space-y-1 overflow-y-auto">
              {order.map((id, i) => (
                <li key={id} className="flex items-center gap-2 rounded border px-2 py-1 text-sm">
                  <Badge variant="outline">{i + 1}</Badge>
                  <span className="flex-1">
                    {byId.get(id)?.fullName}
                    {!byId.get(id)?.active && <span className="text-muted-foreground"> (inactive, skipped)</span>}
                  </span>
                  <Button size="sm" variant="ghost" onClick={() => move(i, -1)} disabled={i === 0}>
                    <ArrowUp className="h-4 w-4" />
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => move(i, 1)} disabled={i === order.length - 1}>
                    <ArrowDown className="h-4 w-4" />
                  </Button>
                </li>
              ))}
            </ol>
            <div className="flex gap-2">
              <Button onClick={() => setOrderOpen(true)}>Save order…</Button>
              <Button variant="outline" onClick={() => setOrder(null)}>
                Discard
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>#</TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Region</TableHead>
                <TableHead>Phone</TableHead>
                <TableHead>Email</TableHead>
                <TableHead>NPI</TableHead>
                <TableHead>Upcoming</TableHead>
                <TableHead>Status</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((p) => (
                <TableRow key={p.id} className={p.active ? '' : 'opacity-60'}>
                  <TableCell>{p.rotationOrder ?? <span className="text-xs text-muted-foreground">escalation only</span>}</TableCell>
                  <TableCell className="font-medium">
                    {p.fullName}
                    {p.directsRegions.map((r) => (
                      <Badge key={r} variant="info" className="ml-1">
                        director: {r}
                      </Badge>
                    ))}
                  </TableCell>
                  <TableCell>{p.region}</TableCell>
                  <TableCell className={p.phoneDialable ? 'font-mono text-sm' : 'font-mono text-sm text-destructive'}>{p.phone || 'none'}</TableCell>
                  <TableCell className="text-sm">{p.email}</TableCell>
                  <TableCell className="font-mono text-sm">{p.npi}</TableCell>
                  <TableCell className="text-xs" title={p.upcomingWeeks.map(fmtWeek).join(', ')}>
                    {p.upcomingWeeks.length} week(s)
                    {p.upcomingOverrides ? `, ${p.upcomingOverrides} override(s)` : ''}
                  </TableCell>
                  <TableCell>
                    <Badge variant={p.active ? 'success' : 'secondary'}>{p.active ? 'active' : 'inactive'}</Badge>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">
                    <Button size="sm" variant="outline" onClick={() => openEdit(p)}>
                      Edit
                    </Button>{' '}
                    <Button size="sm" variant={p.active ? 'destructive' : 'outline'} onClick={() => setToggle(p)}>
                      {p.active ? 'Deactivate' : 'Reactivate'}
                    </Button>{' '}
                    <Button size="sm" variant="ghost" onClick={() => setDel(p)}>
                      Delete
                    </Button>{' '}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!p.active || noticeMode === 'off'}
                      title="Send the day-before on-call notice (text and email) now"
                      onClick={() => {
                        setNoticeStart('')
                        setBound(null)
                        setResend(false)
                        setNotice(p)
                      }}
                    >
                      <Send className="mr-1 h-3 w-3" /> Notice
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <ReasonDialog
        open={edit !== null}
        onOpenChange={(o) => !o && setEdit(null)}
        title={edit?.id ? `Edit ${byId.get(edit.id)?.fullName}` : 'Add a provider'}
        description={edit?.id ? undefined : 'A new provider joins at the END of the rotation; their first week is the first one Extend adds.'}
        confirmLabel={edit?.id ? 'Save changes' : 'Add provider'}
        onConfirm={(reason) => {
          const body = providerBody(edit!.form, edit!.original, reason)
          return edit!.id
            ? write.mutateAsync({ method: 'patch', path: `/providers/${edit!.id}`, body })
            : write.mutateAsync({ method: 'post', path: '/providers', body })
        }}
      >
        {edit && (
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <Label>Full name</Label>
              <Input value={edit.form.fullName} onChange={(e) => setF({ fullName: e.target.value })} />
            </div>
            <div>
              <Label>Phone (the chain rings and texts this)</Label>
              <Input value={edit.form.phone} onChange={(e) => setF({ phone: e.target.value })} />
            </div>
            <div>
              <Label>Email</Label>
              <Input value={edit.form.email} onChange={(e) => setF({ email: e.target.value })} />
            </div>
            <div>
              <Label>NPI (10 digits; how a post-op surgeon is matched)</Label>
              <Input value={edit.form.npi} onChange={(e) => setF({ npi: e.target.value })} />
            </div>
            <div>
              <Label>Region</Label>
              <Input list="oncall-regions" value={edit.form.region} onChange={(e) => setF({ region: e.target.value })} />
              <datalist id="oncall-regions">
                {q.data!.regions.filter((r) => r !== 'FINAL').map((r) => (
                  <option key={r} value={r} />
                ))}
              </datalist>
            </div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={edit.form.newRegion} onChange={(e) => setF({ newRegion: e.target.checked })} />
              This is a new region (no director yet)
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={edit.form.inRotation} onChange={(e) => setF({ inRotation: e.target.checked })} />
              In the weekly rotation (untick for escalation only)
            </label>
          </div>
        )}
      </ReasonDialog>

      <ReasonDialog
        open={toggle !== null}
        onOpenChange={(o) => !o && setToggle(null)}
        title={toggle?.active ? `Deactivate ${toggle?.fullName}` : `Reactivate ${toggle?.fullName}`}
        description={
          toggle?.active
            ? `They are skipped by Extend and cannot be given a week or a cover. ${toggle.upcomingWeeks.length ? `They are still on ${toggle.upcomingWeeks.length} upcoming week(s), which ring only the directors until swapped.` : ''} ${toggle.directsRegions.length ? `They direct ${toggle.directsRegions.join(', ')}; that level is skipped until a new director is set.` : ''}`
            : 'They return at the rotation place they had.'
        }
        destructive={toggle?.active}
        confirmLabel={toggle?.active ? 'Deactivate' : 'Reactivate'}
        onConfirm={(reason) => write.mutateAsync({ method: 'post', path: `/providers/${toggle!.id}/active`, body: { active: !toggle!.active, reason } })}
      />

      <ReasonDialog
        open={del !== null}
        onOpenChange={(o) => !o && setDel(null)}
        title={`Delete ${del?.fullName} permanently`}
        description="Only a provider never referenced anywhere (no week, cover, director row or past call) can be deleted. Otherwise deactivate them."
        destructive
        confirmLabel="Delete"
        onConfirm={(reason) => write.mutateAsync({ method: 'post', path: `/providers/${del!.id}/delete`, body: { reason } })}
      />

      <ReasonDialog
        open={notice !== null}
        onOpenChange={(o) => !o && !noticePending && setNotice(null)}
        title={`Send day-before notice now: ${notice?.fullName}`}
        description={
          noticeMode === 'test'
            ? 'TEST mode: the text goes to the test phone and the email to the test address, never to the provider. The words name the real provider and shift.'
            : 'LIVE: a text to their phone and an email with the On Call Service contact card to their email. Sent once per shift unless you tick resend.'
        }
        confirmLabel="Send notice"
        onConfirm={async (reason) => {
          const providerId = notice!.id
          setNoticePending(true)
          try {
            const { data } = await apiClient.post(`/on-call/providers/${notice!.id}/notice`, {
              reason,
              resend,
              ...(bound && bound.providerId === notice!.id ? { startsAt: bound.startsAt } : noticeStart ? { startsAt: noticeStart } : {}),
            })
            const when = data.shift?.startsAt ? new Date(data.shift.startsAt).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' }) : ''
            setNoticeResult({
              tone: data.status === 'sent' ? 'info' : 'warn',
              text: `${data.mode?.toUpperCase()} notice for ${data.shift?.providerName ?? notice!.fullName} (shift ${when} PT): text ${data.sms?.status ?? '?'}${data.sms?.error ? ` (${data.sms.error})` : ''}, email ${data.email?.status ?? '?'}${data.email?.error ? ` (${data.email.error})` : ''}.`,
            })
          } catch (e: any) {
            if (e?.response?.data?.needsResend || e?.response?.data?.alreadySent) {
              // Bound to this request's provider: it is ignored for any other.
              if (e.response.data.shift?.startsAt) setBound({ providerId, startsAt: e.response.data.shift.startsAt })
              throw new Error(`${e.response.data.error}. Tick "resend" to send it again for this same shift.`)
            }
            throw e
          } finally {
            setNoticePending(false)
          }
        }}
      >
        <div className="space-y-2">
          <div>
            <Label>Shift start (Pacific, optional; blank = their next shift)</Label>
            <Input
              type="datetime-local"
              value={noticeStart}
              disabled={noticePending}
              onChange={(e) => {
                setNoticeStart(e.target.value)
                setBound(null)
                setResend(false)
              }}
            />
            {bound && bound.providerId === notice?.id && (
              <p className="text-xs text-muted-foreground">
                Resend is for the shift starting {new Date(bound.startsAt).toLocaleString('en-US', { timeZone: 'America/Los_Angeles' })} PT.
              </p>
            )}
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={resend} disabled={noticePending} onChange={(e) => setResend(e.target.checked)} />
            Resend even if this shift's notice was already sent
          </label>
        </div>
      </ReasonDialog>

      <ReasonDialog
        open={orderOpen}
        onOpenChange={setOrderOpen}
        title="Save the new rotation order"
        confirmLabel="Save order"
        onConfirm={async (reason) => {
          await write.mutateAsync({ method: 'post', path: '/providers/reorder', body: { orderedIds: order, reason } })
          setOrder(null)
        }}
      />
    </div>
  )
}
