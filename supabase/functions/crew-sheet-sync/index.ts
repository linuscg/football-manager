// ─── Crew tracker Google Sheet sync ───────────────────────────────────────────
//
// Reads the production's crew-tracker Google Sheet server-side using a Google
// service account (the sheet stays private — it is shared with the service
// account's email like with any person) and returns the raw grid in two
// renders:
//   values   — UNFORMATTED_VALUE (dates arrive as serial numbers)
//   formulas — FORMULA (lets the client treat calculated cells as non-overrides)
// The client parses it with the same template logic as the Excel upload and
// shows the same diff-approval modal.
//
// Secrets:
//   GOOGLE_SA_KEY — the service account's full JSON key file
//
// Caller must be owner/admin of the production (or the app owner), matching
// send-invite: the sheet holds rates, which plain members may be denied.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

const b64url = (buf: ArrayBuffer | string) => {
  const bytes = typeof buf === 'string' ? new TextEncoder().encode(buf) : new Uint8Array(buf)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

// RS256-signed JWT for Google's OAuth2 service-account flow.
async function googleAccessToken(saEmail: string, privateKeyPem: string): Promise<string> {
  const pem = privateKeyPem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s/g, '')
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0))
  const key = await crypto.subtle.importKey(
    'pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  )
  const now = Math.floor(Date.now() / 1000)
  const header  = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = b64url(JSON.stringify({
    iss:   saEmail,
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud:   'https://oauth2.googleapis.com/token',
    iat:   now,
    exp:   now + 3600,
  }))
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${header}.${payload}`))
  const jwt = `${header}.${payload}.${b64url(sig)}`

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion:  jwt,
    }),
  })
  if (!res.ok) throw new Error(`Google token exchange failed (${res.status}): ${await res.text()}`)
  const data = await res.json()
  if (!data.access_token) throw new Error('Google token exchange returned no access token')
  return data.access_token
}

// Accepts a full Google Sheets URL or a bare spreadsheet id.
function extractSheetId(input: string): string | null {
  const s = String(input ?? '').trim()
  const m = s.match(/\/d\/([a-zA-Z0-9_-]{20,})/)
  if (m) return m[1]
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s
  return null
}

// ─── Template parsing (mirror of src/lib/crewXlsxImport.js, Deno port) ───────
// Used by the auto-sync sweep, which must parse server-side.

type Cell = { v: unknown; f?: string } | undefined

const sv = (c: Cell) => {
  if (!c || c.v === undefined || c.v === null) return ''
  if (typeof c.v === 'boolean') return c.v ? 'TRUE' : 'FALSE'
  return String(c.v).trim()
}
const nv = (c: Cell) => {
  if (!c || c.v === undefined || c.v === null) return null
  if (typeof c.v === 'number') return Number.isFinite(c.v) ? c.v : null
  if (typeof c.v === 'string') {
    const cleaned = c.v.replace(/[£$€,\s]/g, '')
    if (!cleaned) return null
    const n = Number(cleaned)
    return Number.isFinite(n) ? n : null
  }
  return null
}
const ov = (c: Cell) => (!c || c.f ? null : (typeof c.v === 'number' && Number.isFinite(c.v) ? c.v : null))
const dv = (c: Cell) => {
  if (!c || c.v === undefined || c.v === null) return ''
  const v = c.v
  if (typeof v === 'number') {
    if (v > 32000 && v < 75000) {
      const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000)
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
    }
    return ''
  }
  if (typeof v === 'string') {
    const s = v.trim()
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/)
    if (m) return s
    m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/)
    if (m) {
      let y = Number(m[3]); if (m[3].length <= 2) y += 2000
      return `${y}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[1])).padStart(2, '0')}`
    }
  }
  return ''
}

const SHEET_MATCHERS: Array<[string, (h: string) => boolean]> = [
  ['name',            h => h === 'name'],
  ['role',            h => h === 'role'],
  ['email',           h => h === 'email'],
  ['phone',           h => h === 'number' || h === 'phone'],
  ['agent',           h => h === 'agent'],
  ['weeklyRate',      h => h === 'weekly rate'],
  ['sixthOverride',   h => h === '6th day rate'],
  ['seventhOverride', h => h === '7th day rate'],
  ['otOverride',      h => h === 'ot rate'],
  ['boxPw',           h => h.startsWith('box')],
  ['carAllowance',    h => h === 'car' || h === 'car allowance'],
  ['taxStatus',       h => h === 'tax status' || h === 'tax'],
  ['startDate',       h => h === 'start date' || h === 'start'],
  ['endDate',         h => h === 'end date' || h === 'end'],
  ['dealMemoEmailed', h => h === 'email deal memo'],
  ['dealMemoDrafted', h => h === 'deal memo drafted'],
  ['dealMemoSent',    h => (h.includes('docusign') && h.includes('sent')) || h === 'deal memo sent'],
  ['dealMemoExecuted', h => h.includes('executed')],
  ['payrollForwarded', h => h.includes('forwarded to payroll')],
  ['teamEngine',      h => h === 'team engine'],
  ['shootCrew',       h => h === 'shoot crew'],
  ['rtwCheck',        h => h === 'rtw check' || h === 'rtw'],
]

// ─── Day columns (M T W Th F Sa Su …) → ISO dates ───────────────────────────
// The tracker has one column per day after End Date: weekday letters on the
// header row, day-of-month numbers on a row near it, month names above. An "X"
// (any non-empty, non-"n/a" mark) in a person's row = booked that day.
const WEEKDAY_LABELS: Record<string, number> = { m: 1, mon: 1, t: 2, tu: 2, tue: 2, w: 3, wed: 3, th: 4, thu: 4, f: 5, fri: 5, sa: 6, sat: 6, su: 0, sun: 0 }
const MONTH_NAMES = ['january','february','march','april','may','june','july','august','september','october','november','december']

// deno-lint-ignore no-explicit-any
function dayColumnDates(values: any[][], headerRow: number): Map<number, string> {
  const out = new Map<number, string>()
  const head = values[headerRow] ?? []
  const wkCols: number[] = []
  head.forEach((v, c) => { if (String(v ?? '').trim().toLowerCase() in WEEKDAY_LABELS) wkCols.push(c) })
  if (wkCols.length < 7) return out
  // Row holding day-of-month numbers for those columns
  let numRow = -1
  for (let r = 0; r <= Math.min(values.length - 1, headerRow + 3); r++) {
    if (r === headerRow) continue
    const ok = wkCols.filter(c => { const n = Number(values[r]?.[c]); return Number.isInteger(n) && n >= 1 && n <= 31 }).length
    if (ok >= wkCols.length * 0.7) { numRow = r; break }
  }
  if (numRow < 0) return out
  const monthAt = (c: number) => {
    for (let r = 0; r < headerRow; r++) {
      const i = MONTH_NAMES.indexOf(String(values[r]?.[c] ?? '').trim().toLowerCase())
      if (i >= 0) return i
    }
    return -1
  }
  // Year: the one (around now) where the first column's date falls on its weekday letter
  const first = wkCols[0]
  let month = monthAt(first)
  if (month < 0) return out
  const firstDay = Number(values[numRow][first])
  const wantDow = WEEKDAY_LABELS[String(head[first]).trim().toLowerCase()]
  const nowY = new Date().getUTCFullYear()
  let year = [nowY, nowY - 1, nowY + 1].find(y => new Date(Date.UTC(y, month, firstDay)).getUTCDay() === wantDow) ?? nowY
  let prevDay = 0
  for (const c of wkCols) {
    const day = Number(values[numRow]?.[c])
    if (!Number.isInteger(day) || day < 1 || day > 31) continue
    const m = monthAt(c)
    if (m >= 0 && m !== month) { if (m < month) year++; month = m }
    else if (day < prevDay) { month++; if (month > 11) { month = 0; year++ } }
    prevDay = day
    out.set(c, `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
  }
  return out
}

