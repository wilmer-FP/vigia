import type { FeatureCollection, Polygon, MultiPolygon } from 'geojson'

export type Level = 'bajo' | 'medio' | 'alto'

export interface Factor {
  factor: string
  value?: string
  contribution: number
}

export interface CellProperties {
  cell_id: string
  barrio_id: string
  susceptibility_level: Level
  model_level: Level
  risk_level: Level
  reported_event: boolean
  raised_by_report: boolean
}

export type ReportResult = 'confirmado' | 'no_prevista' | 'reportado' | 'sin_evento' | 'dudosa'
export type ReportLabel = 'derrumbe' | 'inundacion' | 'incendio' | 'ninguno'
export type EventLabel = Exclude<ReportLabel, 'ninguno'>
export type Trust = 'confiable' | 'sospechoso'

export interface Report {
  id: number
  created_at: string
  barrio_id: string
  barrio: string
  cell_id: string
  label: ReportLabel
  confidence: number
  severity: 'leve' | 'grave' | null
  predicted_level: Level
  result: ReportResult
  source: string
  photo_url: string
}

export interface AppConfig {
  bot_username: string | null
  bot_url: string | null
  web_reports_enabled: boolean
  min_confidence: number
}

export interface BarrioProperties {
  barrio_id: string
  name: string
  evidence: string
  seed_source: string
  cells: number
}

export interface ShortForecast {
  current_mm: number | null
  current_interval_minutes: number | null
  next_24h_mm: number | null
  peak_hour_mm: number | null
  max_hour_probability: number | null
}

export interface RiskResponse {
  today: string
  rain_source: 'open-meteo' | 'snapshot'
  rain_fetched_at: string
  extra_rain_mm: number
  month_rain_mm: number | null
  weather_24h?: ShortForecast | null
  simulated_now_mm?: number
  rain: Record<string, number>
  trigger: { index: number; level: Level; factors: Factor[]; rainfall_drives_level?: boolean }
  summary: Record<string, Record<Level, number>>
  cells: FeatureCollection<Polygon, CellProperties>
}

export interface Explanation {
  cell_id: string
  barrio: string
  risk_level: Level
  model_level: Level
  reported_event: boolean
  raised_by_report: boolean
  susceptibility_level: Level
  trigger_level: Level
  slope_deg: number
  elevation_m: number
  terrain_factors: Factor[]
  rain_factors: Factor[]
  explanation: string
}

export interface Scenario {
  extraRainMm: number
  simulatedNowMm?: number
  monthRainMm: number | null
}

export type Barrios = FeatureCollection<Polygon | MultiPolygon, BarrioProperties>

function scenarioParams({ extraRainMm, monthRainMm, simulatedNowMm }: Scenario): string {
  const params = new URLSearchParams({ extra_rain_mm: String(extraRainMm) })
  if (simulatedNowMm) params.set('simulated_now_mm', String(simulatedNowMm))
  if (monthRainMm !== null) params.set('month_rain_mm', String(monthRainMm))
  return params.toString()
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal })
  if (!response.ok) {
    const detail = await response.text()
    throw new Error(`Error ${response.status}: ${detail}`)
  }
  return (await response.json()) as T
}

export const fetchBarrios = (signal?: AbortSignal) => getJson<Barrios>('/api/barrios', signal)

export const fetchRisk = (scenario: Scenario, signal?: AbortSignal) =>
  getJson<RiskResponse>(`/api/risk?${scenarioParams(scenario)}`, signal)

export const fetchExplanation = (cellId: string, scenario: Scenario, signal?: AbortSignal) =>
  getJson<Explanation>(
    `/api/cells/${encodeURIComponent(cellId)}/explanation?${scenarioParams(scenario)}`,
    signal,
  )

export const fetchConfig = (signal?: AbortSignal) => getJson<AppConfig>('/api/config', signal)

export async function fetchScenario(signal?: AbortSignal): Promise<Scenario> {
  const body = await getJson<{ extra_rain_mm: number; month_rain_mm: number | null }>(
    '/api/scenario',
    signal,
  )
  return { extraRainMm: body.extra_rain_mm, monthRainMm: body.month_rain_mm }
}

export const fetchReports = (sinceId: number, signal?: AbortSignal) =>
  getJson<{ reports: Report[]; latest_id: number }>(`/api/reports?since_id=${sinceId}`, signal)

export interface ReportReply { message: string; report: Report }

export async function postReport(photo: File, barrioId: string, location?: { lat: number; lon: number }): Promise<ReportReply> {
  const form = new FormData()
  form.set('photo', photo)
  if (location) {
    form.set('lat', String(location.lat))
    form.set('lon', String(location.lon))
  } else form.set('barrio_id', barrioId)
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), 120000)
  try {
    const response = await fetch('/api/reports', { method: 'POST', body: form, signal: controller.signal })
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { detail?: unknown } | null
      throw new Error(typeof body?.detail === 'string' ? body.detail : 'No se pudo enviar el reporte. Intenta de nuevo.')
    }
    return await response.json() as ReportReply
  } finally { window.clearTimeout(timeout) }
}

export interface AdminReport extends Report {
  lat: number | null
  lon: number | null
  scenario_extra_rain_mm: number
  scenario_month_rain_mm: number | null
  scores: Partial<Record<ReportLabel, number>>
  trust: Trust
  suspicion_reason: string | null
  note: string
  note_updated_at: string | null
}

export const MAX_NOTE_LENGTH = 1000

export interface AdminReportList {
  reports: AdminReport[]
  counts: { total: number; confiable: number; sospechoso: number }
}

/** The token was missing, wrong, or the panel is not configured: the user must sign in again. */
export class AdminAccessError extends Error {}

async function adminFetch(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  })
  if (response.status === 401 || response.status === 503 || response.status === 429) {
    const body = (await response.json().catch(() => ({}))) as { detail?: string }
    throw new AdminAccessError(body.detail ?? `Error ${response.status}`)
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { detail?: string }
    throw new Error(body.detail ?? `Error ${response.status}`)
  }
  return response
}

export async function checkAdminSession(token: string): Promise<void> {
  await adminFetch(token, '/api/admin/session')
}

export async function fetchAdminReports(token: string, signal?: AbortSignal): Promise<AdminReportList> {
  return (await (await adminFetch(token, '/api/admin/reports', { signal })).json()) as AdminReportList
}

export async function fetchAdminPhoto(token: string, photoUrl: string): Promise<Blob> {
  return (await adminFetch(token, photoUrl)).blob()
}

export async function putAdminScenario(
  token: string,
  { extraRainMm, monthRainMm }: Scenario,
): Promise<void> {
  await adminFetch(token, '/api/admin/scenario', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ extra_rain_mm: extraRainMm, month_rain_mm: monthRainMm }),
  })
}

export async function putAdminNote(token: string, id: number, note: string): Promise<AdminReport> {
  const response = await adminFetch(token, `/api/admin/reports/${id}/note`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note }),
  })
  return (await response.json()) as AdminReport
}

export async function deleteAdminReport(token: string, id: number): Promise<void> {
  await adminFetch(token, `/api/admin/reports/${id}`, { method: 'DELETE' })
}
