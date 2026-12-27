'use server'

import { auth } from '@/auth'
import { prisma } from '@/lib/db'
import { z } from 'zod'
import { chatWithAssistant } from '@/lib/assistant/service'
import { isAllowedPushEndpoint } from '@/lib/assistant/push'
import { isOverRate } from '@/lib/ai/usage'
import { sendDraftNow } from '@/lib/assistant/emails'
import { hasMailAccount } from '@/lib/assistant/mail'

async function owner(): Promise<string> {
  const session = await auth()
  const email = session?.user?.email?.toLowerCase()
  if (!email) throw new Error('Unauthorized')
  return email
}

export async function sendAssistantMessage(content: string) {
  const email = await owner()
  const text = content.trim().slice(0, 4000)
  if (!text) return { success: false as const, error: 'Boş mesaj' }
  // Dakikalık hız sınırı (kullanıcı başına): son dakikada gönderilen mesajlar sayılır.
  const recent = await prisma.assistantMessage.count({ where: { ownerEmail: email, role: 'user', createdAt: { gte: new Date(Date.now() - 60_000) } } })
  if (isOverRate(recent, 15)) return { success: false as const, error: 'Çok hızlı gidiyorsun, bir dakika bekleyip tekrar dene' }
  try {
    return { success: true as const, reply: await chatWithAssistant(email, text) }
  } catch (error) {
    console.error('assistant chat failed', error)
    return { success: false as const, error: 'Asistan yanıt veremedi' }
  }
}