// ─── Sheet sections (mirror of src/lib/crewXlsxImport.js) ────────────────────
// cast / stand-ins / stunt performers → full-time departments → DAILY CREW
// (Additional tab) → VENDOR CREW (Vendor tab). Cast + stand-in rows are
// skipped; stunt performers go on the Additional tab.
const SECTION_MARKERS: Array<[RegExp, string]> = [
  [/^(daily|additional)\s+crew$|^dailies$/i, 'additional'],
  [/^vendor\s+crew$|^vendors?$/i, 'vendor'],
  [/^(full[\s-]?time|contract|weekly)\s+crew$/i, 'fulltime'],
  // People who have left → the Finished tab.
  [/^(finished|wrapped|former)(\s+crew)?$/i, 'finished'],
]
// A heading that stays a heading even when its row carries stray details
// (the CAST row has "c/o Production" in the Email column).
const HEADING_NAME_RE = /^(cast|stand[\s-]*ins?|doubles)$/i
const SKIP_DEPT_RE = /^cast\b|stand[\s-]*ins?\b|^doubles\b/i
const STUNT_PERF_RE = /stunt\s+perf/i
// Department headings sit in column A on most rows (merged across), in the
// Name column on others, and occasionally slip into Role ("SET DEC DAILIES").
// Column A also holds deal-memo statuses, which must not read as headings.
const STATUS_RE = /^(true|false|yes|no|y|n|x|o|n\/?a|tbc|us|uk|buy[\s-]*out|abtl.*|need .*|\?+)$/i
function deptHeading(text: (c: number) => string, nameCol: number, roleCol: number): string | null {
  const filled: number[] = []
  for (let c = 0; c <= Math.max(nameCol, roleCol); c++) if (text(c)) filled.push(c)
  if (filled.length !== 1) return null
  const c = filled[0], t = text(c)
  if (STATUS_RE.test(t) || !/[a-z]/i.test(t)) return null
  if (c < nameCol) return t
  if (c === roleCol) return /\bdailies$/i.test(t) ? t : null
  return null   // Name column: handled by the caller (may be a person)
}

// ─── Day marks ───────────────────────────────────────────────────────────────
//   X = working + catering      O = working, no catering
//   cell background green / white → booked;  strong orange → on hold (TBD)
//   "?" marks → on hold.  "n/a" / blank → nothing.
// The weekend columns' pale orange (#F9CB9C) is NOT the TBD orange (#FF9900),
// so only saturated, mid-lightness oranges count as holds.
function hexToHsl(hex: string | null) {
  if (!hex) return null
  const n = parseInt(hex.slice(1), 16)
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === r ? ((g - b) / d + (g < b ? 6 : 0)) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return { h: h * 60, s, l }
}
const isTbdOrange = (hex: string | null) => {
  const c = hexToHsl(hex)
  return !!c && c.h >= 18 && c.h <= 45 && c.s >= 0.6 && c.l <= 0.7
}
const FULLTIME_DAYS_FROM_SHEET = false
type Mark = { status: 'booked' | 'hold'; catering: boolean }
function markOf(text: string, hex: string | null): Mark | null {
  const t = text.trim().toUpperCase()
  if (!t || /^N\/?A$/.test(t)) return null
  const hold = isTbdOrange(hex) || /^\?+$/.test(t)
  return { status: hold ? 'hold' : 'booked', catering: t !== 'O' }
}

// deno-lint-ignore no-explicit-any
function findHeader(values: any[][], formulas: any[][]) {
  const cell = (r: number, c: number): Cell => {
    const v = values?.[r]?.[c]
    if (v === undefined || v === null || v === '') return undefined
    const f = formulas?.[r]?.[c]
    return { v, f: typeof f === 'string' && f.startsWith('=') ? f : undefined }
  }
  const lastRow = (values?.length ?? 0) - 1
  const lastCol = Math.max(0, ...(values ?? []).map(r => r?.length ?? 0)) - 1
  let headerRow = -1
  const col: Record<string, number> = {}
  for (let r = 0; r <= Math.min(lastRow, 9); r++) {
    const labels: string[] = []
    for (let c = 0; c <= lastCol; c++) labels[c] = sv(cell(r, c)).toLowerCase().replace(/\?+$/, '').trim()
    if (!labels.includes('name') || !labels.includes('role') || !labels.includes('weekly rate')) continue
    headerRow = r
    for (const [key, match] of SHEET_MATCHERS) {
      const idx = labels.findIndex(h => h && match(h))
      if (idx >= 0) col[key] = idx
    }
    break
  }
  return { cell, lastRow, headerRow, col }
}

