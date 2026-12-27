import { createHash } from 'node:crypto'

// SuiteCRM 7 v4.1 REST istemcisi. Yalnız okuma; sorgular sabit (kullanıcı girdisi SQL'e girmez).
const TIMEOUT_MS = 15_000

type NameValue = { name: string; value: string }
type Entry = { id: string; name_value_list: Record<string, NameValue> }

function config() {
  const url = process.env.SUITECRM_URL
  const user = process.env.SUITECRM_USER
  const password = process.env.SUITECRM_PASSWORD
  if (!url || !user || !password) throw new Error('SuiteCRM bağlantısı yapılandırılmamış (SUITECRM_URL/USER/PASSWORD)')
  const u = new URL(url)
  if (u.protocol !== 'https:' || u.username || u.password) throw new Error('SUITECRM_URL https olmalı ve kimlik bilgisi içermemeli')
  return { endpoint: new URL('/service/v4_1/rest.php', u.origin).toString(), user, password }
}

async function call<T>(endpoint: string, method: string, data: unknown): Promise<T> {
  const body = new URLSearchParams({
    method,
    input_type: 'JSON',
    response_type: 'JSON',
    rest_data: JSON.stringify(data),
  })
  const res = await fetch(endpoint, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`SuiteCRM yanıt vermedi (${res.status})`)
  const json = (await res.json()) as T & { name?: string; description?: string }
  if (json && typeof json === 'object' && 'name' in json && 'number' in json && json.description) {
    throw new Error(`SuiteCRM hatası: ${json.name}`)
  }
  return json
}

async function listEntries(module: string, query: string, fields: string[], order: string, max: number) {
  const { endpoint, user, password } = config()
  const login = await call<{ id?: string }>(endpoint, 'login', {
    user_auth: { user_name: user, password: createHash('md5').update(password).digest('hex') },
    application_name: 'dijitalaze',
  })
  if (!login.id) throw new Error('SuiteCRM girişi başarısız (kullanıcı adı/şifre)')
  const out = await call<{ entry_list?: Entry[] }>(endpoint, 'get_entry_list', [
    login.id, module, query, order, 0, fields, [], max, 0, false,
  ])
  return (out.entry_list ?? []).map((e) => {
    const row: Record<string, string> = { id: e.id }
    for (const f of fields) row[f] = e.name_value_list[f]?.value ?? ''
    return row
  })
}

async function openSession() {
  const { endpoint, user, password } = config()
  const login = await call<{ id?: string }>(endpoint, 'login', {
    user_auth: { user_name: user, password: createHash('md5').update(password).digest('hex') },
    application_name: 'dijitalaze',
  })
  if (!login.id) throw new Error('SuiteCRM girişi başarısız (kullanıcı adı/şifre)')
  return { endpoint, session: login.id }
}

// İndeks senkronu için: tüm alanlarıyla, date_modified sırasıyla sayfalı okuma. Oturum bir kez açılır.
// Modül adı ve filigran biçimi doğrulanır; sorguya yalnız doğrulanmış değerler girer.
export async function crmReader() {
  const { endpoint, user, password } = config()
  const login = await call<{ id?: string }>(endpoint, 'login', {
    user_auth: { user_name: user, password: createHash('md5').update(password).digest('hex') },
    application_name: 'dijitalaze',
  })
  if (!login.id) throw new Error('SuiteCRM girişi başarısız (kullanıcı adı/şifre)')
  const session = login.id
  return {
    async page(module: string, since: string | null, offset: number, max: number) {
      if (!/^[A-Za-z_]+$/.test(module)) throw new Error('Geçersiz modül adı')
      if (since !== null && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(since)) throw new Error('Geçersiz filigran')
      const t = module.toLowerCase()
      const out = await call<{ entry_list?: Entry[] }>(endpoint, 'get_entry_list', [
        session, module, since ? `${t}.date_modified >= '${since}'` : '', 'date_modified ASC, id ASC', // SuiteCRM yalnız tablo öneksiz order_by'ı uygular (önekliyi sessizce yok sayar)
        offset, [], [], max, 0, false,
      ])
      return (out.entry_list ?? []).map((e) => ({
        id: e.id,
        fields: Object.fromEntries(Object.entries(e.name_value_list ?? {}).map(([k, v]) => [k, String(v?.value ?? '')])),
      }))
    },
  }
}

