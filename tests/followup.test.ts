import { beforeEach, describe, expect, it, vi } from 'vitest'

const prisma = vi.hoisted(() => ({
  task: { findMany: vi.fn(), create: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() },
  approval: { findMany: vi.fn() },
  assistantTask: { findMany: vi.fn() },
  assistantPushSubscription: { findMany: vi.fn() },
  employee: { findMany: vi.fn() },
  employeeReport: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
}))
const recentCrmRecords = vi.hoisted(() => vi.fn())
const sendPushToOwner = vi.hoisted(() => vi.fn())
const runEmployeeOnTask = vi.hoisted(() => vi.fn())
const after = vi.hoisted(() => vi.fn())

vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('next/server', () => ({ after }))
vi.mock('@/lib/company', () => ({ getCompanyId: async () => 'c1' }))
vi.mock('@/lib/assistant/push', () => ({ sendPushToOwner }))
vi.mock('@/lib/agents/work', () => ({ runEmployeeOnTask }))
vi.mock('@/lib/suitecrm', () => ({ recentCrmRecords }))
vi.mock('@/lib/followup/jobs', () => ({
  soleOwner: () => 'a@b.c',
  RESEARCH_TOPICS: [{ key: 'rakip', role: 'marketing', title: 'Rakip', query: 'q' }],
}))

import { buildDigest, crmFindings, route, taskFindings, type Agent } from '@/lib/followup/evaluate'
import { runFollowUp } from '@/lib/followup/run'

const now = new Date('2026-12-28T09:00:00Z') // 12:00 İstanbul
const agents: Agent[] = [
  { id: 'gm', title: 'Genel Müdür / CEO', department: 'Yönetim', managerId: null },
  { id: 'sm', title: 'Satış Müdürü', department: 'Satış', managerId: 'gm' },
  { id: 'se', title: 'Satış Mühendisi', department: 'Satış', managerId: 'sm' },
]
const task = (o: object) => ({
  title: 't', status: 'TODO', source: null, dueDate: null, updatedAt: now, assigneeId: 'se', ...o,
})
const quote = (o: object) => ({
  number: '1', name: 'Q', stage: 'Negotiation', expiration: '2027-01-30', billing_account: 'ABC',
  assigned_user_name: 'Ali', date_modified: '2026-12-27 10:00:00', ...o,
})

describe('takip kuralları', () => {
  it('gecikmiş, takılan, unutulan görevi ayırır; takip görevini ve biteni saymaz', () => {
    const old = new Date('2026-12-20T09:00:00Z')
    const kinds = taskFindings(
      [
        task({ dueDate: old }),
        task({ status: 'BLOCKED' }),
        task({ updatedAt: old }),
        task({ status: 'DONE' }),
        task({ source: 'FOLLOWUP', dueDate: old }),
      ],
      now,
    ).map((f) => f.kind)
    expect(kinds).toEqual(['overdue', 'blocked', 'stale'])
  })

  it('CRM: süresi bugün dolan teklif gecikmiş sayılmaz; kapalı olan atlanır', () => {
    const f = crmFindings(
      'AOS_Quotes',
      [
        quote({ expiration: '2026-12-28' }),
        quote({ expiration: '2026-12-25' }),
        quote({ date_modified: '2026-11-01 10:00:00' }),
        quote({ stage: 'Closed Lost', expiration: '2026-01-01' }),
      ],
      now,
    )
    expect(f.map((x) => x.kind)).toEqual(['open', 'overdue', 'stale'])
    expect(f[1].days).toBe(3)
  })

  it('görevi sahibine, CRM teklifini satış mühendisine, sahipsizi yöneticiye yollar', () => {
    const base = { kind: 'overdue' as const, text: 'x', days: 1 }
    expect(route({ ...base, role: 'manager', assigneeId: 'sm' }, agents)).toBe('sm')
    expect(route({ ...base, role: 'quotes' }, agents)).toBe('se')
    expect(route({ ...base, role: 'sales' }, agents)).toBe('sm')
    expect(route({ ...base, role: 'operations' }, agents)).toBe('gm')
    expect(route({ ...base, role: 'manager', assigneeId: 'ayrılmış' }, agents)).toBe('gm')
  })

  it('rapor önceliği: e-posta, sonra işler, sonra araştırma; CRM listeyi doldurmaz', () => {
    const crm = Array.from({ length: 45 }, (_, i) => ({ crm: true, kind: 'overdue' as const, role: 'sales' as const, days: i, text: `crm${i}` }))
    const own = { kind: 'overdue' as const, role: 'manager' as const, days: 1, text: 'benim işim' }
    const d = buildDigest([...crm, own], ['CRM Tasks okunamadı'], ['E-posta: x'], ['Araştırma: y'])
    expect(d.nextPriorities).toEqual(['E-posta: x', 'benim işim', 'Araştırma: y'])
    expect(d.summary).toContain('DİKKAT: CRM Tasks okunamadı')
    expect(d.risks).toHaveLength(11) // sorun + kendi işi + 8 CRM + "daha" satırı
  })
})