// colours[r][c] = background hex of the day cell (null when not fetched)
// deno-lint-ignore no-explicit-any
function parsePeople(values: any[][], formulas: any[][], colours?: (string | null)[][]): any[] {
  const { cell, lastRow, headerRow, col } = findHeader(values, formulas)
  if (headerRow < 0) return []

  const at = (r: number, k: string): Cell => (col[k] === undefined ? undefined : cell(r, col[k]))
  const dayCols = dayColumnDates(values, headerRow)
  const dayDates = [...dayCols.values()].sort()
  const people = []
  let department = ''
  let section = 'fulltime'
  let skipDept = false, stuntPerf = false, castDept = false
  for (let r = headerRow + 1; r <= lastRow; r++) {
    // Section marker ("DAILY CREW", "VENDOR CREW") in any column up to Name
    if (!sv(at(r, 'role'))) {
      let marker: string | null = null
      for (let c = 0; c <= (col.name ?? 0) && !marker; c++) {
        const t = sv(cell(r, c))
        if (t) for (const [re, sec] of SECTION_MARKERS) if (re.test(t)) { marker = sec; break }
      }
      if (marker) { section = marker; department = ''; skipDept = false; stuntPerf = false; castDept = false; continue }
    }
    const setDept = (d: string) => {
      department = d
      // Cast go on their own tab; stand-ins / doubles headings are still skipped
      castDept = section === 'fulltime' && /^cast$/i.test(d)
      skipDept = section === 'fulltime' && !castDept && SKIP_DEPT_RE.test(d)
      stuntPerf = section === 'fulltime' && STUNT_PERF_RE.test(d)
    }
    const heading = deptHeading(c => sv(cell(r, c)), col.name ?? 0, col.role ?? 0)
    if (heading) { setDept(heading); continue }
    const name = sv(at(r, 'name'))
    if (!name) continue
    const role = sv(at(r, 'role'))
    // Role empty → department header, unless the row carries person details
    // (agent / contact / shoot-crew flag / dates) — mirrors crewXlsxImport.js
    const hasPersonData = ['email', 'phone', 'agent', 'shootCrew', 'rtwCheck', 'startDate', 'endDate']
      .some(k => { const v = sv(at(r, k)); return v && !/^n\/?a$/i.test(v) })
    if (!role && (!hasPersonData || HEADING_NAME_RE.test(name))) {
      setDept(name)
      continue
    }
    if (skipDept) continue
    const marks: Record<string, Mark> = {}
    for (const [c, d] of dayCols) {
      const m = markOf(sv(cell(r, c)), colours?.[r]?.[c] ?? null)
      if (m) marks[d] = m
    }
    people.push({
      name, role, department, row: r,
      crewClass: castDept ? 'cast' : section === 'finished' ? 'finished' : section === 'fulltime' && !stuntPerf ? 'fulltime' : 'additional',
      vendor: section === 'vendor',
      email: sv(at(r, 'email')), phone: sv(at(r, 'phone')), agent: sv(at(r, 'agent')),
      weeklyRate: nv(at(r, 'weeklyRate')),
      sixthOverride: ov(at(r, 'sixthOverride')), seventhOverride: ov(at(r, 'seventhOverride')), otOverride: ov(at(r, 'otOverride')),
      boxPw: nv(at(r, 'boxPw')), carAllowance: nv(at(r, 'carAllowance')),
      taxStatus: sv(at(r, 'taxStatus')), startDate: dv(at(r, 'startDate')), endDate: dv(at(r, 'endDate')),
      dealMemoEmailed: sv(at(r, 'dealMemoEmailed')), dealMemoDrafted: sv(at(r, 'dealMemoDrafted')),
      dealMemoSent: sv(at(r, 'dealMemoSent')), dealMemoExecuted: sv(at(r, 'dealMemoExecuted')),
      payrollForwarded: sv(at(r, 'payrollForwarded')), teamEngine: sv(at(r, 'teamEngine')),
      shootCrew: sv(at(r, 'shootCrew')), rtwCheck: sv(at(r, 'rtwCheck')),
      marks,
      dayDates,
      dayWindow: dayDates.length ? [dayDates[0], dayDates[dayDates.length - 1]] : null,
    })
  }
  return people
}

const colA1 = (n: number) => { let s2 = ''; n += 1; while (n > 0) { const r2 = (n - 1) % 26; s2 = String.fromCharCode(65 + r2) + s2; n = Math.floor((n - 1) / 26) } return s2 }

