// Otomatik iş takibi: saf kurallar (veritabanı/CRM yok). Ne gecikti, ne unutuldu, kime gidecek.

export const FOLLOWUP_SOURCE = 'FOLLOWUP'
export const RESEARCH_SOURCE = 'RESEARCH'
export const MAIL_SOURCE = 'MAIL'
// Sistemin kendi açtığı görevler: takip edilmez, araçsız çalışır, çıktıları hafızaya alınmaz.
export const AUTO_SOURCES: readonly string[] = [FOLLOWUP_SOURCE, RESEARCH_SOURCE, MAIL_SOURCE]
const DAY = 24 * 60 * 60 * 1000
const TR_OFFSET = 3 * 60 * 60 * 1000 // Europe/Istanbul, DST yok

export type Role = 'sales' | 'quotes' | 'operations' | 'marketing' | 'manager'
export type Kind = 'overdue' | 'blocked' | 'waiting' | 'stale' | 'soon' | 'open'

export interface Finding {
  kind: Kind
  text: string
  // İç görevde işin sahibi; yoksa role göre dağıtılır.
  assigneeId?: string | null
  role: Role
  // Sıralama: gecikme/bekleme gün sayısı.
  days: number
  // CRM ikincil önceliktir: raporda sona, ajanlara dağıtılmaz.
  crm?: boolean
}

export interface InternalTask {
  title: string
  status: string
  source: string | null
  dueDate: Date | null
  updatedAt: Date
  assigneeId: string | null
}

export const istanbulDay = (now: Date) => new Date(now.getTime() + TR_OFFSET).toISOString().slice(0, 10)
export const istanbulHour = (now: Date) => new Date(now.getTime() + TR_OFFSET).getUTCHours()

const daysSince = (from: Date, now: Date) => Math.floor((now.getTime() - from.getTime()) / DAY)

// CRM tarihleri: 'YYYY-MM-DD' ya da UTC 'YYYY-MM-DD HH:MM:SS'.
function crmDate(v: string | undefined): Date | null {
  if (!v) return null
  const d = new Date(v.length === 10 ? `${v}T00:00:00Z` : `${v.replace(' ', 'T')}Z`)
  return Number.isNaN(d.getTime()) ? null : d
}
// Son tarih gününün kendisi gecikme sayılmaz.
const daysPast = (date: string | undefined, today: string) => {
  const d = crmDate(date?.slice(0, 10))
  return d ? daysSince(d, new Date(`${today}T00:00:00Z`)) : 0
}

export function taskFindings(tasks: InternalTask[], now: Date): Finding[] {
  const out: Finding[] = []
  for (const t of tasks) {
    // Takip görevleri takip edilmez (kendi kendini besleyen döngü olmasın).
    if (AUTO_SOURCES.includes(t.source ?? '') || t.status === 'DONE' || t.status === 'CANCELLED') continue
    const base = { assigneeId: t.assigneeId, role: 'manager' as const }
    const idle = daysSince(t.updatedAt, now)
    if (t.status === 'BLOCKED') out.push({ ...base, kind: 'blocked', days: idle, text: `Takılan görev: ${t.title}` })
    else if (t.dueDate && t.dueDate < now)
      out.push({ ...base, kind: 'overdue', days: daysSince(t.dueDate, now), text: `Geciken görev: ${t.title}` })
    else if (t.status === 'REVIEW' && idle >= 1)
      out.push({ ...base, kind: 'waiting', days: idle, text: `İncelemeni bekliyor (${idle} gün): ${t.title}` })
    else if (t.status !== 'REVIEW' && idle >= 2)
      out.push({ ...base, kind: 'stale', days: idle, text: `${idle} gündür hareketsiz görev: ${t.title}` })
    else if (t.dueDate && t.dueDate.getTime() - now.getTime() <= DAY)
      out.push({ ...base, kind: 'soon', days: 0, text: `Son tarihi 24 saat içinde: ${t.title}` })
    else out.push({ ...base, kind: 'open', days: idle, text: `Açık görev: ${t.title}` })
  }
  return out
}

type Row = Record<string, string>
const who = (r: Row) => (r.assigned_user_name ? ` [sorumlu: ${r.assigned_user_name}]` : ' [sorumlu yok]')

const RULES = {
  Opportunities: {
    role: 'sales', label: 'Fırsat', staleDays: 30, due: 'date_closed',
    open: (r: Row) => !r.sales_stage.startsWith('Closed'),
    name: (r: Row) => `${r.account_name ? `${r.account_name} – ` : ''}${r.name} (${r.sales_stage})`,
  },
  AOS_Quotes: {
    role: 'quotes', label: 'Teklif', staleDays: 14, due: 'expiration',
    open: (r: Row) => ['Draft', 'Negotiation', 'Delivered', 'On Hold'].includes(r.stage),
    name: (r: Row) => `${r.number} ${r.billing_account ? `${r.billing_account} – ` : ''}${r.name} (${r.stage})`,
  },
  Tasks: {
    role: 'operations', label: 'CRM görevi', staleDays: 14, due: 'date_due',
    open: (r: Row) => !['Completed', 'Deferred'].includes(r.status),
    name: (r: Row) => `${r.name}${r.parent_name ? ` (${r.parent_name})` : ''}`,
  },
} as const

