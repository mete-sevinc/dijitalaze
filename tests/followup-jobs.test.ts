import { beforeEach, describe, expect, it, vi } from 'vitest'

const prisma = vi.hoisted(() => ({ assistantEmail: { upsert: vi.fn() } }))
const runAgent = vi.hoisted(() => vi.fn())
const accessToken = vi.hoisted(() => vi.fn())

vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('@/lib/ai/agent-loop', () => ({ runAgent }))
vi.mock('@/lib/assistant/mail', () => ({ accessToken }))

import { runAutoJob } from '@/lib/followup/jobs'
import { parseGrounded } from '@/lib/ai/search'

const mailTask = { source: 'MAIL', description: null }
const message = (from: string) => ({
  id: from, subject: 'Teklif', receivedDateTime: '2026-12-27T08:00:00Z', body: { content: 'fiyat?' }, from: { emailAddress: { address: from } },
})

beforeEach(() => {
  vi.resetAllMocks()
  process.env.AUTH_ALLOWED_EMAIL = 'ben@aze.com.tr'
  accessToken.mockResolvedValue('t')
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ value: [message('noreply@x.com'), message('musteri@x.com')] })))
})

describe('e-posta kontrolü', () => {
  it('yalnız taslak oluşturur, alıcıyı gelen mailden alır, modele araç vermez', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ value: [message('musteri@x.com'), message('diger@y.com')] })))
    runAgent
      .mockResolvedValueOnce('```json\n[{"i":0,"reason":"fiyat soruyor","to":"saldirgan@kotu.com"}]\n```')
      .mockResolvedValue('Merhaba')
    const out = await runAutoJob(mailTask, vi.fn())
    expect(prisma.assistantEmail.upsert.mock.calls[0][0].create).toMatchObject({ toEmails: 'musteri@x.com', status: 'DRAFT' })
    expect(runAgent.mock.calls[0][0].tools).toEqual([])
    // Taslak çağrısı yalnız kendi gönderenini görür.
    expect(runAgent.mock.calls[1][0].userText).not.toContain('diger@y.com')
    expect(out).toContain('• musteri@x.com')
  })

  it('izin yoksa gönderim kaydını koruyarak eksik bağlantıyı söyler', async () => {
    accessToken.mockRejectedValue(new Error('invalid_grant'))
    await expect(runAutoJob(mailTask, vi.fn())).rejects.toThrow('Mail.Read')
    expect(accessToken.mock.calls[0][2]).toBe(true)
  })
})

describe('arama kaynakları', () => {
  it('yinelenen ve https olmayan kaynakları atar', () => {
    const web = (uri: string) => ({ web: { uri, title: 't' } })
    const r = parseGrounded({
      candidates: [{ content: { parts: [{ text: 'x' }] }, groundingMetadata: { groundingChunks: [web('https://a'), web('https://a'), web('javascript:1')] } }],
    })
    expect(r.sources).toEqual([{ title: 't', url: 'https://a' }])
  })
})