// Fetch the sheet: values + formulas, then the day-column block's background
// colours (only that block — the rest of the grid's formatting isn't needed).
// deno-lint-ignore no-explicit-any
async function readSheet(sheetId: string, token: string): Promise<{ values: any[][]; formulas: any[][]; colours: (string | null)[][] }> {
  const range = 'A1:ZZ3000'
  const grab = async (render: string) => {
    const res = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(range)}?valueRenderOption=${render}&dateTimeRenderOption=SERIAL_NUMBER`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (res.status === 403) throw new Error('Google says access denied — share the sheet with the service account email (Viewer is enough).')
    if (res.status === 404) throw new Error('Sheet not found — check the saved link.')
    if (!res.ok) throw new Error(`Sheets API ${res.status}: ${await res.text()}`)
    return (await res.json()).values ?? []
  }
  const [values, formulas] = await Promise.all([grab('UNFORMATTED_VALUE'), grab('FORMULA')])
  const colours: (string | null)[][] = []
  const { headerRow } = findHeader(values, formulas)
  if (headerRow >= 0) {
    const dayCols = [...dayColumnDates(values, headerRow).keys()]
    if (dayCols.length) {
      const c0 = Math.min(...dayCols), c1 = Math.max(...dayCols)
      const r0 = headerRow + 1, r1 = values.length - 1
      const a1 = `${colA1(c0)}${r0 + 1}:${colA1(c1)}${r1 + 1}`
      const res = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?ranges=${encodeURIComponent(a1)}&fields=${encodeURIComponent('sheets.data.rowData.values.effectiveFormat.backgroundColor')}`,
        { headers: { Authorization: `Bearer ${token}` } },
      )
      if (res.ok) {
        const data = await res.json()
        const rows = data.sheets?.[0]?.data?.[0]?.rowData ?? []
        // deno-lint-ignore no-explicit-any
        rows.forEach((row: any, i: number) => {
          const out: (string | null)[] = []
          // deno-lint-ignore no-explicit-any
          ;(row.values ?? []).forEach((v: any, j: number) => {
            const bg = v?.effectiveFormat?.backgroundColor
            out[c0 + j] = bg ? '#' + ['red', 'green', 'blue'].map(k => Math.round((bg[k] ?? 0) * 255).toString(16).padStart(2, '0')).join('') : null
          })
          colours[r0 + i] = out
        })
      } else {
        console.error('[crew-sheet-sync] colour fetch failed', res.status)
      }
    }
  }
  return { values, formulas, colours }
}

// person field → resources column (text/date fields; empty sheet value never overwrites)
const RES_TEXT_COLS: Array<[string, string]> = [
  ['role', 'role'], ['department', 'department'], ['email', 'contact_email'],
  ['phone', 'contact_phone'], ['agent', 'agent'], ['taxStatus', 'tax_status'],
  ['dealMemoEmailed', 'deal_memo_emailed'], ['dealMemoDrafted', 'deal_memo_drafted'],
  ['dealMemoSent', 'deal_memo_sent'], ['dealMemoExecuted', 'deal_memo_executed'],
  ['payrollForwarded', 'payroll_forwarded'], ['teamEngine', 'team_engine'],
  ['shootCrew', 'shoot_crew'], ['rtwCheck', 'rtw_check'],
]
const RES_DATE_COLS: Array<[string, string]> = [['startDate', 'hire_start_date'], ['endDate', 'hire_end_date']]
const RATE_NUM_COLS: Array<[string, string]> = [
  ['sixthOverride', 'sixth_day_rate'], ['seventhOverride', 'seventh_day_rate'],
  ['otOverride', 'ot_rate'], ['boxPw', 'box_pw'], ['carAllowance', 'car_allowance'],
]

