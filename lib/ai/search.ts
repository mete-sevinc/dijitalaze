// Gemini + Google Arama (grounding). Kaynaksız yanıt kabul edilmez: kaynak yoksa hata.
export interface SearchResult {
  text: string
  sources: { title: string; url: string }[]
  model: string
  inputTokens: number
  outputTokens: number
}

interface Grounded {
  candidates?: {
    content?: { parts?: { text?: string }[] }
    groundingMetadata?: { groundingChunks?: { web?: { uri?: string; title?: string } }[] }
  }[]
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
}

export function parseGrounded(data: Grounded) {
  const c = data.candidates?.[0]
  const text = (c?.content?.parts ?? []).map((p) => p.text ?? '').join('').trim()
  const seen = new Set<string>()
  const sources: SearchResult['sources'] = []
  for (const { web } of c?.groundingMetadata?.groundingChunks ?? []) {
    if (!web?.uri?.startsWith('https://') || seen.has(web.uri)) continue
    seen.add(web.uri)
    sources.push({ title: (web.title ?? 'kaynak').slice(0, 120), url: web.uri })
  }
  return { text, sources: sources.slice(0, 12) }
}

export async function groundedSearch(system: string, query: string): Promise<SearchResult> {
  const key = process.env.GOOGLE_GENERATIVE_AI_API_KEY
  if (!key) throw new Error('GOOGLE_GENERATIVE_AI_API_KEY tanımlı değil')
  let last = 'Arama yanıt vermedi'
  for (const model of ['gemini-flash-latest', 'gemini-flash-lite-latest']) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: query }] }],
        tools: [{ google_search: {} }],
        generationConfig: { maxOutputTokens: 2500 },
      }),
      signal: AbortSignal.timeout(25_000),
    }).catch(() => null)
    if (!res) {
      last = `Arama zaman aşımı (${model})`
      continue
    }
    if (!res.ok) {
      last = `Google arama kullanılamadı (${res.status}, ${model})`
      continue
    }
    const data = (await res.json()) as Grounded
    const out = parseGrounded(data)
    if (!out.text || !out.sources.length) {
      last = `Arama kaynak döndürmedi (${model})`
      continue
    }
    return {
      ...out,
      model,
      inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
    }
  }
  throw new Error(last)
}