export type CrmModule = keyof typeof RULES
export const CRM_FIELDS: Record<CrmModule, string[]> = {
  Opportunities: ['name', 'sales_stage', 'date_closed', 'account_name', 'assigned_user_name'],
  AOS_Quotes: ['number', 'name', 'stage', 'expiration', 'billing_account', 'assigned_user_name'],
  Tasks: ['name', 'status', 'date_due', 'parent_name', 'assigned_user_name'],
}

export function crmFindings(module: CrmModule, rows: Row[], now: Date): Finding[] {
  const rule = RULES[module]
  const today = istanbulDay(now)
  return rows.filter(rule.open).map((r): Finding => {
    const late = daysPast(r[rule.due], today)
    const modified = crmDate(r.date_modified)
    const idle = modified ? daysSince(modified, now) : 0
    const name = `${rule.label}: ${rule.name(r)}${who(r)}`
    if (late > 0) return { crm: true, kind: 'overdue', role: rule.role, days: late, text: `${name} – tarihi ${late} gün geçti` }
    if (idle >= rule.staleDays) return { crm: true, kind: 'stale', role: rule.role, days: idle, text: `${name} – ${idle} gündür güncellenmedi` }
    return { crm: true, kind: 'open', role: rule.role, days: idle, text: name }
  })
}

export interface Agent {
  id: string
  title: string
  department: string
  managerId: string | null
}

export function pickManager(agents: Agent[]): Agent | undefined {
  return (
    agents.find((a) => /genel müdür|ceo/i.test(a.title)) ?? agents.find((a) => !a.managerId) ?? agents[0]
  )
}

const ROLE_MATCH: Record<Exclude<Role, 'manager'>, RegExp[]> = {
  sales: [/satış müdür/i, /sat[ıi]ş/i],
  quotes: [/satış mühendis/i, /sat[ıi]ş/i],
  operations: [/operasyon/i],
  marketing: [/pazarlama/i],
}

// Yönetici ajan adına dağıtım: görevin sahibi aktifse ona, değilse role uyan ajana, o da yoksa yöneticiye.
export function route(f: Finding, agents: Agent[]): string | undefined {
  if (f.assigneeId && agents.some((a) => a.id === f.assigneeId)) return f.assigneeId
  if (f.role !== 'manager') {
    for (const re of ROLE_MATCH[f.role]) {
      const hit = agents.find((a) => re.test(a.title) || re.test(a.department))
      if (hit) return hit.id
    }
  }
  return pickManager(agents)?.id
}

// Dağıtılacak işler: yalnız müdahale isteyenler.
export const ACTIONABLE: ReadonlySet<Kind> = new Set(['overdue', 'blocked', 'waiting', 'stale', 'soon'])
const RANK: Record<Kind, number> = { overdue: 0, blocked: 1, waiting: 2, soon: 3, stale: 4, open: 5 }
// Gecikmelerde en yeni gecikme önce: aylardır duran kayıtlar yeni kaçanları listeden itmesin.
export const byUrgency = (a: Finding, b: Finding) => RANK[a.kind] - RANK[b.kind] || a.days - b.days

const LIST_MAX = 40
const CRM_MAX = 8

const cap = (list: string[], max = LIST_MAX) =>
  list.length > max ? [...list.slice(0, max), `… ve ${list.length - max} kayıt daha`] : list

// Öncelik sırası: e-posta → verdiğin işler/onaylar → araştırma → CRM.
export function buildDigest(findings: Finding[], problems: string[], mail: string[] = [], research: string[] = []) {
  const sorted = [...findings].sort(byUrgency)
  const own = sorted.filter((f) => !f.crm)
  const crm = sorted.filter((f) => f.crm)
  const urgent = own.filter((f) => ACTIONABLE.has(f.kind))
  const overdue = own.filter((f) => f.kind === 'overdue')
  const blocked = own.filter((f) => f.kind === 'blocked' || f.kind === 'waiting')
  const crmLate = crm.filter((f) => f.kind === 'overdue')
  const texts = (list: Finding[]) => list.map((f) => f.text)

  const recommendations: string[] = []
  if (mail.length) recommendations.push('E-posta taslaklarını Asistan sayfasında kontrol edip gönderin.')
  if (overdue.length) recommendations.push(`${overdue.length} geciken iş için yeni tarih belirleyin.`)
  if (blocked.length) recommendations.push(`${blocked.length} iş takılı ya da onayını bekliyor.`)

  return {
    summary:
      `Günlük rapor: ${mail.length} cevap bekleyen e-posta, ${urgent.length} ilgi bekleyen iş, ${research.length} araştırma. ` +
      `CRM: ${crm.length} açık, ${crmLate.length} gecikmiş.` +
      (problems.length ? ` DİKKAT: ${problems.join('; ')}.` : ''),
    nextPriorities: [...cap(mail, 10), ...cap(texts(urgent), 15), ...research],
    activeTasks: cap(texts(own)),
    blockedTasks: cap(texts(blocked)),
    risks: [...problems, ...cap(texts(overdue)), ...cap(texts(crmLate), CRM_MAX)],
    recommendations,
    overdueTexts: texts(overdue),
  }
}