// ─── One production: sheet → FM ──────────────────────────────────────────────
// Fields (text/dates/rates): written onto rows flagged sheet_synced, matched by
// name; empty sheet cells never overwrite app data.
// Tab (Full-Time / Additional / Vendor): follows the sheet section, for
// synced and pending rows.
// New people: auto-added as PENDING rows (amber "Allow sync").
// Days: each day column's mark → a booking (X booked+catering, O booked
// without catering, orange → hold). For sheet-linked rows (synced or
// pending) of every tab, within the sheet's date window. On SYNCED rows the
// sheet is authoritative: an unmarked day's booking is removed (except
// Unavailable and per-unit day bookings). On pending rows only days the sync
// itself created are removed.
// dryRun → nothing is written; the plan is returned for review.
// deno-lint-ignore no-explicit-any
async function syncProduction(adminC: any, prod: { id: string; crew_sheet_url: string }, token: string, dryRun: boolean) {
  // Accents and spacing are ignored, so "André" and "Andre" are one person
  const norm = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase()
  const sheetId = extractSheetId(prod.crew_sheet_url ?? '')
  if (!sheetId) return { production: prod.id, skipped: 'no sheet' }

  const { data: allCrew, error: resErr } = await adminC
    .from('resources')
    .select('id, name, sheet_synced, sheet_pending, crew_class, is_vendor_crew, role, department, contact_email, contact_phone, agent, tax_status, hire_start_date, hire_end_date, deal_memo_emailed, deal_memo_drafted, deal_memo_sent, deal_memo_executed, payroll_forwarded, team_engine, shoot_crew, rtw_check, resource_rates(cost_amount, cost_type, sixth_day_rate, seventh_day_rate, ot_rate, box_pw, car_allowance)')
    .eq('production_id', prod.id).eq('type', 'crew')
  if (resErr) return { production: prod.id, error: resErr.message }
  const synced = (allCrew ?? []).filter((r: { sheet_synced: boolean }) => r.sheet_synced)
  if (!synced.length && !dryRun) return { production: prod.id, skipped: 'no synced rows' }

  const { values, formulas, colours } = await readSheet(sheetId, token)
  const people = parsePeople(values, formulas, colours)

  // Duplicate names on either side are skipped (never write onto the wrong person)
  const counts = new Map<string, number>()
  for (const p of people) counts.set(norm(p.name), (counts.get(norm(p.name)) ?? 0) + 1)
  const byName = new Map()
  for (const p of people) if (counts.get(norm(p.name)) === 1) byName.set(norm(p.name), p)
  const dupSheet = [...counts].filter(([, n]) => n > 1).map(([k]) => people.find(p => norm(p.name) === k)?.name)
  const crewCount = new Map<string, number>()
  for (const r of allCrew ?? []) crewCount.set(norm(r.name), (crewCount.get(norm(r.name)) ?? 0) + 1)

  const plan = {
    production: prod.id,
    sheetPeople: people.length,
    fieldUpdates: [] as unknown[], tabChanges: [] as unknown[], added: [] as unknown[], renamed: [] as unknown[],
    bookings: [] as unknown[], duplicateNamesInSheet: dupSheet,
    duplicateNamesInFM: [...crewCount].filter(([k, n]) => n > 1 && byName.has(k)).map(([k]) => byName.get(k).name),
    inFMNotInSheet: (allCrew ?? []).filter((r: { name: string; sheet_synced: boolean }) => !counts.has(norm(r.name))).map((r: { name: string; sheet_synced: boolean; crew_class: string }) => ({ name: r.name, synced: r.sheet_synced, tab: r.crew_class })),
    errors: [] as unknown[],
  }
  // Layout guard: if most sheet-linked people can't be found, the sheet's
  // layout has changed and this parse can't be trusted. Write nothing.
  const missing = synced.filter((r: { name: string }) => !counts.has(norm(r.name))).length
  if (synced.length >= 5 && missing > synced.length * 0.25) {
    plan.errors.push({ layout: `Only found ${synced.length - missing} of ${synced.length} sheet-linked people. The sheet layout may have changed, so nothing was synced.` })
    if (!dryRun) { console.error('[crew-sheet-sync] layout guard', prod.id, missing, synced.length); return plan }
  }
  const tabOf = (cls: string, vendor: boolean) => cls === 'fulltime' || cls === 'finished' || cls === 'cast' ? cls : vendor ? 'vendor' : 'additional'

  // ── Renames ──
  // A name corrected on the sheet ("Toby Robinson" → "Toby Robson") must not
  // create a second person. A sheet name FM doesn't have is matched to the one
  // sheet-linked FM row that has dropped off the sheet and shares its email,
  // or (same department) has a near-identical name. That row is renamed.
  {
    const emailOf = (v: unknown) => { const e = String(v ?? '').trim().toLowerCase(); return e.includes('@') ? e.split(/\s/)[0] : '' }
    const lev = (a: string, b: string) => {
      const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
      for (let j = 1; j <= b.length; j++) d[0][j] = j
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
      return d[a.length][b.length]
    }
    const close = (a: string, b: string) => a.startsWith(b + ' ') || b.startsWith(a + ' ') || (Math.min(a.length, b.length) >= 6 && lev(a, b) <= 2)
    // deno-lint-ignore no-explicit-any
    const orphans = (allCrew ?? []).filter((r: any) => (r.sheet_synced || r.sheet_pending) && !counts.has(norm(r.name)) && crewCount.get(norm(r.name)) === 1)
    const claimed = new Set<string>()
    for (const [key, p] of byName) {
      if (crewCount.has(key)) continue
      const pe = emailOf(p.email), pd = norm(p.department)
      // deno-lint-ignore no-explicit-any
      const free = orphans.filter((r: any) => !claimed.has(r.id))
      // deno-lint-ignore no-explicit-any
      let hits = pe ? free.filter((r: any) => emailOf(r.contact_email) === pe) : []
      // deno-lint-ignore no-explicit-any
      if (!hits.length) hits = free.filter((r: any) => norm(r.department) === pd && close(norm(r.name), key))
      if (hits.length !== 1) continue
      const r = hits[0]
      claimed.add(r.id)
      plan.renamed.push({ from: r.name, to: p.name })
      if (!dryRun) {
        const { error } = await adminC.from('resources').update({ name: p.name }).eq('id', r.id)
        if (error) { plan.errors.push({ rename: r.name, error: error.message }); continue }
      }
      crewCount.delete(norm(r.name))
      r.name = p.name
      crewCount.set(key, 1)
    }
  }

  // ── Fields + tab on synced rows; tab on pending rows ──
  for (const r of allCrew ?? []) {
    if (!r.sheet_synced && !r.sheet_pending) continue
    if (crewCount.get(norm(r.name)) !== 1) continue
    const p = byName.get(norm(r.name))
    if (!p) continue
    // deno-lint-ignore no-explicit-any
    const rec: Record<string, any> = {}
    // deno-lint-ignore no-explicit-any
    const rrec: Record<string, any> = {}
    if (r.sheet_synced) {
      for (const [k, c] of RES_TEXT_COLS) {
        const v = String(p[k] ?? '').trim()
        if (v && v !== String((r as Record<string, unknown>)[c] ?? '').trim()) rec[c] = v
      }
      for (const [k, c] of RES_DATE_COLS) {
        const v = p[k]
        if (v && v !== ((r as Record<string, unknown>)[c] ?? '')) rec[c] = v
      }
      // deno-lint-ignore no-explicit-any
      const rates: any = (r as any).resource_rates ?? {}
      if (p.weeklyRate != null) {
        const cur = rates.cost_amount == null || rates.cost_amount === '' ? null : Number(rates.cost_amount)
        if (cur !== p.weeklyRate) rrec.cost_amount = p.weeklyRate
        if ((rates.cost_type ?? '') !== 'weekly' && (cur !== p.weeklyRate || rates.cost_type !== 'weekly')) rrec.cost_type = 'weekly'
      }
      for (const [k, c] of RATE_NUM_COLS) {
        const v = p[k]
        if (v == null) continue
        const cur = rates[c] == null || rates[c] === '' ? null : Number(rates[c])
        if (cur !== v) rrec[c] = v
      }
    }
    // Pending rows were filed by the sync itself, so keep their department right
    else if (p.department && p.department !== (r.department ?? '')) rec.department = p.department
    const want = tabOf(p.crewClass, p.vendor), have = tabOf(r.crew_class ?? 'additional', !!r.is_vendor_crew)
    if (want !== have) {
      rec.crew_class = p.crewClass
      rec.is_vendor_crew = p.vendor
      plan.tabChanges.push({ name: r.name, from: have, to: want })
    }
    const fieldKeys = Object.keys(rec).filter(k => k !== 'crew_class' && k !== 'is_vendor_crew')
    if (fieldKeys.length || Object.keys(rrec).length) plan.fieldUpdates.push({ name: r.name, fields: [...fieldKeys.map(k => `${k}: ${(r as Record<string, unknown>)[k] ?? ''} → ${rec[k]}`), ...Object.keys(rrec).map(k => `rate:${k}`)] })
    if (dryRun) continue
    if (Object.keys(rec).length) {
      const { error } = await adminC.from('resources').update(rec).eq('id', r.id)
      if (error) { plan.errors.push({ name: r.name, error: error.message }); continue }
    }
    if (Object.keys(rrec).length) {
      const { error } = await adminC.from('resource_rates').upsert({ resource_id: r.id, production_id: prod.id, ...rrec }, { onConflict: 'resource_id' })
      if (error) plan.errors.push({ name: r.name, error: error.message })
    }
  }

  // ── New people → pending rows on their sheet tab ──
  const newIds = new Map<string, string>()
  let addSeq = 0
  for (const [key, p] of byName) {
    if (crewCount.has(key)) continue
    plan.added.push({ name: p.name, tab: tabOf(p.crewClass, p.vendor), department: p.department })
    if (dryRun) continue
    const id = crypto.randomUUID()
    const { error: insErr } = await adminC.from('resources').insert({
      id, production_id: prod.id, type: 'crew', crew_class: p.crewClass, is_vendor_crew: p.vendor,
      sort_order: Date.now() + addSeq++,
      name: p.name, role: p.role, department: p.department,
      contact_email: p.email, contact_phone: p.phone, agent: p.agent, tax_status: p.taxStatus,
      deal_memo_emailed: p.dealMemoEmailed, deal_memo_drafted: p.dealMemoDrafted,
      deal_memo_sent: p.dealMemoSent, deal_memo_executed: p.dealMemoExecuted,
      payroll_forwarded: p.payrollForwarded, team_engine: p.teamEngine,
      shoot_crew: p.shootCrew, rtw_check: p.rtwCheck,
      hire_start_date: p.startDate || null, hire_end_date: p.endDate || null,
      sheet_synced: false, sheet_pending: true,
    })
    if (insErr) { plan.errors.push({ insert: p.name, error: insErr.message }); continue }
    newIds.set(key, id)
    const rrec: Record<string, unknown> = { resource_id: id, production_id: prod.id }
    if (p.weeklyRate != null) { rrec.cost_amount = p.weeklyRate; rrec.cost_type = 'weekly' }
    for (const [k, c] of RATE_NUM_COLS) if (p[k] != null) rrec[c] = p[k]
    if (Object.keys(rrec).length > 2) await adminC.from('resource_rates').insert(rrec)
  }

  // ── Full-time catering days ──
  // The X marks are what catering goes by: each full-timer's X dates are kept
  // on resources.sheet_catering, and the catering pages count / list them only
  // on those days. Read separately so a missing column never stops the sync.
  {
    const { data: scRows, error: scErr } = await adminC.from('resources')
      .select('id, sheet_catering').eq('production_id', prod.id).eq('type', 'crew')
    if (scErr) plan.errors.push({ sheetCatering: scErr.message })
    else {
      // jsonb reorders keys, so compare on a fixed shape
      // deno-lint-ignore no-explicit-any
      const sig = (v: any) => v ? `${v.from}|${v.to}|${(v.days ?? []).join(',')}|${(v.allowance ?? []).join(',')}` : ''
      const have = new Map((scRows ?? []).map((r: { id: string; sheet_catering: unknown }) => [r.id, sig(r.sheet_catering)]))
      let wrote = 0
      for (const r of allCrew ?? []) {
        if (!r.sheet_synced && !r.sheet_pending) continue
        if (crewCount.get(norm(r.name)) !== 1) continue
        const p = byName.get(norm(r.name))
        // Off the sheet, or no longer full-time → the sheet says nothing
        const want = p && p.crewClass === 'fulltime' && p.dayWindow
          ? {
            from: p.dayWindow[0], to: p.dayWindow[1],
            days: Object.entries(p.marks as Record<string, Mark>).filter(([, m]) => m.catering).map(([d]) => d).sort(),
            // O = working, catering allowance instead of a meal
            allowance: Object.entries(p.marks as Record<string, Mark>).filter(([, m]) => !m.catering).map(([d]) => d).sort(),
          }
          : null
        if (sig(want) === have.get(r.id)) continue
        wrote++
        if (dryRun) continue
        const { error } = await adminC.from('resources').update({ sheet_catering: want }).eq('id', r.id)
        if (error) { plan.errors.push({ sheetCatering: r.name, error: error.message }); break }
      }
      Object.assign(plan, { cateringDaysUpdated: wrote })
    }
  }

  // ── Days ──
  // deno-lint-ignore no-explicit-any
  const eligible = new Map<string, { id: string; synced: boolean }>()
  for (const r of allCrew ?? []) {
    if (!r.sheet_synced && !r.sheet_pending) continue
    if (crewCount.get(norm(r.name)) !== 1) continue
    eligible.set(norm(r.name), { id: r.id, synced: !!r.sheet_synced })
  }
  for (const [k, id] of newIds) eligible.set(k, { id, synced: false })
  // Full-time crew's DAYS are not taken from the sheet: it is only marked a
  // few weeks ahead for them, so it can't be trusted as complete. Their X / O
  // marks still set catering on the days they are already booked in FM.
  const cateringOnly = (p: { crewClass: string }) => p.crewClass === 'fulltime' && !FULLTIME_DAYS_FROM_SHEET
  const targets = [...byName].filter(([k, p]) => eligible.has(k) && p.dayWindow && p.crewClass !== 'cast')
  if (targets.length) {
    const [from, to] = targets[0][1].dayWindow
    const ids = targets.map(([k]) => eligible.get(k)!.id)
    // deno-lint-ignore no-explicit-any
    const existing: any[] = []
    for (let i = 0; i < ids.length; i += 100) {
      for (let off = 0; ; off += 1000) {
        const { data: ex, error: exErr } = await adminC.from('resource_bookings')
          .select('id, resource_id, booking_date, status, day_id, source, catering')
          .in('resource_id', ids.slice(i, i + 100)).gte('booking_date', from).lte('booking_date', to)
          .range(off, off + 999)
        if (exErr) { plan.errors.push({ bookings: exErr.message }); return plan }
        existing.push(...(ex ?? []))
        if (!ex || ex.length < 1000) break
      }
    }
    const inserts: Record<string, unknown>[] = []
    const updates: { id: string; status: string; catering: boolean }[] = []
    const deletes: string[] = []
    for (const [k, p] of targets) {
      const { id: rid, synced } = eligible.get(k)!
      const marks: Record<string, Mark> = p.marks
      const readable = new Set<string>(p.dayDates)   // dates the sheet actually has a column for
      const mine = existing.filter(b => b.resource_id === rid && b.day_id == null)
      const unitDates = new Set<string>(existing.filter(b => b.resource_id === rid && b.day_id != null).map(b => b.booking_date))
      const byDate = new Map<string, typeof mine>()
      for (const b of mine) { const l = byDate.get(b.booking_date) ?? []; l.push(b); byDate.set(b.booking_date, l) }
      const add: string[] = [], change: string[] = [], remove: string[] = []
      if (cateringOnly(p)) {
        // Never adds, removes or re-statuses a full-timer's day: catering only
        for (const [d, m] of Object.entries(marks)) {
          const b = (byDate.get(d) ?? [])[0]
          if (!b || b.status === 'unavailable' || (b.catering !== false) === m.catering) continue
          updates.push({ id: b.id, status: b.status, catering: m.catering })
          change.push(`${d}: catering ${m.catering ? 'on (X)' : 'off (O)'}`)
        }
        if (change.length) plan.bookings.push({ name: p.name, tab: 'fulltime', add: 0, change: change.length, remove: 0, addSample: [], changeSample: change.slice(0, 6), removeSample: [] })
        continue
      }
      for (const [d, m] of Object.entries(marks)) {
        const have = byDate.get(d) ?? []
        // A per-unit (shoot day) booking already covers this date: leave it be
        if (!have.length && unitDates.has(d)) continue
        if (!have.length) {
          inserts.push({ id: crypto.randomUUID(), resource_id: rid, booking_date: d, day_id: null, status: m.status, catering: m.catering, source: 'sheet' })
          add.push(`${d}${m.status === 'hold' ? ' (hold)' : ''}${m.catering ? '' : ' (O)'}`)
          continue
        }
        const b = have[0]
        if (b.status === 'unavailable') continue
        if (b.status !== m.status || (b.catering !== false) !== m.catering) {
          updates.push({ id: b.id, status: m.status, catering: m.catering })
          change.push(`${d}: ${b.status}${b.catering === false ? '/O' : ''} → ${m.status}${m.catering ? '' : '/O'}`)
        }
      }
      for (const b of mine) {
        if (marks[b.booking_date] || b.status === 'unavailable' || !readable.has(b.booking_date)) continue
        // Only days this sync created are ever removed, never days painted in the app
        if (b.source === 'sheet') { deletes.push(b.id); remove.push(b.booking_date) }
      }
      if (add.length || change.length || remove.length) {
        plan.bookings.push({ name: p.name, tab: tabOf(p.crewClass, p.vendor), add: add.length, change: change.length, remove: remove.length,
          addSample: add.slice(0, 6), changeSample: change.slice(0, 6), removeSample: remove.slice(0, 6) })
      }
    }
    if (!dryRun) {
      for (let i = 0; i < inserts.length; i += 500) {
        const { error } = await adminC.from('resource_bookings').insert(inserts.slice(i, i + 500))
        if (error) { plan.errors.push({ insertBookings: error.message }); break }
      }
      // Group updates by target value → few bulk requests
      const groups = new Map<string, string[]>()
      for (const u of updates) { const key = `${u.status}|${u.catering}`; const l = groups.get(key) ?? []; l.push(u.id); groups.set(key, l) }
      for (const [key, gids] of groups) {
        const [status, cat] = key.split('|')
        for (let i = 0; i < gids.length; i += 200) {
          const { error } = await adminC.from('resource_bookings').update({ status, catering: cat === 'true' }).in('id', gids.slice(i, i + 200))
          if (error) { plan.errors.push({ updateBookings: error.message }); break }
        }
      }
      for (let i = 0; i < deletes.length; i += 200) {
        const { error } = await adminC.from('resource_bookings').delete().in('id', deletes.slice(i, i + 200))
        if (error) { plan.errors.push({ deleteBookings: error.message }); break }
      }
    }
    Object.assign(plan, { bookingsAdded: inserts.length, bookingsChanged: updates.length, bookingsRemoved: deletes.length, window: [from, to] })
  }
  return plan
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  try {
    const body = await req.json()

    // ── Auto-sync sweep (pg_cron, every 2 min) ──────────────────────────────
    if (body.action === 'auto-sync') {
      const CRON_SECRET = Deno.env.get('CRON_SECRET') ?? ''
      if (!CRON_SECRET || body.secret !== CRON_SECRET) return json({ error: 'Forbidden' }, 403)
      // The activity log names this source instead of plain "Automatic".
      const adminC = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
        { global: { headers: { 'x-fm-source': 'Google Sheet sync' } } })
      const { data: prods, error: prodErr } = await adminC
        .from('production').select('id, crew_sheet_url').not('crew_sheet_url', 'is', null)
        .eq('crew_sheet_autosync', true)
      if (prodErr) throw prodErr
      const sa = JSON.parse(Deno.env.get('GOOGLE_SA_KEY') ?? '{}')
      let token: string | null = null
      const report: unknown[] = []
      for (const prod of prods ?? []) {
        try {
          token ??= await googleAccessToken(sa.client_email, sa.private_key)
          const plan = await syncProduction(adminC, prod, token, false)
          // Keep the cron response small
          // deno-lint-ignore no-explicit-any
          const p = plan as any
          report.push({ production: prod.id, skipped: p.skipped, tabChanges: p.tabChanges?.length, added: p.added?.length,
            fieldUpdates: p.fieldUpdates?.length, bookingsAdded: p.bookingsAdded, bookingsChanged: p.bookingsChanged,
            bookingsRemoved: p.bookingsRemoved, errors: p.errors?.length ? p.errors : undefined })
        } catch (err) {
          report.push({ production: prod.id, error: String((err as Error)?.message ?? err) })
        }
      }
      return json({ ok: true, report })
    }

    // ── Caller auth ─────────────────────────────────────────────────────────
    const authHeader = req.headers.get('Authorization') ?? ''
    const callerClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    )
    const { data: { user }, error: authError } = await callerClient.auth.getUser()
    if (authError || !user) return json({ error: 'Unauthorized' }, 401)

    const { productionId } = body
    if (!productionId) return json({ error: 'Missing productionId' }, 400)

    // ── Caller must be owner/admin of the production, or the app owner ──────
    const adminClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    )
    const [{ data: membership }, { data: callerProfile }] = await Promise.all([
      adminClient.from('production_members').select('role')
        .eq('production_id', productionId).eq('user_id', user.id).maybeSingle(),
      adminClient.from('profiles').select('is_owner').eq('id', user.id).maybeSingle(),
    ])
    const isAppOwner = callerProfile?.is_owner === true
    if (!isAppOwner && !['owner', 'admin'].includes(membership?.role ?? '')) {
      return json({ error: 'Only production owners/admins can sync the crew sheet.' }, 403)
    }

    // ── Preview / run-now (owner/admin) ─────────────────────────────────────
    // 'preview' = dry run: what the sync WOULD change, nothing written.
    // 'sync-now' = run it for this production straight away.
    if (body.action === 'preview' || body.action === 'sync-now') {
      const { data: prodP, error: prodPErr } = await adminClient
        .from('production').select('id, crew_sheet_url').eq('id', productionId).maybeSingle()
      if (prodPErr) throw prodPErr
      if (!prodP?.crew_sheet_url) return json({ error: 'No Google Sheet link saved.' }, 400)
      const saP = JSON.parse(Deno.env.get('GOOGLE_SA_KEY') ?? '{}')
      const tokenP = await googleAccessToken(saP.client_email, saP.private_key)
      const writer = body.action === 'sync-now'
        ? createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
            { global: { headers: { 'x-fm-source': 'Google Sheet sync' } } })
        : adminClient
      const plan = await syncProduction(writer, prodP, tokenP, body.action === 'preview')
      return json({ ok: true, plan })
    }

    // ── Fix-dates write action (owner/admin; used by assisted corrections) ──
    // body.updates = [{ row, col, value }] with 1-based row/col; each value is
    // written with USER_ENTERED so the sheet (now UK locale) parses it as a
    // real date. The service account must have Editor access on the sheet.
    if (body.action === 'fix-dates') {
      const updates = Array.isArray(body.updates) ? body.updates.slice(0, 200) : []
      if (!updates.length) return json({ error: 'No updates given.' }, 400)
      const { data: prodW, error: prodWErr } = await adminClient
        .from('production').select('crew_sheet_url').eq('id', productionId).maybeSingle()
      if (prodWErr) throw prodWErr
      const sheetIdW = extractSheetId(prodW?.crew_sheet_url ?? '')
      if (!sheetIdW) return json({ error: 'No Google Sheet link saved.' }, 400)
      const saW = JSON.parse(Deno.env.get('GOOGLE_SA_KEY') ?? '{}')
      const tokenW = await googleAccessToken(saW.client_email, saW.private_key)
      const colA1 = (n: number) => { let s2 = ''; while (n > 0) { const r2 = (n - 1) % 26; s2 = String.fromCharCode(65 + r2) + s2; n = Math.floor((n - 1) / 26) } return s2 }
      const data = updates
        .filter((u: { row: number; col: number; value: unknown }) =>
          Number.isInteger(u.row) && u.row > 0 && Number.isInteger(u.col) && u.col > 0 && typeof u.value === 'string' && u.value.length < 80)
        .map((u: { row: number; col: number; value: string }) => ({
          range: `${colA1(u.col)}${u.row}`,
          values: [[u.value]],
        }))
      const resW = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetIdW}/values:batchUpdate`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokenW}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
        },
      )
      if (resW.status === 403) return json({ error: 'The service account needs Editor access on the sheet to write corrections.' }, 403)
      if (!resW.ok) return json({ error: `Sheets write failed (${resW.status}): ${await resW.text()}` }, 500)
      const body2 = await resW.json()
      return json({ ok: true, updatedCells: body2.totalUpdatedCells ?? data.length })
    }

    // ── Resolve the sheet ───────────────────────────────────────────────────
    const { data: prod, error: prodError } = await adminClient
      .from('production').select('crew_sheet_url').eq('id', productionId).maybeSingle()
    if (prodError) throw prodError
    const sheetId = extractSheetId(prod?.crew_sheet_url ?? '')
    if (!sheetId) {
      return json({ error: 'No Google Sheet link is saved for this production yet.' }, 400)
    }

    // ── Google service account ──────────────────────────────────────────────
    const saKeyRaw = Deno.env.get('GOOGLE_SA_KEY') ?? ''
    if (!saKeyRaw) return json({ error: 'GOOGLE_SA_KEY secret is not configured.' }, 500)
    let sa: { client_email?: string; private_key?: string }
    try { sa = JSON.parse(saKeyRaw) } catch {
      return json({ error: 'GOOGLE_SA_KEY secret is not valid JSON.' }, 500)
    }
    if (!sa.client_email || !sa.private_key) {
      return json({ error: 'GOOGLE_SA_KEY is missing client_email / private_key.' }, 500)
    }

    const token = await googleAccessToken(sa.client_email, sa.private_key)

    const range = 'A1:ZZ3000'   // first sheet; wide enough for trackers with extra columns
    const fetchRange = async (render: string) => {
      const res = await fetch(
        `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(range)}?valueRenderOption=${render}&dateTimeRenderOption=SERIAL_NUMBER`,
        { headers: { Authorization: `Bearer ${token}` } },
      )
      if (res.status === 403) throw new Error('Google says access denied — share the sheet with the service account email (Viewer is enough).')
      if (res.status === 404) throw new Error('Sheet not found — check the saved link.')
      if (!res.ok) throw new Error(`Sheets API ${res.status}: ${await res.text()}`)
      const data = await res.json()
      return data.values ?? []
    }

    const [values, formulas] = await Promise.all([
      fetchRange('UNFORMATTED_VALUE'),
      fetchRange('FORMULA'),
    ])

    return json({ ok: true, values, formulas, serviceAccount: sa.client_email })
  } catch (err) {
    console.error('[crew-sheet-sync]', err)
    return json({ error: String((err as Error)?.message ?? err) }, 500)
  }
})
