import { beforeEach, describe, expect, it, vi } from 'vitest'

const prisma = vi.hoisted(() => ({ task: { findUniqueOrThrow: vi.fn(), update: vi.fn() } }))
const runAgent = vi.hoisted(() => vi.fn())

vi.mock('@/lib/db', () => ({ prisma }))
vi.mock('next/server', () => ({ after: vi.fn() }))
vi.mock('@/lib/ai/agent-loop', () => ({ runAgent }))
vi.mock('@/lib/ai/usage', () => ({ assertWithinBudget: vi.fn(), createUsageTracker: () => ({ add: vi.fn(), flush: vi.fn() }) }))
vi.mock('@/lib/agents/tool-executor', () => ({ executeToolAction: vi.fn() }))
vi.mock('@/lib/agents/context-builder', () => ({
  contextBuilder: { buildContext: vi.fn().mockResolvedValue({ employeeId: 'e1', permissions: [] }), buildSystemPrompt: () => '' },
}))

import { runEmployeeOnTask } from '@/lib/agents/work'

const task = (source: string) => ({ id: 't1', companyId: 'c1', assigneeId: 'e1', title: 'x', source })

beforeEach(() => runAgent.mockReset().mockResolvedValue('taslak'))

describe('gözetimsiz takip görevi', () => {
  it('modele hiç araç vermez ve sonucu incelemeye bırakır', async () => {
    prisma.task.findUniqueOrThrow.mockResolvedValue(task('FOLLOWUP'))
    await runEmployeeOnTask('t1')
    expect(runAgent.mock.calls[0][0].tools).toEqual([])
    expect(prisma.task.update.mock.lastCall![0].data.status).toBe('REVIEW')
  })

  it('sahibin verdiği görevde araçlar açık kalır', async () => {
    prisma.task.findUniqueOrThrow.mockResolvedValue(task('OWNER'))
    await runEmployeeOnTask('t1')
    expect(runAgent.mock.calls[0][0].tools.length).toBeGreaterThan(0)
  })
})