export async function getAssistantState() {
  const email = await owner()
  const [messages, tasks, notes, memories, emails, mailAccount] = await Promise.all([
    prisma.assistantMessage.findMany({
      where: { ownerEmail: email },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
    prisma.assistantTask.findMany({
      where: { ownerEmail: email, doneAt: null },
      orderBy: [{ dueAt: 'asc' }, { createdAt: 'desc' }],
      take: 50,
    }),
    prisma.assistantNote.findMany({
      where: { ownerEmail: email },
      orderBy: { createdAt: 'desc' },
      take: 200,
    }),
    prisma.assistantMemory.findMany({
      where: { ownerEmail: email },
      orderBy: { createdAt: 'desc' },
      take: 100,
    }),
    prisma.assistantEmail.findMany({
      where: { ownerEmail: email },
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
    prisma.assistantMailAccount.count({ where: { ownerEmail: email } }),
  ])
  return {
    mailConnected: mailAccount > 0,
    emails: emails.map((m) => ({
      id: m.id,
      to: m.toEmails,
      cc: m.ccEmails,
      subject: m.subject,
      body: m.body,
      status: m.status,
      scheduledAt: m.scheduledAt?.toISOString() ?? null,
      error: m.error,
    })),
    messages: messages.reverse().map((m) => ({ id: m.id, role: m.role, content: m.content })),
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      dueAt: t.dueAt?.toISOString() ?? null,
      remindAt: t.remindAt?.toISOString() ?? null,
    })),
    notes: notes.map((n) => ({ id: n.id, content: n.content })),
    memories: memories.map((m) => ({ id: m.id, content: m.content, kind: m.kind })),
  }
}

export async function completeAssistantTask(id: string) {
  const email = await owner()
  await prisma.assistantTask.updateMany({
    where: { id, ownerEmail: email, doneAt: null },
    data: { doneAt: new Date() },
  })
}

// Vadesi gelen hatırlatmaları döner ve bir daha dönmemesi için işaretler.
export async function claimDueReminders() {
  const email = await owner()
  const due = await prisma.assistantTask.findMany({
    where: { ownerEmail: email, doneAt: null, remindedAt: null, remindAt: { lte: new Date() } },
    orderBy: { remindAt: 'asc' },
    take: 20,
  })
  if (due.length === 0) return []
  const claimed = await prisma.assistantTask.updateMany({
    where: { id: { in: due.map((t) => t.id) }, remindedAt: null },
    data: { remindedAt: new Date() },
  })
  return claimed.count > 0 ? due.map((t) => ({ id: t.id, title: t.title })) : []
}

const noteContent = z.string().trim().min(1).max(5000)

export async function updateAssistantNote(id: string, content: string) {
  const email = await owner()
  const parsed = noteContent.safeParse(content)
  if (!parsed.success) return { success: false as const, error: 'Geçersiz not' }
  const r = await prisma.assistantNote.updateMany({
    where: { id, ownerEmail: email },
    data: { content: parsed.data },
  })
  return { success: r.count > 0 }
}

export async function deleteAssistantNote(id: string) {
  const email = await owner()
  const r = await prisma.assistantNote.deleteMany({ where: { id, ownerEmail: email } })
  return { success: r.count > 0 }
}

const subscriptionSchema = z.object({
  endpoint: z.string().url().max(2048),
  keys: z.object({ p256dh: z.string().min(1).max(256), auth: z.string().min(1).max(256) }),
})

export async function savePushSubscription(input: unknown) {
  const email = await owner()
  const parsed = subscriptionSchema.safeParse(input)
  if (!parsed.success || !isAllowedPushEndpoint(parsed.data.endpoint)) {
    return { success: false as const, error: 'Geçersiz abonelik' }
  }
  const { endpoint, keys } = parsed.data
  await prisma.assistantPushSubscription.upsert({
    where: { endpoint },
    create: { ownerEmail: email, endpoint, p256dh: keys.p256dh, auth: keys.auth },
    update: { ownerEmail: email, p256dh: keys.p256dh, auth: keys.auth },
  })
  return { success: true as const }
}

export async function removePushSubscription(endpoint: string) {
  const email = await owner()
  await prisma.assistantPushSubscription.deleteMany({ where: { endpoint, ownerEmail: email } })
}

export async function deleteAssistantMemory(id: string) {
  const email = await owner()
  const r = await prisma.assistantMemory.deleteMany({ where: { id, ownerEmail: email } })
  return { success: r.count > 0 }
}

export async function cancelAssistantEmail(id: string) {
  const email = await owner()
  const r = await prisma.assistantEmail.deleteMany({
    where: { id, ownerEmail: email, status: { in: ['DRAFT', 'SCHEDULED', 'FAILED'] } },
  })
  return { success: r.count > 0 }
}

// Giden mail yalnızca sahibin arayüzdeki tıklamasıyla gönderilir/zamanlanır; model bu işleme sahip değil.
const shownSchema = z.object({ to: z.string().max(2000), cc: z.string().max(2000).nullable(), subject: z.string().max(1000), body: z.string().max(50_000) })
type Shown = z.input<typeof shownSchema>
const STALE = 'Taslak sen bakarken değişmiş ya da artık gönderilemez; listeyi kontrol edip tekrar dene'

// İstemciden gelen içerik yalnız eşleşme filtresidir; gönderilen metin her zaman veritabanındakidir.
function approvedContent(shown: Shown) {
  const s = shownSchema.parse(shown)
  return { toEmails: s.to, ccEmails: s.cc, subject: s.subject, body: s.body }
}

export async function sendAssistantEmailNow(id: string, shown: Shown) {
  const email = await owner()
  if (!(await hasMailAccount(email))) return { success: false as const, error: 'Mail yetkisi yok: çıkış yapıp Microsoft ile yeniden giriş yapın' }
  const approved = approvedContent(shown)
  const draft = await prisma.assistantEmail.findFirst({ where: { id, ownerEmail: email, status: 'DRAFT', ...approved } })
  if (!draft) return { success: false as const, error: STALE }
  const r = await sendDraftNow(id, approved)
  return r.ok ? { success: true as const } : { success: false as const, error: `Gönderilemedi: ${r.error}` }
}

export async function scheduleAssistantEmail(id: string, sendAtIso: string, shown: Shown) {
  const email = await owner()
  const at = new Date(sendAtIso)
  if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() + 30_000) return { success: false as const, error: 'Gönderim zamanı gelecekte olmalı' }
  if (!(await hasMailAccount(email))) return { success: false as const, error: 'Mail yetkisi yok: çıkış yapıp Microsoft ile yeniden giriş yapın' }
  const r = await prisma.assistantEmail.updateMany({
    where: { id, ownerEmail: email, status: { in: ['DRAFT', 'SCHEDULED'] }, ...approvedContent(shown) },
    data: { status: 'SCHEDULED', scheduledAt: at, attempts: 0, error: null },
  })
  return r.count > 0 ? { success: true as const } : { success: false as const, error: STALE }
}