// CRM alanları serbest metindir (güvenilmeyen veri): kontrol karakterleri atılır, uzunluk sınırlanır.
const clean = (v: string) => v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120)

// Bekleyen = henüz kabul/ret/kapanış almamış teklifler.
export async function pendingQuotes(limit = 25) {
  const rows = await listEntries(
    'AOS_Quotes',
    "aos_quotes.stage IN ('Draft','Negotiation','Delivered','On Hold')",
    ['number', 'name', 'stage', 'total_amount', 'currency_id', 'expiration', 'billing_account', 'date_entered', 'assigned_user_name'],
    'date_entered DESC',
    Math.min(Math.max(limit, 1), 50)
  )
  return rows.map((r) => ({
    no: clean(r.number), ad: clean(r.name), aşama: clean(r.stage), tutar: clean(r.total_amount), müşteri: clean(r.billing_account),
    geçerlilik: clean(r.expiration), oluşturma: clean(r.date_entered), sorumlu: clean(r.assigned_user_name),
  }))
}

const STATUS_TR: Record<string, string> = { 'Not Started': 'Başlatılmadı', 'In Progress': 'Devam ediyor' }

// month: 'YYYY-MM' (verilmezse İstanbul saatine göre içinde bulunulan ay). Tarih sınırları doğrulanmış sayılardan üretilir.
export async function ybaEndingIn(month?: string) {
  const m = month ?? new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Istanbul' }).slice(0, 7)
  const [y, mo] = m.split('-').map(Number)
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new Error('Ay YYYY-MM biçiminde olmalı')
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate()
  const rows = await listEntries(
    'AOS_Contracts',
    `aos_contracts.end_date BETWEEN '${m}-01' AND '${m}-${String(last).padStart(2, '0')}' AND aos_contracts.status <> 'Iptal_Edildi'`,
    ['name', 'status', 'start_date', 'end_date', 'contract_account', 'total_contract_value', 'assigned_user_name'],
    'end_date ASC',
    50
  )
  return rows.map((r) => ({
    ad: clean(r.name), müşteri: clean(r.contract_account), başlangıç: clean(r.start_date), bitiş: clean(r.end_date),
    durum: STATUS_TR[r.status] ?? clean(r.status), değer: clean(r.total_contract_value), sorumlu: clean(r.assigned_user_name),
  }))
}

// Teklif/fatura okuma (istatistik ve listeleme): verilen yılın tüm kayıtları, yalnız gereken alanlarla. Sorguya yalnız tamsayı yıl girer.
// Teklif yılı = oluşturulma tarihi (İstanbul saati), fatura yılı = fatura tarihi.
// subtotal = KDV hariç, indirim sonrası; total = KDV dahil genel toplam (CRM total_amt indirim öncesi satır toplamıdır, kullanılmaz).
export type DocKind = 'quotes' | 'invoices'
export interface CrmDoc {
  number: string
  name: string
  account: string
  status: string
  subtotal: number
  total: number
  currency: string
  group: string
  lostCauses: string[]
  date: string
  dueDate: string
}

