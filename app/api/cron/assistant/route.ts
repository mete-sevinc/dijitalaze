import { timingSafeEqual } from 'node:crypto'
import { sendDueEmails } from '@/lib/assistant/emails'
import { sendDailyBriefs, sendDueReminders } from '@/lib/assistant/jobs'
import { runFollowUp } from '@/lib/followup/run'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function authorized(req: Request): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return false // fail closed
  const given = Buffer.from(req.headers.get('authorization') ?? '')
  const expected = Buffer.from(`Bearer ${secret}`)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

// ?job=brief → günlük özet (Vercel cron, günde 1). Varsayılan → vadesi gelen hatırlatmalar
// (15 dakikalık harici tetikleyici için) ve iş takibi.
export async function GET(req: Request) {
  if (!authorized(req)) return new Response('Unauthorized', { status: 401 })
  const job = new URL(req.url).searchParams.get('job')
  const reminders = await sendDueReminders()
  const briefs = job === 'brief' ? await sendDailyBriefs() : undefined
  const emails = await sendDueEmails()
  // Takip hatası hatırlatma/mail işlerini düşürmesin; en sonda ve yalıtılmış çalışır.
  const followup = await runFollowUp().catch((e: unknown) => {
    console.error('followup failed', e)
    return { error: true }
  })
  return Response.json({ reminders, briefs, emails, followup })
}
