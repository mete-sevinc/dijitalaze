import { beforeEach, describe, expect, it, vi } from 'vitest'

const prisma = vi.hoisted(() => ({ assistantEmail: { findFirst: vi.fn(), updateMany: vi.fn() } }))
const sendDraftNow = vi.hoisted(() => vi.fn())

vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('@/auth', () => ({ auth: async () => ({ user: { email: 'ben@aze.com.tr' } }) }))
vi.mock('@/lib/assistant/emails', () => ({ sendDraftNow }))
vi.mock('@/lib/assistant/mail', () => ({ hasMailAccount: async () => true }))
vi.mock('@/lib/assistant/service', () => ({ chatWithAssistant: vi.fn() }))

import { scheduleAssistantEmail, sendAssistantEmailNow } from '@/app/actions/assistant'

const shown = { to: 'a@b.com', cc: 'c@d.com', subject: 's', body: 'metin' }
const where = { toEmails: 'a@b.com', ccEmails: 'c@d.com', subject: 's', body: 'metin' }

beforeEach(() => vi.resetAllMocks())

describe('onaylanan içerik gönderilen içeriğe bağlıdır', () => {
  it('içerik değiştiyse göndermez', async () => {
    prisma.assistantEmail.findFirst.mockResolvedValue(null)
    expect((await sendAssistantEmailNow('m1', shown)).success).toBe(false)
    expect(sendDraftNow).not.toHaveBeenCalled()
  })

  it('gönderimde ve zamanlamada görülen içeriği koşula koyar', async () => {
    prisma.assistantEmail.findFirst.mockResolvedValue({ id: 'm1' })
    sendDraftNow.mockResolvedValue({ ok: true })
    await sendAssistantEmailNow('m1', shown)
    expect(sendDraftNow).toHaveBeenCalledWith('m1', where)

    prisma.assistantEmail.updateMany.mockResolvedValue({ count: 0 })
    const r = await scheduleAssistantEmail('m1', new Date(Date.now() + 3_600_000).toISOString(), shown)
    expect(r.success).toBe(false)
    expect(prisma.assistantEmail.updateMany.mock.calls[0][0].where).toMatchObject({ ...where, ownerEmail: 'ben@aze.com.tr' })
  })
})