export async function crmDocumentsForYear(kind: DocKind, year: number): Promise<CrmDoc[]> {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new Error('Geçersiz yıl')
  const { endpoint, user, password } = config()
  const login = await call<{ id?: string }>(endpoint, 'login', {
    user_auth: { user_name: user, password: createHash('md5').update(password).digest('hex') },
    application_name: 'dijitalaze',
  })
  if (!login.id) throw new Error('SuiteCRM girişi başarısız (kullanıcı adı/şifre)')
  const session = login.id

  const cur = await call<{ entry_list?: Entry[] }>(endpoint, 'get_entry_list', [
    session, 'Currencies', '', '', 0, ['id', 'iso4217'], [], 50, 0, false,
  ])
  const currencies = new Map<string, string>([['-99', 'EUR']]) // CRM varsayılan para birimi (Yönetim > Yerelleştirme): Euro
  for (const e of cur.entry_list ?? []) currencies.set(e.id, e.name_value_list.iso4217?.value || e.id)

  const quotes = kind === 'quotes'
  const crmModule = quotes ? 'AOS_Quotes' : 'AOS_Invoices'
  const table = quotes ? 'aos_quotes' : 'aos_invoices'
  let query: string
  if (quotes) {
    // CRM tarihleri UTC; İstanbul yılı UTC+3 ile kayar.
    const from = new Date(Date.UTC(year, 0, 1) - 3 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
    const to = new Date(Date.UTC(year + 1, 0, 1) - 3 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
    query = `${table}.date_entered >= '${from}' AND ${table}.date_entered < '${to}'`
  } else {
    query = `${table}.invoice_date >= '${year}-01-01' AND ${table}.invoice_date < '${year + 1}-01-01'`
  }
  const fields = quotes
    ? ['number', 'name', 'billing_account', 'stage', 'subtotal_amount', 'total_amount', 'currency_id', 'product_of_interest_c', 'cause_of_lost_c', 'date_entered', 'expiration']
    : ['number', 'name', 'billing_account', 'status', 'subtotal_amount', 'total_amount', 'currency_id', 'product_of_interest_c', 'invoice_date', 'due_date']

  const rows: CrmDoc[] = []
  const PAGE = 200
  const MAX_ROWS = 10_000
  const deadline = Date.now() + 45_000
  const num = (x: string) => (Number.isFinite(Number(x)) ? Number(x) : 0)
  for (let offset = 0, i = 0; i < 50; i++) {
    if (Date.now() > deadline) throw new Error('CRM sorgusu zaman aşımına uğradı')
    const out = await call<{ entry_list?: Entry[]; next_offset?: number }>(endpoint, 'get_entry_list', [
      session, crmModule, query, `${quotes ? 'date_entered' : 'invoice_date'} ASC, id ASC`, offset, fields, [], PAGE, 0, false,
    ])
    const list = out.entry_list ?? []
    for (const e of list) {
      const v = (k: string) => String(e.name_value_list[k]?.value ?? '')
      rows.push({
        number: clean(v('number')).slice(0, 20),
        name: clean(v('name')).slice(0, 120),
        account: clean(v('billing_account')).slice(0, 120),
        status: clean(v(quotes ? 'stage' : 'status')).slice(0, 40),
        subtotal: num(v('subtotal_amount')),
        total: num(v('total_amount')),
        currency: clean(currencies.get(v('currency_id')) ?? (v('currency_id') || 'EUR')).slice(0, 20),
        group: clean(v('product_of_interest_c')).slice(0, 40),
        lostCauses: v('cause_of_lost_c').split(',').map((c) => clean(c.replace(/\^/g, '')).slice(0, 60)).filter(Boolean).slice(0, 10),
        date: clean(v(quotes ? 'date_entered' : 'invoice_date')).slice(0, 10),
        dueDate: clean(v(quotes ? 'expiration' : 'due_date')).slice(0, 10),
      })
    }
    if (list.length < PAGE || rows.length >= MAX_ROWS) break
    const next = out.next_offset ?? offset + PAGE
    if (next <= offset) break
    offset = next
  }
  return rows
}

const unescapeHtml = (v: string) =>
  v.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

// Son değişen kayıtlar (yeniden eskiye). CRM bu kullanıcıya WHERE'li sorguyu reddettiği için (Access Denied)
// filtreleme burada değil çağıranda yapılır; okuma, sinceMs'den eski kayda ulaşınca durur.
export async function recentCrmRecords(
  module: 'Opportunities' | 'AOS_Quotes' | 'Tasks',
  fields: string[],
  sinceMs: number
): Promise<{ rows: Record<string, string>[]; truncated: boolean }> {
  const reader = await openSession()
  const cutoff = new Date(sinceMs).toISOString().slice(0, 19).replace('T', ' ')
  const all = [...fields, 'date_modified']
  const rows: Record<string, string>[] = []
  const PAGE = 200
  for (let offset = 0; offset < 2000; offset += PAGE) {
    const out = await call<{ entry_list?: Entry[] }>(reader.endpoint, 'get_entry_list', [
      reader.session, module, '', 'date_modified DESC', offset, all, [], PAGE, 0, false,
    ])
    const list = out.entry_list ?? []
    for (const e of list) {
      const row: Record<string, string> = { id: e.id }
      for (const f of all) row[f] = clean(unescapeHtml(String(e.name_value_list[f]?.value ?? '')))
      if (row.date_modified < cutoff) return { rows, truncated: false }
      rows.push(row)
    }
    if (list.length < PAGE) return { rows, truncated: false }
  }
  return { rows, truncated: true }
}