describe('takip çalıştırması', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    prisma.employee.findMany.mockResolvedValue(agents)
    prisma.task.findMany.mockResolvedValue([])
    process.env.AUTH_ALLOWED_EMAIL = 'a@b.c'
    prisma.approval.findMany.mockResolvedValue([])
    prisma.assistantTask.findMany.mockResolvedValue([])
    prisma.assistantPushSubscription.findMany.mockResolvedValue([{ ownerEmail: 'a@b.c' }])
    prisma.employeeReport.findUnique.mockResolvedValue(null)
    prisma.task.findFirst.mockResolvedValue({ id: 'followup-2026-12-28-se' })
    recentCrmRecords.mockImplementation(async (m: string) => ({
      rows: m === 'AOS_Quotes' ? [quote({ expiration: '2026-12-01' })] : [],
      truncated: false,
    }))
  })

  const created = () => prisma.task.create.mock.calls.map((c) => c[0].data)

  it('ilk çağrıda rapor açar, e-posta ve araştırma işlerini açar, tek iş başlatır', async () => {
    prisma.task.findMany.mockResolvedValueOnce([task({ status: 'BLOCKED' })]).mockResolvedValue([])
    const r = await runFollowUp(now)
    expect(r).toMatchObject({ dispatched: 1, drafting: 1 })
    expect(prisma.employeeReport.create.mock.calls[0][0].data).toMatchObject({ id: 'followup-2026-12-28', employeeId: 'gm' })
    expect(created().map((t) => t.id)).toEqual(['mail-2026-12-28', 'research-2026-12-28-rakip', 'followup-2026-12-28-se'])
    expect(sendPushToOwner).toHaveBeenCalledTimes(1)
    expect(after).toHaveBeenCalledTimes(1)
  })

  it('yalnız CRM gecikmesi ajan görevi açmaz', async () => {
    const r = await runFollowUp(now)
    expect(r).toMatchObject({ dispatched: 0 })
  })

  it('aynı gün ikinci çağrı görevi ve bildirimi yinelemez', async () => {
    await runFollowUp(now)
    const risks = prisma.employeeReport.create.mock.calls[0][0].data.risks
    sendPushToOwner.mockClear()
    prisma.employeeReport.findUnique.mockResolvedValue({ risks })
    prisma.task.create.mockRejectedValue({ code: 'P2002' })
    await runFollowUp(new Date(now.getTime() + 15 * 60_000))
    expect(sendPushToOwner).not.toHaveBeenCalled()
  })

  it('izin listesinden çıkan aboneye bildirim gitmez', async () => {
    prisma.assistantPushSubscription.findMany.mockResolvedValue([{ ownerEmail: 'eski@b.c' }])
    await runFollowUp(now)
    expect(sendPushToOwner).not.toHaveBeenCalled()
  })

  it('CRM çökerse iç takip sürer ve rapor bunu söyler', async () => {
    recentCrmRecords.mockRejectedValue(new Error('down'))
    prisma.task.findMany.mockResolvedValueOnce([task({ status: 'BLOCKED' })]).mockResolvedValue([])
    const r = await runFollowUp(now)
    expect(r).toMatchObject({ open: 1, dispatched: 1 })
    expect(prisma.employeeReport.create.mock.calls[0][0].data.summary).toContain('okunamadı')
  })

  it('sabah 08:00 öncesi bir şey yapmaz', async () => {
    expect(await runFollowUp(new Date('2026-12-28T04:30:00Z'))).toEqual({ skipped: true })
    expect(prisma.employeeReport.create).not.toHaveBeenCalled()
  })
})
