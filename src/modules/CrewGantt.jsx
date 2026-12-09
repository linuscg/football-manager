import { useState, useEffect, useRef, useMemo, useCallback, Fragment, memo } from 'react'
import { useCrewStore } from '../store/useCrewStore'
import { useCrewPeopleStore } from '../store/useCrewPeopleStore'
import { useNewStartersStore } from '../store/useNewStartersStore'
import { getRateCalc, deriveRates } from '../lib/rateCalc'
import { parseCrewXlsx, parseCrewSheetGrid, buildCrewImportDiff, crewTabOf, crewTabFields, CREW_TAB_LABEL, CREW_TABS } from '../lib/crewXlsxImport'
import { parseCSV } from '../lib/csv'
import { exportEquipmentXLSX, equipmentCategories } from '../lib/exportEquipment'
import { syncFulltimeBookings } from '../lib/fulltimeBookingSync'
import { supabase } from '../lib/supabase'
import CrewXlsxImportModal from './CrewXlsxImportModal'

// Department display priority: Producers/Executives → Directors → Production → A-Z.
function deptPriority(name) {
  const d = (name || '').toLowerCase().trim()
  if (/^(producers?|executives?)$/.test(d)) return 0
  if (/^directors?$/.test(d))               return 1
  if (d === 'production')                   return 2
  return 3
}

// ─── Phase definitions ────────────────────────────────────────────────────────

const PHASES = [
  { id: 'prep',  label: 'Pre-Prod', color: '#7c3aed', startKey: 'prepStartDate',  endKey: 'prepEndDate'  },
  { id: 'shoot', label: 'Shoot',    color: '#2563eb', startKey: 'shootStartDate', endKey: 'shootEndDate' },
  { id: 'wrap',  label: 'Wrap',     color: '#16a34a', startKey: 'wrapStartDate',  endKey: 'wrapEndDate'  },
]

// Paint modes: the currently-selected brush
const PAINT_MODES = [
  { value: 'booked',      label: 'Confirmed', icon: '✓', key: 'C',   color: '#16a34a', bg: '#dcfce7' },
  { value: 'hold',        label: 'On Hold',   icon: 'H', key: 'H',   color: '#d97706', bg: '#fef3c7' },
  { value: 'unavailable', label: 'Unavail.',  icon: '✕', key: 'V',   color: '#dc2626', bg: '#fee2e2' },
  { value: 'cancelled',    label: 'Cancelled',    icon: '✗', key: 'X',   color: '#374151', bg: '#f3f4f6' },
  { value: 'to_reconfirm', label: 'To Reconfirm', icon: '↻', key: 'R',   color: '#b45309', bg: '#fef3c7' },
  { value: null,           label: 'Clear',        icon: '○', key: 'Esc', color: '#9ca3af', bg: '#ffffff' },
]

// ─── Date helpers ─────────────────────────────────────────────────────────────

function eachDay(startStr, endStr) {
  if (!startStr || !endStr) return []
  const result = []
  const cur = new Date(startStr + 'T00:00:00')
  const end = new Date(endStr   + 'T00:00:00')
  while (cur <= end) {
    result.push([
      cur.getFullYear(),
      String(cur.getMonth() + 1).padStart(2, '0'),
      String(cur.getDate()).padStart(2, '0'),
    ].join('-'))
    cur.setDate(cur.getDate() + 1)
  }
  return result
}

function todayStr() {
  const t = new Date()
  return [t.getFullYear(), String(t.getMonth()+1).padStart(2,'0'), String(t.getDate()).padStart(2,'0')].join('-')
}

function formatColHeader(dateStr) {
  const d = new Date(dateStr + 'T00:00:00')
  return {
    date:      d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }),
    wday:      d.toLocaleDateString('en-GB', { weekday: 'short' }),
    isWeekend: d.getDay() === 0 || d.getDay() === 6,
  }
}

// ─── Timeline segments ────────────────────────────────────────────────────────
// Prep / Shoot / Wrap, with the shoot phase split around any hiatuses — each
// hiatus is its own collapsible segment (id `hiatus_<id>`), titled and
// amber-coloured. The shoot pieces share the 'shoot' id so expanding/collapsing
// Shoot acts on all of them together.

const HIATUS_COLOR = '#d97706'

function dayShift(iso, delta) {
  const d = new Date(`${iso}T00:00:00`)
  d.setDate(d.getDate() + delta)
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-')
}

function buildSegments(production) {
  const segs = []
  for (const phase of PHASES) {
    const start = production[phase.startKey]
    const end   = production[phase.endKey]
    if (!start || !end) continue
    if (phase.id !== 'shoot') {
      segs.push({ id: phase.id, label: phase.label, color: phase.color, start, end, isHiatus: false })
      continue
    }
    const hx = (production.hiatuses ?? [])
      .filter(h => h.startDate && h.endDate && h.endDate >= h.startDate &&
                   h.endDate >= start && h.startDate <= end)
      .map(h => ({ ...h, s: h.startDate < start ? start : h.startDate, e: h.endDate > end ? end : h.endDate }))
      .sort((a, b) => a.s.localeCompare(b.s))
    let cur = start
    for (const h of hx) {
      if (cur > end) break
      if (cur < h.s) segs.push({ id: 'shoot', label: phase.label, color: phase.color, start: cur, end: dayShift(h.s, -1), isHiatus: false })
      if (h.s <= end) segs.push({ id: `hiatus_${h.id}`, label: h.title || 'Hiatus', color: HIATUS_COLOR, start: h.s, end: h.e, isHiatus: true })
      cur = dayShift(h.e, 1)
    }
    if (cur <= end) segs.push({ id: 'shoot', label: phase.label, color: phase.color, start: cur, end, isHiatus: false })
  }
  return segs
}

// ─── Column spec builder ──────────────────────────────────────────────────────

function buildColSpecs(production, expandedPhases, dateMap, today, subUnitsByDate = {}) {
  const specs = []
  let segIdx = 0
  for (const phase of buildSegments(production)) {
    const { start, end } = phase
    segIdx++

    if (expandedPhases[phase.id]) {
      for (const date of eachDay(start, end)) {
        const { isWeekend } = formatColHeader(date)
        const subDays   = subUnitsByDate[date] ?? []

        // The regular day-of-week column always appears — a prep/splinter day
        // on the date adds its own column NEXT TO it rather than replacing it.
        specs.push({
          type: 'day', date,
          phaseId: phase.id, phaseColor: phase.color, phaseLabel: phase.label,
          isHiatus: phase.isHiatus,
          isToday: date === today, isWeekend,
          shootDay: dateMap[date] ?? null,
          dayId: null, subUnitCategory: null,
        })
        // Insert a column for each sub-unit (prep / splinter / other) on this date
        for (const subDay of subDays) {
          specs.push({
            type: 'day', date,
            phaseId: phase.id, phaseColor: phase.color, phaseLabel: phase.label,
            isHiatus: phase.isHiatus,
            isToday: date === today, isWeekend,
            shootDay: subDay,
            dayId: subDay.id, subUnitCategory: subDay.dayCategory,
          })
        }
      }
    } else {
      specs.push({
        type: 'summary', segKey: `seg-${segIdx}`,
        phaseId: phase.id, label: phase.label, color: phase.color,
        isHiatus: phase.isHiatus,
        dayCount: eachDay(start, end).length,
      })
    }
  }
  return specs
}

// ─── Build phase-banner spans ─────────────────────────────────────────────────
// Groups consecutive colSpecs by phaseId → [{phaseId, label, color, count}]

function buildPhaseSpans(colSpecs) {
  const spans = []
  for (const spec of colSpecs) {
    const last = spans[spans.length - 1]
    if (last && last.phaseId === spec.phaseId) {
      last.count++
    } else {
      const phase = PHASES.find(p => p.id === spec.phaseId)
      spans.push({
        phaseId: spec.phaseId,
        label: spec.phaseLabel ?? spec.label ?? phase?.label ?? 'Hiatus',
        color: spec.phaseColor ?? spec.color ?? phase?.color ?? HIATUS_COLOR,
        count: 1,
      })
    }
  }
  return spans
}

// ─── Crew details panel — frozen spreadsheet-style columns ────────────────────

// Individual column labels (bottom header row) + widths + group (top header row).
// Columns flagged `money: true` are hidden for users without the crew-rates
// permission (canViewRates === false) — contact / dates / deal memo stay visible.
const DETAIL_COLS_FULL = [
  { label: 'Emailed',  w: 56,  group: 'Deal Memo' },
  { label: 'Payroll',  w: 56,  group: 'Deal Memo' },
  { label: 'Drafted',  w: 56,  group: 'Deal Memo' },
  { label: 'Sent',     w: 56,  group: 'Deal Memo' },
  { label: 'Executed', w: 62,  group: 'Deal Memo' },
  { label: 'Email',    w: 110, group: 'Contact' },
  { label: 'Phone',    w: 96,  group: 'Contact' },
  { label: 'Agent',    w: 90,  group: 'Contact' },
  { label: 'Team Eng', w: 62,  group: 'Onboarding' },
  { label: 'Shoot',    w: 50,  group: 'Onboarding' },
  { label: 'RTW',      w: 50,  group: 'Onboarding' },
  { label: 'Scenechr.', w: 56, group: 'Onboarding' },
  { label: 'Contract', w: 56,  group: 'Onboarding' },
  { label: 'Sec. Pass', w: 56, group: 'Onboarding' },
  { label: 'Rate',     w: 68,  group: 'Weekly',    money: true },
  { label: 'Net',      w: 68,  group: 'Weekly',    money: true },
  { label: 'Hol',      w: 68,  group: 'Weekly',    money: true },
  { label: 'Rate',     w: 68,  group: 'Daily',     money: true },
  { label: 'Net',      w: 68,  group: 'Daily',     money: true },
  { label: 'Hol',      w: 68,  group: 'Daily',     money: true },
  { label: 'Rate',     w: 68,  group: 'Hourly',    money: true },
  { label: 'Net',      w: 68,  group: 'Hourly',    money: true },
  { label: 'Hol',      w: 68,  group: 'Hourly',    money: true },
  { label: '6th Day',  w: 68,  group: 'Day Rates', money: true },
  { label: '7th Day',  w: 68,  group: 'Day Rates', money: true },
  { label: 'OT',       w: 68,  group: 'Day Rates', money: true },
  { label: 'Box (pw)', w: 62,  group: 'Extras',    money: true },
  { label: 'Car',      w: 62,  group: 'Extras',    money: true },
  { label: 'Tax',      w: 94,  group: 'Extras' },
  { label: 'Start',    w: 108, group: 'Dates' },
  { label: 'End',      w: 108, group: 'Dates' },
  { label: 'On/Off Set', w: 84, group: 'Other' },
  { label: 'Vendor',   w: 100, group: 'Other' },
  { label: 'Notes',    w: 230, group: 'Other' },
]
const DETAIL_COLS_NO_RATES = DETAIL_COLS_FULL.filter(c => !c.money)

// Grouped header (top row) — spans derived from the active column set so they
// always add up to the active column count.
function buildDetailGroups(cols) {
  const groups = []
  for (const c of cols) {
    const last = groups[groups.length - 1]
    if (last && last.label === c.group) last.span++
    else groups.push({ label: c.group, span: 1 })
  }
  return groups
}
const DETAIL_GROUPS_FULL     = buildDetailGroups(DETAIL_COLS_FULL)
const DETAIL_GROUPS_NO_RATES = buildDetailGroups(DETAIL_COLS_NO_RATES)

// Equipment detail columns — the fields that used to live in each row's
// expandable dropdown panel, now a spreadsheet panel like the crew one.
const EQUIP_DETAIL_COLS = [
  { label: 'Rate',     w: 76,  group: 'Cost' },
  { label: 'Per',      w: 84,  group: 'Cost' },
  { label: 'Week',     w: 90,  group: 'Cost' },
  { label: 'Supplier', w: 130, group: 'Supplier' },
  { label: 'PO #',     w: 90,  group: 'Supplier' },
  { label: 'From',     w: 108, group: 'Hire' },
  { label: 'To',       w: 108, group: 'Hire' },
  { label: 'Remind',   w: 64,  group: 'Hire' },
  { label: 'Weeks',    w: 64,  group: 'Total' },
  { label: 'Cost',     w: 90,  group: 'Total' },
  { label: 'Notes',    w: 230, group: 'Other' },
]
const EQUIP_DETAIL_GROUPS = buildDetailGroups(EQUIP_DETAIL_COLS)

// Active variants for a given tab + rates permission
const detailCols      = (tab, canViewRates) =>
  tab === 'equipment' ? EQUIP_DETAIL_COLS
    : (canViewRates ? DETAIL_COLS_FULL : DETAIL_COLS_NO_RATES)
const detailGroups    = (tab, canViewRates) =>
  tab === 'equipment' ? EQUIP_DETAIL_GROUPS
    : (canViewRates ? DETAIL_GROUPS_FULL : DETAIL_GROUPS_NO_RATES)
const detailColCount  = (tab, canViewRates) => detailCols(tab, canViewRates).length

const OVERRIDE_TOOLTIP = 'Calculated — type to override / clear to revert'
const SHEET_LOCK_TOOLTIP = 'Synced from the Google Sheet — edit it in the sheet and re-sync. Click the green dot by the name to unlink this row.'

function fmtMoney(v) {
  return v == null || !Number.isFinite(v) ? '' : v.toFixed(2)
}

// Free-text detail cell — local state, commit on blur
function DetailTextCell({ value, onCommit, width, placeholder = '', type = 'text', title, readOnly = false }) {
  const [v, setV] = useState(value ?? '')
  useEffect(() => setV(value ?? ''), [value])
  return (
    <td className="crewd-td" style={{ width, minWidth: width }}>
      <input
        className={`crewd-input${readOnly ? ' is-sheet-locked' : ''}`}
        type={type}
        value={v}
        placeholder={placeholder}
        title={readOnly ? SHEET_LOCK_TOOLTIP : title}
        readOnly={readOnly}
        onChange={e => { if (!readOnly) setV(e.target.value) }}
        onBlur={() => { if (!readOnly && v !== (value ?? '')) onCommit(v) }}
      />
    </td>
  )
}

// Multiline notes cell — textarea, Enter adds a line, fixed height (scrolls
// inside, never changes row height), commits on blur and on unmount
function DetailNotesCell({ value, onCommit, width, placeholder = '', title, readOnly = false, height }) {
  const [v, setV] = useState(value ?? '')
  useEffect(() => setV(value ?? ''), [value])
  const latest = useRef({})
  latest.current = { v, value, onCommit, readOnly }
  useEffect(() => () => {
    const { v: lv, value: lval, onCommit: lc, readOnly: lro } = latest.current
    if (!lro && lv !== (lval ?? '')) lc(lv)
  }, [])
  return (
    <td className="crewd-td" style={{ width, minWidth: width }}>
      <textarea
        className={`crewd-input crewd-notes${readOnly ? ' is-sheet-locked' : ''}`}
        rows={1}
        style={height ? { height } : undefined}
        value={v}
        placeholder={placeholder}
        title={readOnly ? SHEET_LOCK_TOOLTIP : title}
        readOnly={readOnly}
        onChange={e => { if (!readOnly) setV(e.target.value) }}
        onBlur={() => { if (!readOnly && v !== (value ?? '')) onCommit(v) }}
      />
    </td>
  )
}

// Plain numeric cell (Box pw / Car) — '' commits '' (store writes NULL)
function DetailNumCell({ value, onCommit, width, title, readOnly = false }) {
  const valStr = value == null || value === '' ? '' : String(value)
  const [v, setV] = useState(valStr)
  useEffect(() => setV(valStr), [valStr])
  function blur() {
    if (readOnly) return
    const t = String(v).trim()
    if (t === valStr) return
    if (t === '') { onCommit(''); return }
    const n = parseFloat(t)
    if (!Number.isFinite(n)) { setV(valStr); return }
    onCommit(n)
  }
  return (
    <td className="crewd-td" style={{ width, minWidth: width }}>
      <input
        className={`crewd-input crewd-num${readOnly ? ' is-sheet-locked' : ''}`}
        type="number" min="0" step="0.01"
        value={v}
        title={readOnly ? SHEET_LOCK_TOOLTIP : title}
        readOnly={readOnly}
        onChange={e => { if (!readOnly) setV(e.target.value) }}
        onBlur={blur}
      />
    </td>
  )
}

// Read-only derived money cell
function DerivedCell({ value, width, title }) {
  return (
    <td className="crewd-td crewd-derived" style={{ width, minWidth: width }} title={title}>
      {fmtMoney(value)}
    </td>
  )
}

// Editable weekly/daily rate cell. The cell matching the row's costType shows
// the stored number; the other shows the derived figure as a muted placeholder.
// Typing in either commits costAmount AND flips costType to this cell's basis.
function RateCell({ isSource, stored, derived, onCommitRate, width, title, readOnly = false }) {
  const sourceVal = isSource ? String(stored ?? '') : ''
  const [v, setV] = useState(sourceVal)
  useEffect(() => setV(sourceVal), [sourceVal])
  function blur() {
    if (readOnly) return
    const t = String(v).trim()
    if (t === sourceVal) return
    if (t === '') {
      if (isSource) onCommitRate('')    // clear the stored rate
      return
    }
    const n = parseFloat(t)
    if (!Number.isFinite(n)) { setV(sourceVal); return }
    onCommitRate(t)
  }
  return (
    <td className="crewd-td" style={{ width, minWidth: width }}>
      <input
        className={`crewd-input crewd-num${!isSource ? ' is-derived' : ''}${readOnly ? ' is-sheet-locked' : ''}`}
        type="number" min="0" step="0.01"
        value={v}
        placeholder={fmtMoney(derived)}
        title={readOnly ? SHEET_LOCK_TOOLTIP : title}
        readOnly={readOnly}
        onChange={e => { if (!readOnly) setV(e.target.value) }}
        onBlur={blur}
      />
    </td>
  )
}

// 6th / 7th / OT cell — shows the per-row override when set (normal weight),
// else the derived figure (muted italic placeholder). Typing commits the
// override column; clearing commits null (back to the formula).
function OverrideCell({ override, derived, onCommit, width, readOnly = false }) {
  const ovStr = override == null || override === '' ? '' : String(override)
  const [v, setV] = useState(ovStr)
  useEffect(() => setV(ovStr), [ovStr])
  function blur() {
    if (readOnly) return
    const t = String(v).trim()
    if (t === ovStr) return
    if (t === '') { onCommit(null); return }
    const n = parseFloat(t)
    if (!Number.isFinite(n)) { setV(ovStr); return }
    onCommit(n)
  }
  return (
    <td className="crewd-td" style={{ width, minWidth: width }}>
      <input
        className={`crewd-input crewd-num${v === '' ? ' is-derived' : ''}${readOnly ? ' is-sheet-locked' : ''}`}
        type="number" min="0" step="0.01"
        value={v}
        placeholder={fmtMoney(derived)}
        title={readOnly ? SHEET_LOCK_TOOLTIP : OVERRIDE_TOOLTIP}
        readOnly={readOnly}
        onChange={e => { if (!readOnly) setV(e.target.value) }}
        onBlur={blur}
      />
    </td>
  )
}

// The full run of detail <td>s for one crew row
// End date with an estimated fallback: when no real end date is set, show the
// production's final shoot day as an amber "est." value. Click to set a real
// date; clearing a real date reverts to the estimate.
function EndDateCell({ resource, estEndDate, onUpdate }) {
  const [editing, setEditing] = useState(false)
  const hasReal = !!resource.hireEndDate

  function fmtEst(iso) {
    try {
      return new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
    } catch { return iso }
  }

  if (!hasReal && estEndDate && !editing) {
    return (
      <td className="crewd-td" style={{ width: 108, minWidth: 108 }}>
        <button
          className="crewd-est"
          onClick={() => setEditing(true)}
          title={`Estimated end — final shoot day (${estEndDate}). Click to set a real end date.`}
        >
          est. {fmtEst(estEndDate)}
        </button>
      </td>
    )
  }

  return (
    <td className="crewd-td" style={{ width: 108, minWidth: 108 }}>
      <input
        className="crewd-input crewd-date"
        type="date"
        value={resource.hireEndDate ?? ''}
        min={resource.hireStartDate || undefined}
        autoFocus={editing && !hasReal}
        onChange={e => onUpdate(resource.id, 'hireEndDate', e.target.value)}
        onBlur={() => setEditing(false)}
        title={hasReal ? 'End date — clear to revert to the estimated end (final shoot day)' : undefined}
      />
    </td>
  )
}

// Hire totals for one equipment row. Chargeable days = the inclusive hire
// span minus any production hiatus days inside it (kit is assumed off-hired
// or suspended over a hiatus); weeks = chargeable days / 7.
function equipHireTotals(resource, hiatuses) {
  const s = resource.hireStartDate, e = resource.hireEndDate
  if (!s || !e || e < s) return null
  const DAY = 86400000
  const days = (a, b) => Math.round((new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')) / DAY) + 1
  const rawDays = days(s, e)
  let hiatusDays = 0
  const overlaps = []
  for (const h of hiatuses ?? []) {
    if (!h.startDate || !h.endDate || h.endDate < h.startDate) continue
    const os = h.startDate > s ? h.startDate : s
    const oe = h.endDate < e ? h.endDate : e
    if (oe < os) continue
    const n = days(os, oe)
    hiatusDays += n
    overlaps.push({ title: h.title || 'Hiatus', days: n })
  }
  const chargeDays = rawDays - hiatusDays
  const weeks = chargeDays / 7
  const rawWeeks = rawDays / 7
  const rate = parseFloat(resource.costAmount)
  const cost = Number.isFinite(rate)
    ? (resource.costType === 'weekly' ? rate * weeks : rate * chargeDays)
    : null
  return { rawDays, hiatusDays, chargeDays, weeks, rawWeeks, cost, overlaps, rate }
}

const fmt1 = n => (Math.round(n * 10) / 10).toLocaleString('en-GB', { maximumFractionDigits: 1 })
const fmtMoney0 = n => n.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// The full run of detail <td>s for one equipment row (Cost · Supplier · Hire · Totals · Notes)
function EquipDetailCells({ resource, onUpdate, vendorSuggestions, hiatuses }) {
  const u = field => value => onUpdate(resource.id, field, value)
  return (
    <Fragment>
      <DetailNumCell value={resource.costAmount} width={76} onCommit={u('costAmount')} title="Hire rate" />
      <td className="crewd-td" style={{ width: 84, minWidth: 84 }}>
        <select
          className="crewd-select"
          value={resource.costType ?? 'daily'}
          onChange={e => onUpdate(resource.id, 'costType', e.target.value)}
        >
          <option value="daily">Day</option>
          <option value="halfday">Half Day</option>
          <option value="weekly">Week</option>
        </select>
      </td>
      <td className="crewd-td" style={{ width: 90, minWidth: 90 }}>
        {resource.costType === 'weekly' ? (
          <select
            className="crewd-select"
            value={resource.weekType ?? '5day'}
            onChange={e => onUpdate(resource.id, 'weekType', e.target.value)}
          >
            <option value="5day">5-day</option>
            <option value="3day">3-day</option>
          </select>
        ) : (
          <span className="crewd-derived" title="Week type — only for weekly rates">—</span>
        )}
      </td>
      <td className="crewd-td" style={{ width: 130, minWidth: 130 }}>
        <SupplierInput resource={resource} onUpdate={onUpdate} vendorSuggestions={vendorSuggestions} />
      </td>
      <DetailTextCell value={resource.poNumber} width={90} placeholder="PO #" onCommit={u('poNumber')} />
      <td className="crewd-td" style={{ width: 108, minWidth: 108 }}>
        <input
          className="crewd-input crewd-date"
          type="date"
          value={resource.hireStartDate ?? ''}
          onChange={e => onUpdate(resource.id, 'hireStartDate', e.target.value)}
          title="Hire from"
        />
      </td>
      <td className="crewd-td" style={{ width: 108, minWidth: 108 }}>
        <input
          className="crewd-input crewd-date"
          type="date"
          value={resource.hireEndDate ?? ''}
          min={resource.hireStartDate || undefined}
          onChange={e => onUpdate(resource.id, 'hireEndDate', e.target.value)}
          title="Hire to"
        />
      </td>
      <OffhireBellCell resource={resource} />
      <EquipTotalsCells resource={resource} hiatuses={hiatuses} />
      <DetailNotesCell value={resource.notes} width={230} height={64} placeholder="Notes…" onCommit={u('notes')} />
    </Fragment>
  )
}

// Derived Weeks / Cost cells with a hiatus-aware tooltip.
function EquipTotalsCells({ resource, hiatuses }) {
  const t = equipHireTotals(resource, hiatuses)
  if (!t) {
    return (
      <Fragment>
        <td className="crewd-td crewd-derived" style={{ width: 64, minWidth: 64 }} title="Set hire From and To dates to calculate weeks" />
        <td className="crewd-td crewd-derived" style={{ width: 90, minWidth: 90 }} title="Set hire dates and a rate to calculate cost" />
      </Fragment>
    )
  }
  const weeksTip = t.hiatusDays > 0
    ? `${fmt1(t.weeks)} weeks charged (${t.chargeDays} days).\n`
      + `Hiatus removed: ${t.overlaps.map(o => `${o.title} (${o.days} day${o.days === 1 ? '' : 's'})`).join(', ')}.\n`
      + `With hiatus included it would be ${fmt1(t.rawWeeks)} weeks (${t.rawDays} days).`
    : `${fmt1(t.weeks)} weeks (${t.chargeDays} days), hire dates inclusive.\n`
      + `No production hiatus falls inside this hire.`
  const costTip = t.cost == null
    ? 'Set a rate to calculate cost'
    : resource.costType === 'weekly'
      ? `${fmtMoney0(t.rate)}/week × ${fmt1(t.weeks)} weeks${t.hiatusDays > 0 ? ' (hiatus days excluded)' : ''}`
      : `${fmtMoney0(t.rate)}/${resource.costType === 'halfday' ? 'half day' : 'day'} × ${t.chargeDays} days${t.hiatusDays > 0 ? ' (hiatus days excluded)' : ''}`
  return (
    <Fragment>
      <td className={`crewd-td crewd-derived${t.hiatusDays > 0 ? ' equip-total--hiatus' : ''}`}
          style={{ width: 64, minWidth: 64 }} title={weeksTip}>
        {fmt1(t.weeks)}{t.hiatusDays > 0 ? '*' : ''}
      </td>
      <td className="crewd-td crewd-derived" style={{ width: 90, minWidth: 90 }} title={costTip}>
        {t.cost == null ? '' : fmtMoney0(t.cost)}
      </td>
    </Fragment>
  )
}

// Off-hire reminder bell: enabling emails the current user a calendar invite
// for the off-hire date, then the daily sweep emails them one week before and
// the day before (machines sharing a date are grouped into one email).
function OffhireBellCell({ resource }) {
  const [busy, setBusy] = useState(false)
  // Optimistic flip until the store's realtime reload brings the real value.
  const [override, setOverride] = useState(null)
  useEffect(() => setOverride(null), [resource.offhireReminderEmail])
  const active = override ?? !!resource.offhireReminderEmail
  async function toggle() {
    if (busy) return
    if (!active && !resource.hireEndDate) {
      window.alert('Set a hire end date first — reminders are based on it.')
      return
    }
    setBusy(true)
    try {
      const { data, error } = await supabase.functions.invoke('offhire-reminder', {
        body: { action: 'subscribe', resourceId: resource.id, enable: !active },
      })
      if (error || data?.error) window.alert(data?.error ?? error?.message ?? 'Failed to update reminder.')
      else setOverride(!active)
    } finally {
      setBusy(false)
    }
  }
  return (
    <td className="crewd-td crewd-td--center" style={{ width: 64, minWidth: 64 }}>
      <button
        className={`offhire-bell${active ? ' is-active' : ''}`}
        onClick={toggle}
        disabled={busy}
        title={active
          ? `Off-hire reminders go to ${resource.offhireReminderEmail} — click to cancel`
          : 'Email me a calendar invite now, plus reminders one week and one day before off-hire'}
      >
        {busy ? '…' : active ? '🔔' : '🔕'}
      </button>
    </td>
  )
}

// Supplier text cell with a datalist of the other equipment rows' vendors
function SupplierInput({ resource, onUpdate, vendorSuggestions }) {
  const [v, setV] = useState(resource.vendor ?? '')
  useEffect(() => setV(resource.vendor ?? ''), [resource.vendor])
  return (
    <>
      <input
        className="crewd-input"
        value={v}
        placeholder="Supplier"
        list={`vendor-d-${resource.id}`}
        onChange={e => setV(e.target.value)}
        onBlur={() => { if (v !== (resource.vendor ?? '')) onUpdate(resource.id, 'vendor', v) }}
      />
      <datalist id={`vendor-d-${resource.id}`}>
        {vendorSuggestions.map(s => <option key={s} value={s} />)}
      </datalist>
    </>
  )
}

function CrewDetailCells({ resource, rates, onUpdate, onCommitEmail, onCommitPhone, estEndDate = '', canViewRates = true, starterStatus = null, onStarterToggle = null }) {
  const u = field => value => onUpdate(resource.id, field, value)
  // Rows managed by the Google Sheet: the fields the sheet supplies are
  // read-only here (dates, on/off set, vendor, notes stay app-editable).
  const lk = !!resource.sheetSynced
  return (
    <Fragment>
      {/* Deal memo */}
      <DetailTextCell value={resource.dealMemoEmailed} onCommit={u('dealMemoEmailed')} width={56} title="Deal memo emailed (e.g. TRUE / NA / BUY OUT)" readOnly={lk} />
      <DetailTextCell value={resource.payrollForwarded} onCommit={u('payrollForwarded')} width={56} title="Forwarded to payroll?" readOnly={lk} />
      <DetailTextCell value={resource.dealMemoDrafted} onCommit={u('dealMemoDrafted')} width={56} title="Deal memo drafted" readOnly={lk} />
      <DetailTextCell value={resource.dealMemoSent}    onCommit={u('dealMemoSent')}    width={56} title="Deal memo sent" readOnly={lk} />
      <DetailTextCell value={resource.dealMemoExecuted} onCommit={u('dealMemoExecuted')} width={62} title="Deal memo fully executed" readOnly={lk} />
      {/* Contact */}
      <DetailTextCell value={resource.contactEmail} onCommit={onCommitEmail} width={110} type="email" placeholder="email" readOnly={lk} />
      <DetailTextCell value={resource.contactPhone} onCommit={onCommitPhone} width={96} type="tel" placeholder="phone" readOnly={lk} />
      <DetailTextCell value={resource.agent} onCommit={u('agent')} width={90} placeholder="agent" readOnly={lk} />
      {/* Onboarding */}
      <DetailTextCell value={resource.teamEngine} onCommit={u('teamEngine')} width={62} title="Team Engine?" readOnly={lk} />
      <DetailTextCell value={resource.shootCrew}  onCommit={u('shootCrew')}  width={50} title="Shoot crew (Y/N)" readOnly={lk} />
      <DetailTextCell value={resource.rtwCheck}   onCommit={u('rtwCheck')}   width={50} title="Right-to-work check" readOnly={lk} />
      {/* Shared with the New Starters page (new_starter_status) — ticking in
          either place updates both live. */}
      {[['addedToScenechronize', 'Added to Scenechronize'], ['sentContract', 'Contract sent'], ['securityPass', 'Security pass issued']].map(([f, t]) => (
        <td key={f} className="crewd-td crewd-td--center" style={{ width: 56, minWidth: 56 }}>
          <input
            type="checkbox"
            className="ns-checkbox"
            checked={starterStatus?.[f] ?? false}
            title={`${t} — synced with the New Starters page`}
            onChange={e => onStarterToggle?.(resource.id, resource.crewClass ?? 'additional', f, e.target.checked)}
          />
        </td>
      ))}
      {canViewRates && (<>
      {/* Weekly */}
      <RateCell
        isSource={rates.source === 'weekly'}
        stored={resource.costAmount}
        derived={rates.weekly}
        onCommitRate={val => {
          onUpdate(resource.id, 'costAmount', val)
          if (val !== '' && resource.costType !== 'weekly') onUpdate(resource.id, 'costType', 'weekly')
        }}
        width={68}
        title="Weekly rate — editing sets this row's rate basis to weekly"
        readOnly={lk}
      />
      <DerivedCell value={rates.weeklyNet} width={68} title="Weekly net (gross ÷ holiday factor)" />
      <DerivedCell value={rates.weeklyHol} width={68} title="Weekly holiday element" />
      {/* Daily */}
      <RateCell
        isSource={rates.source === 'daily'}
        stored={resource.costAmount}
        derived={rates.daily}
        onCommitRate={val => {
          onUpdate(resource.id, 'costAmount', val)
          if (val !== '' && resource.costType !== 'daily') onUpdate(resource.id, 'costType', 'daily')
        }}
        width={68}
        title="Daily rate — editing sets this row's rate basis to daily"
        readOnly={lk}
      />
      <DerivedCell value={rates.dailyNet} width={68} title="Daily net (gross ÷ holiday factor)" />
      <DerivedCell value={rates.dailyHol} width={68} title="Daily holiday element" />
      {/* Hourly */}
      <DerivedCell value={rates.hourly}    width={68} title="Hourly rate (daily ÷ hours per day)" />
      <DerivedCell value={rates.hourlyNet} width={68} title="Hourly net" />
      <DerivedCell value={rates.hourlyHol} width={68} title="Hourly holiday element" />
      {/* Day rates (overridable) */}
      <OverrideCell override={resource.sixthDayRate}   derived={rates.sixth}   onCommit={u('sixthDayRate')}   width={68} readOnly={lk} />
      <OverrideCell override={resource.seventhDayRate} derived={rates.seventh} onCommit={u('seventhDayRate')} width={68} readOnly={lk} />
      <OverrideCell override={resource.otRate}         derived={rates.ot}      onCommit={u('otRate')}         width={68} readOnly={lk} />
      {/* Extras */}
      <DetailNumCell value={resource.boxPw}        onCommit={u('boxPw')}        width={62} title="Box rental per week" readOnly={lk} />
      <DetailNumCell value={resource.carAllowance} onCommit={u('carAllowance')} width={62} title="Car allowance" readOnly={lk} />
      </>)}
      <td className="crewd-td" style={{ width: 94, minWidth: 94 }}>
        <select
          className="crewd-select"
          value={resource.taxStatus ?? ''}
          disabled={lk}
          onChange={e => onUpdate(resource.id, 'taxStatus', e.target.value)}
          title={lk ? SHEET_LOCK_TOOLTIP : 'Tax status'}
        >
          <option value=""></option>
          <option value="PAYE">PAYE</option>
          <option value="Schedule D">Schedule D</option>
          <option value="Loan Out">Loan Out</option>
        </select>
      </td>
      {/* Dates — go through updateResource so the fulltime booking auto-sync runs */}
      <td className="crewd-td" style={{ width: 108, minWidth: 108 }}>
        <input
          className="crewd-input crewd-date"
          type="date"
          value={resource.hireStartDate ?? ''}
          onChange={e => onUpdate(resource.id, 'hireStartDate', e.target.value)}
        />
      </td>
      <EndDateCell resource={resource} estEndDate={estEndDate} onUpdate={onUpdate} />
      {/* Other */}
      <td className="crewd-td" style={{ width: 84, minWidth: 84 }}>
        <select
          className="crewd-select"
          value={resource.setStatus ?? 'on'}
          onChange={e => onUpdate(resource.id, 'setStatus', e.target.value)}
          title="Works on set or off set. Off Set people are never counted for catering, and are split out on the Daily Info additional-crew list."
        >
          <option value="on">On Set</option>
          <option value="off">Off Set</option>
        </select>
      </td>
      <DetailTextCell value={resource.vendor} onCommit={u('vendor')} width={100} placeholder="vendor" title="Vendor / company supplying this crew member" />
      <DetailNotesCell value={resource.notes} onCommit={u('notes')} width={230} placeholder="notes" title="Notes" />
    </Fragment>
  )
}

// Popup shown when the Google Sheet auto-sync has added people since the page
// was last open: a summary list with one-click "Allow sync for all".
function SheetArrivalsModal({ pending, onAllowAll, onClose }) {
  const [busy, setBusy] = useState(false)
  return (
    <div className="sched-import-backdrop" onClick={onClose}>
      <div className="sched-import-modal" onClick={e => e.stopPropagation()}>
        <div className="sched-import-head">
          <h3 className="sched-import-title">New crew from the Google Sheet</h3>
          <button className="sched-import-close" onClick={onClose}>×</button>
        </div>
        <div className="sched-import-body">
          <div className="sched-import-summary">
            <strong>{pending.length} {pending.length === 1 ? 'person' : 'people'}</strong> appeared in the
            sheet and {pending.length === 1 ? 'was' : 'were'} auto-added to the tracker.
            <span className="sched-import-day-meta">
              Allow sync to keep them updated from the sheet (their sheet fields lock here).
              Anyone added by mistake can be deleted from their row instead — their
              "● Allow sync" button stays on the row until you decide.
            </span>
          </div>
          <div className="sched-import-days">
            {pending.map(p => (
              <div key={p.id} className="sched-import-day sched-import-day--new">
                <div className="sched-import-day-head crew-xlsx-row">
                  <span className="sched-import-badge sched-import-badge--new">NEW</span>
                  <span className="sched-import-day-title">{p.name}</span>
                  <span className="sched-import-day-meta">
                    {[p.role, p.department].filter(Boolean).join(' · ')}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
        <div className="sched-import-foot">
          <button className="pm-btn pm-btn--ghost" onClick={onClose}>Decide per row</button>
          <button
            className="pm-btn pm-btn--primary"
            disabled={busy}
            onClick={async () => { setBusy(true); try { await onAllowAll(pending.map(p => p.id)) } finally { setBusy(false) } }}
          >
            {busy ? 'Allowing…' : 'Allow sync for all'}
          </button>
        </div>
      </div>
    </div>
  )
}

// Global rate-calc settings strip (one input)
function RateSettingInput({ label, value, onCommit }) {
  const valStr = String(value)
  const [v, setV] = useState(valStr)
  useEffect(() => setV(valStr), [valStr])
  function blur() {
    const n = parseFloat(String(v).trim())
    if (!Number.isFinite(n) || n <= 0) { setV(valStr); return }   // guard: keep previous
    if (n === value) { setV(valStr); return }
    onCommit(n)
  }
  return (
    <label className="crewd-set-field">
      <span className="crewd-set-label">{label}</span>
      <input
        className="crewd-input crewd-num"
        type="number" min="0" step="any"
        value={v}
        onChange={e => setV(e.target.value)}
        onBlur={blur}
      />
    </label>
  )
}

const RATE_SETTINGS = [
  { key: 'holidayFactor',  label: 'Holiday factor' },
  { key: 'daysPerWeek',    label: 'Days/week' },
  { key: 'hoursPerDay',    label: 'Hours/day' },
  { key: 'sixthDayMult',   label: '6th day ×' },
  { key: 'seventhDayMult', label: '7th day ×' },
  { key: 'otMult',         label: 'OT ×' },
]

// ─── ResourceRow — isolated so local text state never loses focus ─────────────

// Derive unique sorted values for a given field from a resource list
function uniq(arr) { return [...new Set(arr.filter(Boolean))].sort() }

// Shared empty booking map — stable identity for rows with no bookings
const EMPTY_ROW_BOOKINGS = {}
const EMPTY_HIATUSES = []

const ResourceRow = memo(function ResourceRow({
  resource, activeTab, colSpecs, rowBookings = EMPTY_ROW_BOOKINGS,
  shootDateSet,
  onCellMouseDown, onCellMouseEnter,
  onUpdate, onDelete, onMoveUp, onMoveDown, onPhaseToggle,
  typeResources,
  // People database
  people, onCreatePerson, onUpdatePerson, onDeletePerson,
  // Crew details panel
  showDetails = false, rateCalcSettings = null, estEndDate = '',
  canViewRates = true,
  onRowContextMenu = null,
  hiatuses = [],
  starterStatus = null,
  onStarterToggle = null,
}) {
  // Build suggestions from all other resources (for role/dept/etc.)
  const others = typeResources.filter(r => r.id !== resource.id)
  const roleSuggestions   = uniq(others.map(r => r.role))
  const deptSuggestions   = uniq(others.map(r => r.department))
  const catSuggestions    = uniq(others.map(r => r.category))
  const vendorSuggestions = uniq(others.map(r => r.vendor))

  const autoCreatedPersonRef = useRef(null) // person record this row's name-blur created
  const [lName,          setLName]          = useState(resource.name)
  const [lPersonId,      setLPersonId]      = useState(resource.personId)
  const [lRole,          setLRole]          = useState(resource.role)
  const [lCat,           setLCat]           = useState(resource.category)
  const [lDept,          setLDept]          = useState(resource.department)
  const [lContactEmail,  setLContactEmail]  = useState(resource.contactEmail)
  const [lContactPhone,  setLContactPhone]  = useState(resource.contactPhone)

  // Rows managed by the Google Sheet are read-only for sheet-supplied fields.
  const sheetLocked = activeTab === 'crew' && !!resource.sheetSynced

  // People-search dropdown
  const [showPeopleDrop, setShowPeopleDrop] = useState(false)

  useEffect(() => setLName(resource.name),                   [resource.name])
  useEffect(() => setLPersonId(resource.personId),           [resource.personId])
  useEffect(() => setLRole(resource.role),                   [resource.role])
  useEffect(() => setLCat(resource.category),                [resource.category])
  useEffect(() => setLDept(resource.department),             [resource.department])
  useEffect(() => setLContactEmail(resource.contactEmail),   [resource.contactEmail])
  useEffect(() => setLContactPhone(resource.contactPhone),   [resource.contactPhone])

  function commit(field, local, original) {
    if (local !== original) onUpdate(resource.id, field, local)
  }

  // Filtered people for the dropdown (only shown when activeTab === 'crew')
  const filteredPeople = lName.trim().length > 0
    ? people.filter(p => p.name.toLowerCase().includes(lName.toLowerCase()))
    : people

  // Link a person from the dropdown
  function selectPerson(person) {
    setLName(person.name)
    setLPersonId(person.id)
    setShowPeopleDrop(false)
    onUpdate(resource.id, 'name',     person.name)
    onUpdate(resource.id, 'personId', person.id)
    // Auto-fill blank contact fields
    if (!lContactEmail && person.email) {
      setLContactEmail(person.email)
      onUpdate(resource.id, 'contactEmail', person.email)
    }
    if (!lContactPhone && person.phone) {
      setLContactPhone(person.phone)
      onUpdate(resource.id, 'contactPhone', person.phone)
    }
  }

  // On blur: commit name, then either link an exact match or auto-create in DB
  async function handleNameBlur() {
    setShowPeopleDrop(false)
    const trimmed = lName.trim()
    commit('name', trimmed, resource.name)
    if (!trimmed) return

    // Only run people-linking for crew rows
    if (activeTab !== 'crew') return

    // If this row is already linked to a person, update that person's name
    // (rather than creating an orphan duplicate record)
    if (lPersonId) {
      const linked = people.find(p => p.id === lPersonId)
      if (linked && linked.name.toLowerCase() !== trimmed.toLowerCase()) {
        // Check if another person already has this exact name
        const conflict = people.find(p => p.id !== lPersonId && p.name.toLowerCase() === trimmed.toLowerCase())
        if (conflict) {
          // Re-link to the existing person with this name
          setLPersonId(conflict.id)
          onUpdate(resource.id, 'personId', conflict.id)
          if (!lContactEmail && conflict.email) { setLContactEmail(conflict.email); onUpdate(resource.id, 'contactEmail', conflict.email) }
          if (!lContactPhone && conflict.phone) { setLContactPhone(conflict.phone); onUpdate(resource.id, 'contactPhone', conflict.phone) }
          // Typo-fix case: the record this row auto-created moments ago (e.g.
          // "Jhon Smith") would be left orphaned — remove it. person_id links
          // are ON DELETE SET NULL, so this can never delete anyone's row.
          if (onDeletePerson && lPersonId === autoCreatedPersonRef.current) {
            onDeletePerson(lPersonId)
            autoCreatedPersonRef.current = null
          }
        } else {
          // Update the linked person's name in the crew database
          onUpdatePerson(lPersonId, 'name', trimmed)
        }
      }
      return
    }

    // Not yet linked — look for an exact match in the database
    const exact = people.find(p => p.name.toLowerCase() === trimmed.toLowerCase())
    if (exact) {
      if (lPersonId !== exact.id) {
        setLPersonId(exact.id)
        onUpdate(resource.id, 'personId', exact.id)
        // Auto-fill blank contact fields from the linked person
        if (!lContactEmail && exact.email) {
          setLContactEmail(exact.email)
          onUpdate(resource.id, 'contactEmail', exact.email)
        }
        if (!lContactPhone && exact.phone) {
          setLContactPhone(exact.phone)
          onUpdate(resource.id, 'contactPhone', exact.phone)
        }
      }
      return
    }

    // No match — create a new person record and link it
    const newId = await onCreatePerson({
      name:  trimmed,
      email: lContactEmail,
      phone: lContactPhone,
    })
    if (newId) {
      autoCreatedPersonRef.current = newId   // so a typo-fix can clean it up
      setLPersonId(newId)
      onUpdate(resource.id, 'personId', newId)
    }
  }

  // Detail-panel email/phone commits — also sync the linked person record
  function commitEmailValue(v) {
    onUpdate(resource.id, 'contactEmail', v)
    if (lPersonId) onUpdatePerson(lPersonId, 'email', v)
  }

  function commitPhoneValue(v) {
    onUpdate(resource.id, 'contactPhone', v)
    if (lPersonId) onUpdatePerson(lPersonId, 'phone', v)
  }

  const detailRates = showDetails && activeTab === 'crew' && rateCalcSettings
    ? deriveRates(resource, rateCalcSettings)
    : null

  return (
    <Fragment>
      <tr className="gantt-resource-row">
        {/* ── Sticky name cell ─────────────────────────────────────────────────── */}
        <td
          className="pm-g-name"
          onContextMenu={e => {
            if (onRowContextMenu) {
              e.preventDefault()
              const cls = activeTab === 'crew'
                ? crewTabOf(resource.crewClass, resource.isVendorCrew)
                : (resource.equipClass ?? 'ros')
              onRowContextMenu(resource.id, activeTab, cls, resource.name, e.clientX, e.clientY)
            }
          }}
        >
          <div className="gantt-name-cell">
            <div className="gantt-name-fields">
              <div className="gantt-name-input-wrap">
                {activeTab === 'equipment' ? (
                  /* Long kit names wrap onto a second line inside a fixed
                     2-line box, so every row keeps the same height. */
                  <textarea
                    className="gantt-input gantt-input-name gantt-input-name--wrap"
                    value={lName}
                    rows={2}
                    placeholder="Item name"
                    title={lName}
                    onChange={e => setLName(e.target.value.replace(/\n/g, ' '))}
                    onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur() } }}
                    onBlur={handleNameBlur}
                  />
                ) : (
                <input
                  className={`gantt-input gantt-input-name${sheetLocked ? ' is-sheet-locked' : ''}`}
                  value={lName}
                  placeholder="Name"
                  readOnly={sheetLocked}
                  title={sheetLocked ? SHEET_LOCK_TOOLTIP : undefined}
                  onChange={e => { if (sheetLocked) return; setLName(e.target.value); setShowPeopleDrop(true) }}
                  onFocus={() => { if (!sheetLocked) setShowPeopleDrop(true) }}
                  onBlur={sheetLocked ? undefined : handleNameBlur}
                />
                )}
                {activeTab === 'crew' && resource.sheetPending && (
                  <button
                    className="sheet-allow-btn"
                    title="Auto-added from the Google Sheet. Allow sync to keep this row updated from the sheet (it becomes locked here); or just delete the row if they shouldn't be in the tracker."
                    onClick={() => {
                      onUpdate(resource.id, 'sheetSynced', true)
                      onUpdate(resource.id, 'sheetPending', false)
                    }}
                  >
                    ● Allow sync
                  </button>
                )}
                {sheetLocked && (
                  <button
                    className="sheet-live-dot"
                    title="Live from the Google Sheet — fields update on each sync and are locked here. Click to unlink and make this row app-editable again."
                    onClick={() => {
                      if (window.confirm(`Unlink "${resource.name}" from the Google Sheet? The row becomes editable in the app, but the next sheet sync may flag it as changed again.`))
                        onUpdate(resource.id, 'sheetSynced', false)
                    }}
                  >●</button>
                )}
                {lPersonId && (
                  <span className="gantt-person-linked" title="Linked to crew database">●</span>
                )}
                {activeTab === 'crew' && showPeopleDrop && filteredPeople.length > 0 && (
                  <div className="people-dropdown">
                    {filteredPeople.slice(0, 8).map(person => (
                      <div
                        key={person.id}
                        className="people-dropdown-item"
                        onMouseDown={e => { e.preventDefault(); selectPerson(person) }}
                      >
                        <span className="people-dropdown-name">{person.name}</span>
                        {(person.email || person.phone) && (
                          <span className="people-dropdown-meta">
                            {person.email || person.phone}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {activeTab === 'crew' ? (
                <>
                  <input
                    className={`gantt-input gantt-input-role${sheetLocked ? ' is-sheet-locked' : ''}`}
                    value={lRole}
                    placeholder="Role"
                    readOnly={sheetLocked}
                    title={sheetLocked ? SHEET_LOCK_TOOLTIP : undefined}
                    list={`role-${resource.id}`}
                    onChange={e => { if (!sheetLocked) setLRole(e.target.value) }}
                    onBlur={() => { if (!sheetLocked) commit('role', lRole, resource.role) }}
                  />
                  <datalist id={`role-${resource.id}`}>
                    {roleSuggestions.map(s => <option key={s} value={s} />)}
                  </datalist>
                </>
              ) : (
                <>
                  <input
                    className="gantt-input gantt-input-role"
                    value={lCat}
                    placeholder="Category"
                    list={`cat-${resource.id}`}
                    onChange={e => setLCat(e.target.value)}
                    onBlur={() => commit('category', lCat, resource.category)}
                  />
                  <datalist id={`cat-${resource.id}`}>
                    {catSuggestions.map(s => <option key={s} value={s} />)}
                  </datalist>
                </>
              )}
              {activeTab === 'crew' && (
                <>
                  <input
                    className={`gantt-input gantt-input-dept${sheetLocked ? ' is-sheet-locked' : ''}`}
                    value={lDept}
                    placeholder="Department"
                    readOnly={sheetLocked}
                    title={sheetLocked ? SHEET_LOCK_TOOLTIP : undefined}
                    list={`dept-${resource.id}`}
                    onChange={e => { if (!sheetLocked) setLDept(e.target.value) }}
                    onBlur={() => { if (!sheetLocked) commit('department', lDept, resource.department) }}
                  />
                  <datalist id={`dept-${resource.id}`}>
                    {deptSuggestions.map(s => <option key={s} value={s} />)}
                  </datalist>
                </>
              )}
            </div>
            <div className="gantt-name-actions">
              <button className="pm-icon-btn" onClick={() => onMoveUp(resource.id)}   title="Move up">↑</button>
              <button className="pm-icon-btn" onClick={() => onMoveDown(resource.id)} title="Move down">↓</button>
              <button className="pm-icon-btn danger" title="Delete"
                onClick={() => {
                  if (window.confirm(`Delete "${resource.name}"? This cannot be undone.`))
                    onDelete(resource.id)
                }}>✕</button>
            </div>
          </div>
        </td>

        {/* ── Detail columns (spreadsheet panel) ───────────────────────────────── */}
        {showDetails && detailRates && (
          <CrewDetailCells
            resource={resource}
            rates={detailRates}
            onUpdate={onUpdate}
            onCommitEmail={commitEmailValue}
            onCommitPhone={commitPhoneValue}
            estEndDate={estEndDate}
            canViewRates={canViewRates}
            starterStatus={starterStatus}
            onStarterToggle={onStarterToggle}
          />
        )}
        {showDetails && activeTab === 'equipment' && (
          <EquipDetailCells
            resource={resource}
            onUpdate={onUpdate}
            vendorSuggestions={vendorSuggestions}
            hiatuses={hiatuses}
          />
        )}

        {/* ── Day / summary cells ──────────────────────────────────────────────── */}
        {colSpecs.map((spec, specIndex) => {
          if (spec.type === 'summary') {
            return (
              <td key={spec.segKey ?? `sum-${spec.phaseId}`}
                  className="gantt-phase-sum-cell"
                  style={{ '--phase-color': spec.color }}
                  onClick={() => onPhaseToggle(spec.phaseId)}
                  title={`${spec.label} — click to expand`}
              />
            )
          }

          const booking    = rowBookings[spec.dayId ?? spec.date]
          const status     = booking?.status ?? null
          const isShootDay = shootDateSet.has(spec.date)

          const isSubUnit = !!spec.subUnitCategory
          const statusCls = status === 'unavailable' ? 'pm-g-cell--unavail'
                          : status ? `pm-g-cell--${status}` : ''
          const noCater = !!status && booking?.catering === false
          const cls = [
            'pm-g-cell',
            statusCls,
            noCater ? 'pm-g-cell--nocater' : '',
            spec.subUnitCategory === 'prep'      ? 'cell-prep'      : '',
            spec.subUnitCategory === 'splinter'  ? 'cell-splinter'  : '',
            spec.subUnitCategory === 'rehearsal' ? 'cell-rehearsal' : '',
            spec.subUnitCategory === 'other'     ? 'cell-other'     : '',
            spec.shootDay?.isNonShootDay && !isSubUnit ? 'cell-nonshoot' : '',
            spec.isHiatus  ? 'cell-hiatus'   : '',
            spec.isWeekend ? 'cell-weekend'  : '',
            spec.isToday   ? 'cell-today'    : '',
            !isShootDay && !isSubUnit ? 'cell-no-shoot' : '',
          ].filter(Boolean).join(' ')

          const unitLabel = spec.subUnitCategory === 'prep'      ? 'Prep'
                          : spec.subUnitCategory === 'splinter'  ? 'Splinter'
                          : spec.subUnitCategory === 'rehearsal' ? 'Rehearsal'
                          : spec.subUnitCategory === 'other'     ? 'Other'
                          : null

          return (
            <td
              key={spec.dayId ?? spec.date}
              className={cls}
              data-cell={`${resource.id}|${spec.dayId ?? spec.date}`}
              onMouseDown={e => { e.preventDefault(); onCellMouseDown(resource.id, spec.date, spec.dayId, specIndex, e.currentTarget) }}
              onMouseEnter={e => onCellMouseEnter(resource.id, spec.date, spec.dayId, specIndex, e.currentTarget, e.buttons)}
              title={
                unitLabel
                  ? (status ? `${unitLabel}: ${status}` : `${unitLabel} unit — click to assign`)
                  : status
                    ? `${status.charAt(0).toUpperCase() + status.slice(1)}${noCater ? ' · working, no catering (O)' : ''} — drag to paint more`
                    : (isShootDay || !spec.isWeekend)
                      ? 'Click or drag to paint'
                      : 'Click to mark (weekend — drag skips this)'
              }
            >
              {status && <span className="gantt-cell-icon">
                {PAINT_MODES.find(m => m.value === status)?.icon ?? ''}
              </span>}
            </td>
          )
        })}
      </tr>

    </Fragment>
  )
})

// ─── Main component ───────────────────────────────────────────────────────────

// Pick which equipment categories go into the Excel export. Run of Show and
// Additional always go on the one sheet, as separate sections.
function EquipmentExportModal({ production, resources, bookings, shootDays, onClose }) {
  const cats = useMemo(() => equipmentCategories(resources), [resources])
  const [picked, setPicked] = useState(() => new Set(cats.map(c => c.category)))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(null)
  const toggle = c => setPicked(prev => { const n = new Set(prev); n.has(c) ? n.delete(c) : n.add(c); return n })
  const count = cats.filter(c => picked.has(c.category)).reduce((n, c) => n + c.ros + c.additional, 0)
  async function run() {
    setBusy(true); setErr(null)
    try {
      await exportEquipmentXLSX({ production, resources, bookings, shootDays, categories: cats.map(c => c.category).filter(c => picked.has(c)) })
      onClose()
    } catch (e) { console.error('[equipment export]', e); setErr(e.message || 'Export failed'); setBusy(false) }
  }
  return (
    <div className="sched-import-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="sched-import-modal equip-export-modal">
        <div className="sched-import-head">
          <h2 className="sched-import-title">Export equipment to Excel</h2>
          <button className="sched-import-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="sched-import-body">
          <div className="sched-import-tip">
            One sheet with a day-by-day calendar. Run of Show and Additional equipment are separate sections, each with a subtotal. Choose the categories to include.
          </div>
          {cats.length === 0 ? (
            <div className="sched-import-status">No equipment yet.</div>
          ) : (
            <>
              <div className="equip-export-all">
                <button className="sched-import-link" onClick={() => setPicked(new Set(cats.map(c => c.category)))}>Select all</button>
                <button className="sched-import-link" onClick={() => setPicked(new Set())}>Clear</button>
              </div>
              <div className="equip-export-list">
                {cats.map(c => (
                  <label key={c.category} className="equip-export-row">
                    <input type="checkbox" checked={picked.has(c.category)} onChange={() => toggle(c.category)} />
                    <span className="equip-export-cat">{c.category}</span>
                    <span className="equip-export-n">{c.ros > 0 && `${c.ros} run of show`}{c.ros > 0 && c.additional > 0 && ' · '}{c.additional > 0 && `${c.additional} additional`}</span>
                  </label>
                ))}
              </div>
            </>
          )}
          {err && <div className="sched-import-error">{err}</div>}
        </div>
        <div className="sched-import-foot">
          <button className="pm-btn pm-btn--ghost" onClick={onClose}>Cancel</button>
          <button className="pm-btn pm-btn--primary" disabled={busy || count === 0} onClick={run}>
            {busy ? 'Exporting…' : `Export ${count} item${count === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  )
}

export default function CrewGantt({ production, shootDays, mode = 'both', onUpdateProduction, canViewRates = true }) {
  const [activeTab, setActiveTab] = useState(() =>
    localStorage.getItem('fm_gantt_tab') ?? 'crew'
  )
  const [detailsOpen, setDetailsOpen] = useState(() =>
    localStorage.getItem('fm_gantt_details_open') === '1'
  )
  const [search, setSearch] = useState('')
  const [crewClassTab, setCrewClassTab] = useState(() => {
    const saved = localStorage.getItem('fm_gantt_crew_class')
    return CREW_TABS.includes(saved) ? saved : 'fulltime'
  })
  const [equipExportOpen, setEquipExportOpen] = useState(false)
  const [equipClassTab, setEquipClassTab] = useState(() => {
    const saved = localStorage.getItem('fm_gantt_equip_class')
    return saved === 'ros' || saved === 'additional' ? saved : 'ros'
  })

  // Effective type + class filter — the single place (mode, activeTab, class tabs)
  // is resolved. Everything below filters/renders off these two values.
  //   mode='equipment' → equipment only, Run of Show | Additional sub-tabs (equipClassTab)
  //   mode='crew'      → crew only, Full-Time | Additional sub-tabs (crewClassTab)
  //   mode='both'      → legacy Crew | Equipment sub-tabs (activeTab)
  const effTab = mode === 'equipment' ? 'equipment'
               : mode === 'crew'      ? 'crew'
               : activeTab
  const classFilter = mode === 'crew'      ? crewClassTab
                    : mode === 'equipment' ? equipClassTab
                    : null

  // Details panel — crew and equipment modes. The panel itself is open to
  // everyone; canViewRates only controls whether the crew money columns /
  // rate settings show.
  const showDetails = (mode === 'crew' || mode === 'equipment') && detailsOpen
  const rateCalcSettings = useMemo(() => getRateCalc(production), [production])
  const extraCols = showDetails ? detailColCount(effTab, canViewRates) : 0

  function toggleDetails() {
    setDetailsOpen(open => {
      const next = !open
      localStorage.setItem('fm_gantt_details_open', next ? '1' : '0')
      return next
    })
  }
  const [expandedPhases, setExpandedPhases] = useState(() => {
    try {
      const saved = localStorage.getItem('fm_gantt_phases')
      return saved ? JSON.parse(saved) : { prep: true, shoot: true, wrap: true }
    } catch { return { prep: true, shoot: true, wrap: true } }
  })
  const [paintMode,      setPaintMode]      = useState('booked')   // the selected brush
  const [isDragging,     setIsDragging]     = useState(false)
  const [hidePastDays,   setHidePastDays]   = useState(() =>
    localStorage.getItem('fm_gantt_hidepast') === '1'
  )

  const isDraggingRef   = useRef(false)
  const dragActionRef   = useRef(paintMode)   // the status being applied for the current drag
  const paintedInDrag   = useRef(new Set())   // keys painted this drag session
  const pendingOpsRef   = useRef([])          // ops accumulated this drag, committed on mouse-up
  const lastPaintedRef  = useRef(null)        // { resourceId, specIndex } of the last MAIN-unit cell painted this drag
  const scrollRef       = useRef(null)        // gantt-scroll container
  const scrollInterval  = useRef(null)
  const dirtyResources  = useRef(new Set())   // resource IDs whose bookings changed via painting
  const paintModeRef    = useRef(paintMode)   // mirror of paintMode for []-stable callbacks
  const [rowMenu, setRowMenu] = useState(null) // { resourceId, crewClass, name, x, y }
  // eslint-disable-next-line react-hooks/refs -- latest-value ref, read only in event handlers
  paintModeRef.current  = paintMode
  const prevRowMapsRef  = useRef({})          // per-resource booking-map identity cache
  const latestRef       = useRef({})          // latest store fns + derived data for []-stable callbacks
  // Onboarding checkboxes shared with the New Starters page
  const { statuses: starterStatuses, updateStatus: updateStarterStatus } = useNewStartersStore()

  const {
    loading, error,
    resources, bookings,
    addResource, deleteResource, updateResource,
    importResources,
    setBooking,
    applyPaintOps,
    moveResourceUp, moveResourceDown,
  } = useCrewStore()

  const {
    people,
    findOrCreatePerson,
    updatePerson: updateCrewPerson,
    deletePerson: deleteCrewPerson,
  } = useCrewPeopleStore()

  const importFileRef = useRef(null)
  const [importMsg, setImportMsg] = useState(null)  // null | { count, type }
  const [xlsxDiff, setXlsxDiff]   = useState(null)  // null | { newPeople, changed, unchangedCount }
  const [sheetBusy, setSheetBusy] = useState(false)
  const importSourceRef = useRef('xlsx')   // 'xlsx' | 'sheet' — which flow opened the diff modal
  const [pendingDismissed, setPendingDismissed] = useState(false)

  // Pull the crew tracker Google Sheet (read server-side via the service
  // account) and run it through the same diff-approval flow as an Excel upload.
  async function handleSheetSync() {
    if (sheetBusy) return
    let url = production.crewSheetUrl
    if (!url) {
      url = window.prompt(
        'Paste the Google Sheet link for this production’s crew tracker.\n' +
        'It will be saved so next time is one click. The sheet must be shared ' +
        'with the service account email (Viewer is enough).'
      )
      if (!url?.trim()) return
      url = url.trim()
      onUpdateProduction?.('crewSheetUrl', url)
      // Give the optimistic DB write a moment — the edge function reads the
      // saved link from the production row.
      await new Promise(r => setTimeout(r, 600))
    }
    setSheetBusy(true)
    try {
      const { data, error } = await supabase.functions.invoke('crew-sheet-sync', {
        body: { productionId: production.id },
      })
      if (error || data?.error) {
        let detail = data?.error ?? null
        if (!detail && error?.context && typeof error.context.json === 'function') {
          try { detail = (await error.context.json())?.error ?? null } catch { /* ignore */ }
        }
        window.alert(detail ?? error?.message ?? 'Sheet sync failed.')
        return
      }
      const people = parseCrewSheetGrid(data.values, data.formulas)
      if (!people.length) {
        window.alert('No crew rows found in the sheet.')
        return
      }
      importSourceRef.current = 'sheet'
      setXlsxDiff(buildCrewImportDiff(people, resources.filter(r => r.type === 'crew')))
    } catch (err) {
      if (err?.code === 'TEMPLATE_MISMATCH') {
        window.alert("The sheet doesn't match the crew tracker template (header row 3 needs Name / Role / Weekly Rate in the usual columns).")
      } else {
        console.error('[crew sheet sync]', err)
        window.alert(`Sheet sync failed: ${err?.message ?? err}`)
      }
    } finally {
      setSheetBusy(false)
    }
  }

  const today = todayStr()

  // ── Derived data ───────────────────────────────────────────────────────────

  const hasPhases = PHASES.some(p => production[p.startKey] && production[p.endKey])

  // date → main shootDay map (for column labels — main unit only)
  // date → [subUnit, ...] map — prep, splinter, rehearsal AND other units get their own columns
  const { dateMap, subUnitsByDate, shootDateSet } = useMemo(() => {
    const dateMap = {}
    const subUnitsByDate = {}
    for (const sd of shootDays) {
      if (!sd.date) continue
      if (sd.dayCategory === 'main') dateMap[sd.date] = sd
      if (sd.dayCategory === 'prep' || sd.dayCategory === 'splinter' || sd.dayCategory === 'rehearsal' || sd.dayCategory === 'other') {
        if (!subUnitsByDate[sd.date]) subUnitsByDate[sd.date] = []
        subUnitsByDate[sd.date].push(sd)
      }
    }
    // Set of shoot-day dates that are NOT non-shoot (drag-paint skips others)
    const shootDateSet = new Set(
      shootDays.filter(sd => !sd.isNonShootDay).map(sd => sd.date)
    )
    return { dateMap, subUnitsByDate, shootDateSet }
  }, [shootDays])

  const colSpecs = useMemo(() => {
    let specs = hasPhases
      ? buildColSpecs(production, expandedPhases, dateMap, today, subUnitsByDate)
      : []
    if (hidePastDays) {
      specs = specs.filter(spec => spec.type === 'summary' || spec.date >= today)
    }
    return specs
  }, [hasPhases, production, expandedPhases, dateMap, today, subUnitsByDate, hidePastDays])

  // Per-resource booking lookup maps, keyed WITHIN each row by `dayId ?? date`
  // (the global map used `${resourceId}:${dayId ?? date}`). A row's map keeps
  // its identity when that resource's bookings didn't change — optimistic store
  // updates preserve object identity for untouched bookings, so an optimistic
  // paint only produces a new sub-map for the painted resource and memoized
  // rows elsewhere skip re-rendering.
  const bookingsByResource = useMemo(() => {
    /* eslint-disable react-hooks/refs -- identity cache: the ref only memoises
       the previous result so unchanged rows keep the same object identity */
    const grouped = {}
    for (const b of bookings) (grouped[b.resourceId] ??= []).push(b)
    const out = {}
    const prev = prevRowMapsRef.current
    for (const rid in grouped) {
      const list = grouped[rid]
      const old = prev[rid]
      if (old && old.__list.length === list.length && old.__list.every((x, i) => x === list[i])) {
        out[rid] = old            // unchanged → keep identity
      } else {
        const m = { __list: list }
        for (const b of list) m[b.dayId ?? b.date] = b
        out[rid] = m
      }
    }
    prevRowMapsRef.current = out
    return out
    /* eslint-enable react-hooks/refs */
  }, [bookings])

  // ── Autocomplete suggestions from existing values ─────────────────────────

  // All resources of each type — passed to rows for suggestions + name autofill
  const crewResources  = useMemo(() => resources.filter(r => r.type === 'crew'),      [resources])
  const equipResources = useMemo(() => resources.filter(r => r.type === 'equipment'), [resources])

  // Keep the "latest" snapshot current so []-stable callbacks below can read
  // frequently-changing values without taking them as deps (which would churn
  // the callback identities and re-render every memoized row).
  // eslint-disable-next-line react-hooks/refs -- latest-value ref, read only in event handlers
  latestRef.current = {
    resources, bookings, shootDays,
    colSpecs, shootDateSet, bookingsByResource,
    setBooking, applyPaintOps,
    updateResource, deleteResource,
    moveResourceUp, moveResourceDown,
    findOrCreatePerson, updateCrewPerson, deleteCrewPerson,
    updateStarterStatus,
  }

  // ── Filter + group resources ───────────────────────────────────────────────

  // Search spans BOTH sub-tabs (Full-Time + Additional / Run of Show +
  // Additional): while it has text the class filter is ignored and each
  // group heading says which tab the rows belong to.
  const q = search.trim().toLowerCase()
  const qDigits = q.replace(/\D/g, '')
  const classOf = r => effTab === 'crew' ? crewTabOf(r.crewClass, r.isVendorCrew) : (r.equipClass ?? 'ros')
  const CLASS_ORDER = effTab === 'crew' ? CREW_TABS : ['ros', 'additional']
  const CLASS_LABEL = effTab === 'crew'
    ? CREW_TAB_LABEL
    : { ros: 'Run of Show', additional: 'Additional' }
  function matchesSearch(r) {
    const text = [r.name, r.role, r.department, r.category, r.contactEmail, r.contactPhone, r.vendor]
      .filter(Boolean).join('\n').toLowerCase()
    if (text.includes(q)) return true
    // Phone numbers: ignore spaces / dashes / brackets on both sides
    return qDigits.length >= 3 && String(r.contactPhone ?? '').replace(/\D/g, '').includes(qDigits)
  }

  const filtered = resources.filter(r =>
    r.type === effTab &&
    (q ? matchesSearch(r) : (!classFilter || classOf(r) === classFilter))
  )
  const groupKey = effTab === 'crew' ? 'department' : 'category'
  const FALLBACK = effTab === 'crew' ? 'Unassigned' : 'Uncategorised'

  const groupMap = {}
  for (const r of filtered) {
    const dept = r[groupKey].trim() || FALLBACK
    const cls = q ? classOf(r) : ''
    const key = `${cls}\u0000${dept}`
    if (!groupMap[key]) groupMap[key] = { cls, dept, rows: [] }
    groupMap[key].rows.push(r)
  }
  const groups = Object.values(groupMap).sort((a, b) => {
    if (a.cls !== b.cls) return CLASS_ORDER.indexOf(a.cls) - CLASS_ORDER.indexOf(b.cls)
    if (a.dept === FALLBACK) return 1
    if (b.dept === FALLBACK) return -1
    if (effTab === 'crew') {
      const pa = deptPriority(a.dept), pb = deptPriority(b.dept)
      if (pa !== pb) return pa - pb
    }
    return a.dept.localeCompare(b.dept)
  }).map(g => [q ? `${CLASS_LABEL[g.cls] ?? g.cls} · ${g.dept}` : g.dept, g.rows])

  // ── Phase toggle ───────────────────────────────────────────────────────────

  const togglePhase = useCallback(phaseId => {
    setExpandedPhases(s => {
      const next = { ...s, [phaseId]: !s[phaseId] }
      localStorage.setItem('fm_gantt_phases', JSON.stringify(next))
      return next
    })
  }, [])

  function collapseBeforeToday() {
    setExpandedPhases(prev => {
      const next = { ...prev }
      for (const phase of PHASES) {
        const end = production[phase.endKey]
        if (end && end < today) next[phase.id] = false
      }
      localStorage.setItem('fm_gantt_phases', JSON.stringify(next))
      return next
    })
    // After React re-renders, scroll the gantt to today's column
    setTimeout(() => {
      const todayTh = scrollRef.current?.querySelector('th.is-today')
      if (todayTh && scrollRef.current) {
        const containerRect = scrollRef.current.getBoundingClientRect()
        const thRect = todayTh.getBoundingClientRect()
        scrollRef.current.scrollLeft += thRect.left - containerRect.left - 200
      }
    }, 50)
  }

  function switchTab(tab) {
    setActiveTab(tab)
    localStorage.setItem('fm_gantt_tab', tab)
  }

  function switchCrewClassTab(cls) {
    setCrewClassTab(cls)
    localStorage.setItem('fm_gantt_crew_class', cls)
  }

  function switchEquipClassTab(cls) {
    setEquipClassTab(cls)
    localStorage.setItem('fm_gantt_equip_class', cls)
  }

  function handleAddResource() {
    if (effTab === 'crew' && classFilter) {
      addResource(effTab, crewTabFields(classFilter))
    } else if (effTab === 'equipment' && classFilter) {
      addResource(effTab, { equipClass: classFilter })
    } else {
      addResource(effTab, {})
    }
  }

  // ── Keyboard shortcuts ─────────────────────────────────────────────────────

  useEffect(() => {
    function onKey(e) {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      switch (e.key.toLowerCase()) {
        case 'c':      setPaintMode('booked');      break
        case 'h':      setPaintMode('hold');        break
        case 'v':      setPaintMode('unavailable'); break
        case 'x':      setPaintMode('cancelled');   break
        case 'escape': setPaintMode(null);          break  // clear
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ── Drag-paint logic ───────────────────────────────────────────────────────
  //
  // On mousedown we decide the drag action for the entire drag session:
  //   • If the cell already has the same status as paintMode → clear it (toggle off)
  //   • Otherwise → apply paintMode
  // This means clicking an already-confirmed cell auto-clears it without
  // having to switch to the Clear brush.
  //
  // mouseenter during drag only paints shoot days; non-shoot days are skipped
  // (they can still be painted by a discrete single click / mousedown).

  // Paint one cell with the current drag action (dedupe + hire-date dirty
  // tracking). Reads everything through refs so the callers stay []-stable.
  //
  // During a drag nothing touches React state: the cell's class is flipped
  // directly on the DOM for instant feedback and the op is queued; mouse-up
  // commits every op in one state update + bulk DB writes (applyPaintOps).
  const paintCell = useCallback((resourceId, date, dayId = null, el = null) => {
    const key = dayId ? `${resourceId}:${dayId}` : `${resourceId}:${date}`
    if (paintedInDrag.current.has(key)) return
    paintedInDrag.current.add(key)
    const status = dragActionRef.current
    // Only track dirty resources for hire-date sync when painting booked/clear
    // on a main-unit cell. Painting cancelled/unavailable/hold triggers no hire-date update,
    // which avoids a race condition where the hire-date DB write triggers a
    // realtime reload that races with the (still in-flight) booking INSERT.
    {
      const res = latestRef.current.resources.find(r => r.id === resourceId)
      const isEquip = res?.type === 'equipment'
      // Equipment: the gantt drives the hire window outright, so booked, hold
      // and clear all resync the From/To dates — on main AND prep/splinter
      // columns alike. Crew: main-unit booked/clear only (a hold isn't a
      // hire, and sub-unit assignments aren't the hire range), and fulltime
      // crew never sync — their dates are the source of truth for the weekday
      // auto-fill (feedback loop).
      const syncs = isEquip
        ? (status === 'booked' || status === 'hold' || status === null)
        : (!dayId && (status === 'booked' || status === null))
      if (syncs && (isEquip || (res?.crewClass ?? 'additional') !== 'fulltime')) {
        dirtyResources.current.add(resourceId)
      }
    }
    pendingOpsRef.current.push({ resourceId, date, dayId, status })

    // Instant visual feedback without a render. Gap-interpolated cells (no
    // element at hand) are looked up by their data-cell key; the post-commit
    // render replaces all of this with the real cell markup.
    const cell = el ?? scrollRef.current?.querySelector(
      `td[data-cell="${CSS.escape(`${resourceId}|${dayId ?? date}`)}"]`
    )
    // Class-only mutation: React re-writes className for every cell whose
    // booking actually changed on commit, so this never drifts; touching the
    // cell's children here would corrupt React's reconciliation. (Status icons
    // therefore appear on mouse-up, colors immediately.)
    if (cell) {
      cell.className = cell.className.replace(/\s*pm-g-cell--\S+/g, '')
      if (status) {
        cell.className += ` pm-g-cell--${status === 'unavailable' ? 'unavail' : status}`
      }
    }
  }, [])

  const handleRowContextMenu = useCallback((resourceId, rowType, cls, name, x, y) => {
    setRowMenu({ resourceId, rowType, cls, name, x: Math.min(x, window.innerWidth - 220), y: Math.min(y, window.innerHeight - 90) })
  }, [])

  // Close the row menu on any outside click / Escape
  useEffect(() => {
    if (!rowMenu) return
    const close = () => setRowMenu(null)
    const onKey = e => { if (e.key === 'Escape') setRowMenu(null) }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey) }
  }, [rowMenu])

  const handleCellMouseDown = useCallback((resourceId, date, dayId = null, specIndex = -1, el = null) => {
    isDraggingRef.current = true
    paintedInDrag.current = new Set()
    pendingOpsRef.current = []
    setIsDragging(true)

    const brush    = paintModeRef.current
    const existing = latestRef.current.bookingsByResource[resourceId]?.[dayId ?? date]
    // Toggle off by re-clicking only for non-cancelled statuses.
    // Cancelled cells must not be wiped by an accidental second click — use
    // the Clear brush (Esc) to explicitly remove a cancelled booking.
    const sameStatus = existing?.status === brush
    dragActionRef.current = (sameStatus && brush !== 'cancelled') ? null : brush

    paintCell(resourceId, date, dayId, el)
    // Anchor gap filling at the starting cell (main-unit day cells only)
    lastPaintedRef.current = (!dayId && specIndex >= 0) ? { resourceId, specIndex } : null
  }, [paintCell])

  const handleCellMouseEnter = useCallback((resourceId, date, dayId = null, specIndex = -1, el = null, buttons = null) => {
    if (!isDraggingRef.current) return
    // Button released outside the window: no mouseup ever fired. Commit the
    // orphaned drag now instead of painting with the button up.
    if (buttons === 0) { stopDragRef.current(); return }
    const { colSpecs, shootDateSet } = latestRef.current

    // Sub-unit (dayId) cells: always paintable on drag, no gap interpolation.
    if (dayId) {
      paintCell(resourceId, date, dayId, el)
      lastPaintedRef.current = null
      return
    }

    // Main-unit cell. Fast drags skip mouseenter events — when we're still on
    // the row we last painted, fill every main-unit day cell between the last
    // spec index and this one (exclusive → inclusive), in order. Summary
    // columns and sub-unit columns are skipped. A drag paints weekdays and
    // shoot days; weekends that aren't shoot days need a deliberate single
    // click (productions often have no generated shoot_days rows at all, so
    // the old shoot-days-only rule made drags paint nothing there).
    const dragPaintable = spec =>
      spec && spec.type === 'day' && !spec.dayId && !spec.isHiatus &&
      (shootDateSet.has(spec.date) || !spec.isWeekend)
    const last = lastPaintedRef.current
    const from = (last && last.resourceId === resourceId && specIndex >= 0 &&
                  last.specIndex !== specIndex && colSpecs[last.specIndex] && colSpecs[specIndex])
      ? last.specIndex
      : specIndex   // no valid anchor → just this cell

    if (specIndex >= 0 && colSpecs[specIndex]) {
      const step = specIndex >= from ? 1 : -1
      for (let i = from === specIndex ? specIndex : from + step; ; i += step) {
        const spec = colSpecs[i]
        if (dragPaintable(spec)) {
          paintCell(resourceId, spec.date, null, i === specIndex ? el : null)
        }
        if (i === specIndex) break
      }
      lastPaintedRef.current = { resourceId, specIndex }
    } else {
      // No spec index available — mirror the single-cell behaviour
      const dow = new Date(`${date}T00:00:00`).getDay()
      if (shootDateSet.has(date) || (dow !== 0 && dow !== 6)) paintCell(resourceId, date, null, el)
      lastPaintedRef.current = null
    }
  }, [paintCell])

  // Stop drag on mouseup anywhere in the window. Releasing the button OUTSIDE
  // the window delivers no mouseup, so the drag is also finished on window
  // blur and whenever a mouseenter arrives with no button held (see below) —
  // otherwise the orphaned ops would be discarded by the next mousedown.
  const stopDragRef = useRef(() => {})
  useEffect(() => {
    function stop() {
      if (!isDraggingRef.current) return
      isDraggingRef.current = false
      setIsDragging(false)
      clearInterval(scrollInterval.current)
      paintedInDrag.current = new Set()
      lastPaintedRef.current = null
      // Commit the whole drag at once: one state update, bulk DB writes
      const ops = pendingOpsRef.current
      pendingOpsRef.current = []
      latestRef.current.applyPaintOps(ops)
    }
    stopDragRef.current = stop
    window.addEventListener('mouseup', stop)
    window.addEventListener('blur', stop)
    return () => {
      window.removeEventListener('mouseup', stop)
      window.removeEventListener('blur', stop)
      stop()   // unmount mid-drag: commit rather than lose the painted ops
    }
  }, [])

  // ── Direction 1: Paint → Hire dates ───────────────────────────────────────
  // When drag ends (isDragging becomes false), compute min/max 'booked' main-unit
  // date for each painted resource and update their hire start/end if changed.

  useEffect(() => {
    if (isDragging) return
    const toSync = [...dirtyResources.current]
    if (!toSync.length) return
    dirtyResources.current = new Set()

    for (const resourceId of toSync) {
      const res0 = resources.find(r => r.id === resourceId)
      const isEquip0 = res0?.type === 'equipment'
      const countedStatuses = isEquip0 ? ['booked', 'hold'] : ['booked']
      const myBookedDates = bookings
        .filter(b => b.resourceId === resourceId && countedStatuses.includes(b.status) && (isEquip0 || !b.dayId))
        .map(b => b.date)
        .sort()
      const newStart = myBookedDates[0] ?? ''
      const newEnd   = myBookedDates[myBookedDates.length - 1] ?? ''
      const resource = resources.find(r => r.id === resourceId)
      if (!resource) continue
      if (newStart !== (resource.hireStartDate ?? '')) updateResource(resourceId, 'hireStartDate', newStart || null)
      if (newEnd   !== (resource.hireEndDate   ?? '')) updateResource(resourceId, 'hireEndDate',   newEnd   || null)
    }
  }, [bookings, isDragging])   // eslint-disable-line react-hooks/exhaustive-deps

  // ── Auto-scroll when dragging near edges ───────────────────────────────────

  function handleScrollAreaMouseMove(e) {
    if (!isDraggingRef.current) return
    const container = scrollRef.current
    if (!container) return
    const rect   = container.getBoundingClientRect()
    const EDGE   = 80
    const SPEED  = 10

    clearInterval(scrollInterval.current)

    if (e.clientX > rect.right - EDGE) {
      scrollInterval.current = setInterval(() => {
        container.scrollLeft += SPEED
      }, 16)
    } else if (e.clientX < rect.left + EDGE) {
      scrollInterval.current = setInterval(() => {
        container.scrollLeft -= SPEED
      }, 16)
    }
  }

  function handleScrollAreaMouseLeave() {
    clearInterval(scrollInterval.current)
  }

  // ── CSV import / export ────────────────────────────────────────────────────

  const CREW_HEADERS  = ['Name','Role','Department','Email','Phone','Cost Amount','Cost Type (daily/weekly)','Week Type (5day/3day)','Vendor Crew (yes/no)','Vendor Company','Notes']
  const EQUIP_HEADERS = ['Name','Category','Supplier','PO Number','Cost Amount','Cost Type (daily/weekly)','Notes']

  function downloadTemplate() {
    const headers = effTab === 'crew' ? CREW_HEADERS : EQUIP_HEADERS
    const example = effTab === 'crew'
      ? ['Jane Smith','Director of Photography','Camera','jane@example.com','+44 7700 900000','850','daily','5day','no','','']
      : ['ARRI ALEXA 35','Camera','Panavision Ltd','PO-1234','1500','daily','']
    const csv = [headers, example].map(r => r.map(c => `"${c}"`).join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const url  = URL.createObjectURL(blob)
    const a    = document.createElement('a')
    a.href     = url
    a.download = effTab === 'crew' ? 'crew_template.csv' : 'equipment_template.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  async function handleImportFile(e) {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''

    // Cap import size — a crafted/corrupt file shouldn't be able to hang the
    // tab (a real crew sheet is well under a megabyte).
    if (file.size > 20 * 1024 * 1024) {
      alert('File is too large to import (20 MB max).')
      return
    }

    // Crew tracker Excel template → parse, diff against existing crew, and
    // open the approval modal instead of the straight CSV import.
    if (/\.xlsx$/i.test(file.name)) {
      if (effTab !== 'crew') {
        alert('Excel import is only available on the Crew Tracker.')
        return
      }
      try {
        const people = await parseCrewXlsx(file)
        if (!people.length) {
          alert('No crew rows found in this Excel file.')
          return
        }
        const crew = resources.filter(r => r.type === 'crew')
        importSourceRef.current = 'xlsx'
        setXlsxDiff(buildCrewImportDiff(people, crew))
      } catch (err) {
        if (err?.code === 'TEMPLATE_MISMATCH') {
          alert("This Excel doesn't match the crew tracker template.")
        } else {
          console.error('[crew xlsx import]', err)
          alert(`Could not read Excel file: ${err?.message ?? err}`)
        }
      }
      return
    }

    const text = await file.text()
    const rows  = parseCSV(text)
    if (rows.length < 2) return   // header only

    const [header, ...dataRows] = rows
    const h = header.map(s => s.toLowerCase())

    let mapped
    if (effTab === 'crew') {
      mapped = dataRows.map(r => ({
        name:          r[h.indexOf('name')]            ?? '',
        role:          r[h.indexOf('role')]            ?? '',
        department:    r[h.indexOf('department')]      ?? '',
        contactEmail:  r[h.indexOf('email')]           ?? '',
        contactPhone:  r[h.indexOf('phone')]           ?? '',
        costAmount:    r[h.findIndex(x => x.includes('cost amount'))] ?? '',
        costType:      (r[h.findIndex(x => x.includes('cost type'))] ?? '').toLowerCase().includes('week') ? 'weekly' : 'daily',
        weekType:      (r[h.findIndex(x => x.includes('week type'))] ?? '').includes('3') ? '3day' : '5day',
        isVendorCrew:  (r[h.findIndex(x => x.includes('vendor crew'))] ?? '').toLowerCase() === 'yes',
        vendor:        r[h.findIndex(x => x.includes('vendor company'))] ?? '',
        notes:         r[h.indexOf('notes')]           ?? '',
      })).filter(r => r.name)
    } else {
      mapped = dataRows.map(r => ({
        name:       r[h.indexOf('name')]           ?? '',
        category:   r[h.indexOf('category')]       ?? '',
        vendor:     r[h.indexOf('supplier')]       ?? '',
        poNumber:   r[h.findIndex(x => x.includes('po'))] ?? '',
        costAmount: r[h.findIndex(x => x.includes('cost amount'))] ?? '',
        costType:   (r[h.findIndex(x => x.includes('cost type'))] ?? '').toLowerCase().includes('week') ? 'weekly' : 'daily',
        notes:      r[h.indexOf('notes')]          ?? '',
      })).filter(r => r.name)
    }

    if (!mapped.length) return

    const inserted = await importResources(
      effTab,
      mapped,
      effTab === 'crew' && classFilter      ? { crewClass: crewTabFields(classFilter).crewClass }
      : effTab === 'equipment' && classFilter ? { equipClass: classFilter }
      : {},
    )
    setImportMsg({ count: inserted.length, type: effTab })
    setTimeout(() => setImportMsg(null), 4000)
  }

  // Apply an approved crew tracker Excel import: insert the checked NEW people
  // (into the active sub-tab's class) and write the checked CHANGED fields.
  async function applyXlsxImport(selectedNew, selectedChanged) {
    const fromSheet  = importSourceRef.current === 'sheet'
    const matchedIds = xlsxDiff?.matchedIds ?? []
    const syncedIds  = []   // rows to flag sheet_synced after a sheet apply
    setXlsxDiff(null)
    let applied = 0

    // Changed people: per-field updates. updateResource handles numeric-null
    // columns and triggers the fulltime booking sync on hire-date changes.
    for (const entry of selectedChanged) {
      for (const ch of entry.changes) {
        if (ch.field === 'crewTab') {
          const f = crewTabFields(ch.value)
          updateResource(entry.resource.id, 'crewClass', f.crewClass)
          updateResource(entry.resource.id, 'isVendorCrew', f.isVendorCrew)
          continue
        }
        updateResource(entry.resource.id, ch.field, ch.to)
      }
      // When BOTH hire dates change in one import, the per-field syncs above
      // each saw a half-stale range — run one final authoritative sync with
      // the resolved final dates.
      const dateChanges = entry.changes.filter(c => c.field === 'hireStartDate' || c.field === 'hireEndDate')
      if (dateChanges.length && (entry.resource.crewClass ?? 'additional') === 'fulltime') {
        const finalStart = entry.changes.find(c => c.field === 'hireStartDate')?.to ?? entry.resource.hireStartDate
        const finalEnd   = entry.changes.find(c => c.field === 'hireEndDate')?.to   ?? entry.resource.hireEndDate
        if (finalStart) {
          try {
            await syncFulltimeBookings(supabase, entry.resource.id, finalStart, finalEnd || null)
          } catch (err) {
            console.error('[xlsx import] booking sync failed for', entry.resource.name, err)
          }
        }
      }
      applied++
    }

    // New people: bulk insert with the full detail field set — each onto the
    // tab its sheet section says (Full-Time / Additional / Vendor), else the
    // active tab.
    if (selectedNew.length) {
      const byTab = new Map()
      for (const p of selectedNew) {
        const tab = p.crewClass ? crewTabOf(p.crewClass, p.vendor) : (classFilter ?? 'additional')
        if (!byTab.has(tab)) byTab.set(tab, [])
        byTab.get(tab).push(p)
      }
      for (const [tab, people] of byTab) {
        const { crewClass, isVendorCrew } = crewTabFields(tab)
        const rows = people.map(p => ({
          name:            p.name,
          role:            p.role,
          department:      p.department,
          contactEmail:    p.email,
          contactPhone:    p.phone,
          agent:           p.agent,
          taxStatus:       p.taxStatus,
          boxPw:           p.boxPw ?? '',
          carAllowance:    p.carAllowance ?? '',
          otRate:          p.otOverride ?? '',
          sixthDayRate:    p.sixthOverride ?? '',
          seventhDayRate:  p.seventhOverride ?? '',
          dealMemoEmailed: p.dealMemoEmailed,
          dealMemoDrafted: p.dealMemoDrafted,
          dealMemoSent:    p.dealMemoSent,
          dealMemoExecuted: p.dealMemoExecuted,
          payrollForwarded: p.payrollForwarded,
          teamEngine:      p.teamEngine,
          shootCrew:       p.shootCrew,
          rtwCheck:        p.rtwCheck,
          isVendorCrew,
          costAmount:      p.weeklyRate != null ? String(p.weeklyRate) : '',
          costType:        p.weeklyRate != null ? 'weekly' : 'daily',
          hireStartDate:   p.startDate,
          hireEndDate:     p.endDate,
          level:           5,
        }))
        const inserted = await importResources('crew', rows, { crewClass })
        applied += inserted.length
        syncedIds.push(...inserted.map(r => r.id))

        // Fulltime hires with both dates → auto-book their weekdays.
        if (crewClass === 'fulltime') {
          for (const r of inserted) {
            if (r.hireStartDate) {
              try {
                await syncFulltimeBookings(supabase, r.id, r.hireStartDate, r.hireEndDate || null)
              } catch (err) {
                console.error('[xlsx import] booking sync failed for', r.name, err)
              }
            }
          }
        }
      }
    }

    // Sheet sync: every row the sheet covers (new, changed, or matched and
    // unchanged) becomes sheet-managed — green dot, sheet-supplied fields
    // locked until unlinked. The bulk update lands via the realtime reload.
    if (fromSheet) {
      syncedIds.push(...matchedIds)
      if (syncedIds.length) {
        const { error: syncErr } = await supabase
          .from('resources')
          .update({ sheet_synced: true })
          .in('id', syncedIds)
        if (syncErr) console.error('[sheet sync] flagging synced rows failed:', syncErr)
      }
    }

    setImportMsg({ count: applied, type: 'crew' })
    setTimeout(() => setImportMsg(null), 4000)
  }

  // ── Direction 2: Hire dates → Paint ───────────────────────────────────────
  // When a hire date field changes and both start + end are valid, auto-book
  // all main-unit shoot days (not non-shoot) within that range.
  // Does NOT add to dirtyResources so Direction 1 won't subsequently overwrite.

  const handleUpdateResource = useCallback((id, field, value) => {
    const { resources, bookings, shootDays, setBooking, updateResource } = latestRef.current
    updateResource(id, field, value)
    if (field !== 'hireStartDate' && field !== 'hireEndDate') return
    const resource = resources.find(r => r.id === id)
    if (!resource) return
    // Fulltime crew are auto-booked by the store's weekday sync (which also
    // handles the estimated-end fallback) — running this UI-level fill too
    // doubled the writes and raced manual paints.
    if ((resource.crewClass ?? 'additional') === 'fulltime') return
    const newStart = field === 'hireStartDate' ? value : (resource.hireStartDate || '')
    const newEnd   = field === 'hireEndDate'   ? value : (resource.hireEndDate   || '')
    if (!newStart || !newEnd || newStart > newEnd) return

    // Book all main shoot days in the new range
    const inRange = shootDays.filter(
      d => d.dayCategory === 'main' && !d.isNonShootDay && d.date >= newStart && d.date <= newEnd
    )
    for (const day of inRange) {
      setBooking(id, day.date, 'booked', null)
    }

    // Clear any 'booked' main-unit cells that now fall outside the new range
    const outside = bookings.filter(
      b => b.resourceId === id && b.status === 'booked' && !b.dayId &&
           (b.date < newStart || b.date > newEnd)
    )
    for (const b of outside) {
      setBooking(id, b.date, null, null)
    }
  }, [])

  // Stable wrappers around per-render store functions, so memoized rows don't
  // re-render when the store hook recreates its closures.
  const handleDeleteResource = useCallback(id => latestRef.current.deleteResource(id), [])
  const handleMoveUp         = useCallback(id => latestRef.current.moveResourceUp(id), [])
  const handleMoveDown       = useCallback(id => latestRef.current.moveResourceDown(id), [])
  const handleCreatePerson   = useCallback(p  => latestRef.current.findOrCreatePerson(p), [])
  const handleDeletePerson   = useCallback(id => latestRef.current.deleteCrewPerson(id), [])
  const handleUpdatePerson   = useCallback((id, field, value) => latestRef.current.updateCrewPerson(id, field, value), [])
  const handleStarterToggle  = useCallback((id, crewClass, field, value) =>
    latestRef.current.updateStarterStatus(id, crewClass === 'fulltime' ? 'fulltime' : 'additional', field, value), [])

  if (loading) return <div className="gantt-state-msg">Loading…</div>
  if (error)   return <div className="gantt-state-msg gantt-state-error">Error: {error}</div>

  const typeLabel = effTab === 'crew' ? 'Crew Member' : 'Equipment'
  const crewClassLabel = classFilter === 'fulltime' ? 'full-time' : ['vendor', 'finished', 'cast'].includes(classFilter) ? classFilter : 'additional'
  const activePaint = PAINT_MODES.find(m => m.value === paintMode)

  return (
    <div className="gantt-module-wrap">

      {/* ── Top bar ──────────────────────────────────────────────────────────── */}
      <div className="gantt-top">

        {mode === 'both' && (
          <div className="gantt-tabs">
            <button className={`gantt-tab${activeTab === 'crew'      ? ' active' : ''}`}
              onClick={() => switchTab('crew')}>Crew</button>
            <button className={`gantt-tab${activeTab === 'equipment' ? ' active' : ''}`}
              onClick={() => switchTab('equipment')}>Equipment</button>
          </div>
        )}
        {mode === 'crew' && (
          <div className="gantt-tabs">
            <button className={`gantt-tab${crewClassTab === 'fulltime'   ? ' active' : ''}`}
              onClick={() => switchCrewClassTab('fulltime')}>Full-Time</button>
            <button className={`gantt-tab${crewClassTab === 'additional' ? ' active' : ''}`}
              onClick={() => switchCrewClassTab('additional')}>Additional</button>
            <button className={`gantt-tab${crewClassTab === 'vendor' ? ' active' : ''}`}
              onClick={() => switchCrewClassTab('vendor')}>Vendor</button>
            <button className={`gantt-tab${crewClassTab === 'finished' ? ' active' : ''}`}
              onClick={() => switchCrewClassTab('finished')}>Finished</button>
            <button className={`gantt-tab${crewClassTab === 'cast' ? ' active' : ''}`}
              onClick={() => switchCrewClassTab('cast')}>Cast</button>
          </div>
        )}
        {mode === 'equipment' && (
          <div className="gantt-tabs">
            <button className={`gantt-tab${equipClassTab === 'ros'        ? ' active' : ''}`}
              onClick={() => switchEquipClassTab('ros')}>Run of Show</button>
            <button className={`gantt-tab${equipClassTab === 'additional' ? ' active' : ''}`}
              onClick={() => switchEquipClassTab('additional')}>Additional</button>
          </div>
        )}
        {(mode === 'crew' || mode === 'equipment') && (
          <div className={`gantt-search${search ? ' is-active' : ''}`}>
            <input
              type="search"
              className="gantt-search-input"
              value={search}
              placeholder={mode === 'crew'
                ? 'Search both tabs — name, role, dept, email, phone'
                : 'Search both tabs — name, category, supplier, email, phone'}
              onChange={e => setSearch(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape') setSearch('') }}
            />
            {search && (
              <span className="gantt-search-count">
                {filtered.length} match{filtered.length === 1 ? '' : 'es'}
              </span>
            )}
          </div>
        )}

        <div className="gantt-toolbar">
          {/* Add / import resource */}
          <button className="pm-btn pm-btn--primary pm-btn--sm" onClick={handleAddResource}>
            + Add {typeLabel}
          </button>
          {(mode === 'crew' || mode === 'equipment') && (
            <button
              className={`pm-btn pm-btn--ghost pm-btn--sm${detailsOpen ? ' is-active' : ''}`}
              onClick={toggleDetails}
              title={mode === 'crew'
                ? 'Show / hide deal memo, rate and contact detail columns'
                : 'Show / hide cost, supplier and hire detail columns'}
            >
              {detailsOpen ? '▾ Details' : '▸ Details'}
            </button>
          )}
          <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={downloadTemplate} title="Download CSV template">
            ↓ Template
          </button>
          {mode === 'equipment' && (
            <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={() => setEquipExportOpen(true)}
              title="Export Run of Show and Additional equipment to one Excel sheet">
              ↓ Export Excel
            </button>
          )}
          <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={() => importFileRef.current?.click()} title="Import from CSV (crew tracker Excel also accepted)">
            ↑ Import CSV
          </button>
          {mode === 'crew' && (
            <button
              className="pm-btn pm-btn--ghost pm-btn--sm"
              onClick={handleSheetSync}
              disabled={sheetBusy}
              title={production.crewSheetUrl
                ? 'Pull the latest crew tracker from the saved Google Sheet'
                : 'Link a Google Sheet and pull the crew tracker from it'}
            >
              {sheetBusy ? '⟳ Syncing…' : '⟳ Google Sheet'}
            </button>
          )}
      {equipExportOpen && (
        <EquipmentExportModal
          production={production} resources={resources} bookings={bookings} shootDays={shootDays}
          onClose={() => setEquipExportOpen(false)}
        />
      )}
          <input
            ref={importFileRef}
            type="file"
            accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            style={{ display: 'none' }}
            onChange={handleImportFile}
          />
          {importMsg && (
            <span className="gantt-import-msg">
              ✓ Imported {importMsg.count} {importMsg.type} row{importMsg.count !== 1 ? 's' : ''}
            </span>
          )}

          {/* Paint mode selector */}
          <div className="gantt-paint-bar">
            <span className="gantt-paint-label">Paint:</span>
            {PAINT_MODES.map(mode => (
              <button
                key={String(mode.value)}
                className={`gantt-paint-btn${paintMode === mode.value ? ' active' : ''}`}
                style={{
                  '--pm-color': mode.color,
                  '--pm-bg':    mode.bg,
                }}
                onClick={() => setPaintMode(mode.value)}
                title={mode.label}
              >
                <span className="gantt-paint-icon">{mode.icon}</span>
                <span className="gantt-paint-text">{mode.label}</span>
                <span className="gantt-paint-key">{mode.key}</span>
              </button>
            ))}
          </div>

          {/* Phase toggles */}
          {hasPhases && (
            <div className="gantt-phase-toggles">
              {PHASES.map(phase => {
                const ok = production[phase.startKey] && production[phase.endKey]
                if (!ok) return null
                return (
                  <button
                    key={phase.id}
                    className={`gantt-phase-btn${expandedPhases[phase.id] ? ' active' : ''}`}
                    style={{ '--phase-color': phase.color }}
                    onClick={() => togglePhase(phase.id)}
                  >
                    {expandedPhases[phase.id] ? '▾' : '▸'} {phase.label}
                  </button>
                )
              })}
              {(production.hiatuses ?? [])
                .filter(h => h.startDate && h.endDate && h.endDate >= h.startDate)
                .map(h => {
                  const segId = `hiatus_${h.id}`
                  return (
                    <button
                      key={segId}
                      className={`gantt-phase-btn${expandedPhases[segId] ? ' active' : ''}`}
                      style={{ '--phase-color': HIATUS_COLOR }}
                      onClick={() => togglePhase(segId)}
                      title="Hiatus — collapsed by default"
                    >
                      {expandedPhases[segId] ? '▾' : '▸'} {h.title || 'Hiatus'}
                    </button>
                  )
                })}
              <button
                className={`pm-btn pm-btn--ghost pm-btn--sm${hidePastDays ? ' is-active' : ''}`}
                onClick={() => {
                  if (hidePastDays) {
                    setHidePastDays(false)
                    localStorage.setItem('fm_gantt_hidepast', '0')
                  } else {
                    setHidePastDays(true)
                    localStorage.setItem('fm_gantt_hidepast', '1')
                    collapseBeforeToday()
                  }
                }}
              >
                {hidePastDays ? 'Show past' : 'Collapse past'}
              </button>
            </div>
          )}

          {/* Legend */}
          <div className="gantt-legend">
            <span className="pm-leg"><span className="pm-leg-sw booked" />Confirmed</span>
            <span className="pm-leg"><span className="pm-leg-sw hold" />On Hold</span>
            <span className="pm-leg"><span className="pm-leg-sw unavailable" />Unavailable</span>
            <span className="pm-leg"><span className="pm-leg-sw cancelled" />Cancelled</span>
          </div>
        </div>
      </div>

      {/* ── Global rate-calc settings strip ──────────────────────────────────── */}
      {showDetails && effTab === 'crew' && canViewRates && (
        <div className="crewd-settings">
          {RATE_SETTINGS.map(s => (
            <RateSettingInput
              key={s.key}
              label={s.label}
              value={rateCalcSettings[s.key]}
              onCommit={n => onUpdateProduction?.('rateCalc', { ...getRateCalc(production), [s.key]: n })}
            />
          ))}
          <span className="crewd-settings-caption">
            Rate calculations — applies to all rows; type in a 6th/7th/OT cell to override one row.
          </span>
        </div>
      )}

      {/* ── No phases configured ─────────────────────────────────────────────── */}
      {!hasPhases ? (
        <div className="gantt-empty-msg">
          Set up your production phases in <strong>Project Setup</strong> —
          those date ranges become the columns of this Gantt.
        </div>
      ) : (
        /* ── Gantt table ───────────────────────────────────────────────────── */
        <div
          ref={scrollRef}
          className={`gantt-scroll${isDragging ? ' is-dragging' : ''}`}
          onMouseMove={handleScrollAreaMouseMove}
          onMouseLeave={handleScrollAreaMouseLeave}
        >
          <table className="pm-g-tbl" onDragStart={e => e.preventDefault()}>

            <thead>
              {/* ── Phase banner row ───────────────────────────────────────────── */}
              <tr>
                <th className="pm-g-corner pm-g-corner--tall" rowSpan={2}>
                  {effTab === 'crew' ? 'Name / Role / Dept' : 'Item / Category'}
                </th>
                {showDetails && detailGroups(effTab, canViewRates).map((g, i) => (
                  <th key={`dgrp-${i}`} className="crewd-group-th" colSpan={g.span}>
                    {g.label}
                  </th>
                ))}
                {buildPhaseSpans(colSpecs).map(span => (
                  <th
                    key={span.phaseId}
                    colSpan={span.count}
                    className="gantt-phase-banner-th"
                    style={{ '--phase-color': span.color }}
                  >
                    <span className="gantt-phase-banner-label">{span.label}</span>
                  </th>
                ))}
              </tr>

              {/* ── Date columns row ───────────────────────────────────────────── */}
              <tr>
                {showDetails && detailCols(effTab, canViewRates).map((c, i) => (
                  <th key={`dcol-${i}`} className="crewd-label-th" style={{ width: c.w, minWidth: c.w }}>
                    {c.label}
                  </th>
                ))}
                {colSpecs.map(spec => {
                  if (spec.type === 'summary') {
                    return (
                      <th key={spec.segKey ?? `sum-${spec.phaseId}`}
                          className="gantt-phase-sum-th"
                          style={{ '--phase-color': spec.color }}
                          onClick={() => togglePhase(spec.phaseId)}
                          title={`${spec.label}: ${spec.dayCount} days — click to expand`}>
                        <span className="gantt-sum-label">{spec.label}</span>
                        <span className="gantt-sum-count">{spec.dayCount}d</span>
                        <span className="gantt-sum-expand">▶</span>
                      </th>
                    )
                  }
                  const { date: dStr, wday } = formatColHeader(spec.date)
                  const sd = spec.shootDay
                  const isShoot = shootDateSet.has(spec.date)

                  // Sub-unit column (prep / splinter / other) — compact coloured header
                  if (spec.subUnitCategory) {
                    const isPrep      = spec.subUnitCategory === 'prep'
                    const isSplinter  = spec.subUnitCategory === 'splinter'
                    const isRehearsal = spec.subUnitCategory === 'rehearsal'
                    const colClass   = isPrep ? 'gantt-prep-col' : isSplinter ? 'gantt-splinter-col' : isRehearsal ? 'gantt-rehearsal-col' : 'gantt-other-col'
                    const badgeClass = isPrep ? 'gantt-badge-p'  : isSplinter ? 'gantt-badge-s'      : isRehearsal ? 'gantt-badge-r'       : 'gantt-badge-o'
                    const badgeLbl   = isPrep ? 'P'              : isSplinter ? 'S'                  : isRehearsal ? 'R'                   : 'O'
                    const typeLabel2 = isPrep ? 'Prep'           : isSplinter ? 'Splinter'           : isRehearsal ? 'Rehearsal'           : 'Other'
                    const subLabel   = sd?.dayLabel ? ` (${sd.dayLabel})` : ''
                    return (
                      <th key={`sub-${spec.dayId}`}
                          className={[
                            'pm-g-day',
                            colClass,
                            spec.isToday ? 'is-today' : '',
                          ].filter(Boolean).join(' ')}
                          style={{ '--phase-color': spec.phaseColor }}
                          title={`${typeLabel2}${subLabel} — ${spec.date}${sd?.description ? ': ' + sd.description : ''}`}>
                        <span className={badgeClass}>{badgeLbl}</span>
                        <span className="gantt-day-date" style={{ fontSize: 9 }}>{dStr}</span>
                      </th>
                    )
                  }

                  // Main unit column
                  return (
                    <th key={spec.date}
                        className={[
                          'pm-g-day',
                          sd?.isNonShootDay ? 'non-shoot'  : '',
                          spec.isHiatus     ? 'is-hiatus'  : '',
                          spec.isToday      ? 'is-today'   : '',
                          spec.isWeekend    ? 'is-weekend' : '',
                          !isShoot          ? 'no-shoot'   : '',
                        ].filter(Boolean).join(' ')}
                        style={{ '--phase-color': spec.phaseColor }}
                        title={spec.isHiatus ? `${spec.phaseLabel} (hiatus) — ${spec.date}` : spec.date}>
                      <span className="gantt-day-num">
                        {sd ? (sd.isNonShootDay ? '—' : `D${sd.dayNumber}`) : ''}
                      </span>
                      <span className="gantt-day-date">{dStr}</span>
                      <span className="gantt-day-wday">{wday}</span>
                    </th>
                  )
                })}
              </tr>
            </thead>

            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={colSpecs.length + 1 + extraCols} className="gantt-empty-row">
                    {q ? <>No matches for “{search.trim()}” in either tab.</> : <>
                    No {effTab === 'crew'
                      ? (classFilter ? `${crewClassLabel} crew` : 'crew members')
                      : 'equipment'} yet —
                    click + Add above.</>}
                  </td>
                </tr>
              ) : (
                groups.map(([deptName, deptResources]) => (
                  <Fragment key={`dept-${deptName}`}>
                    <tr className="pm-g-dept">
                      <td colSpan={colSpecs.length + 1 + extraCols}>
                        <span className="pm-g-dept-label">{deptName}</span>
                      </td>
                    </tr>
                    {deptResources.map(resource => (
                      <ResourceRow
                        key={resource.id}
                        resource={resource}
                        activeTab={effTab}
                        colSpecs={colSpecs}
                        rowBookings={bookingsByResource[resource.id]}
                        shootDateSet={shootDateSet}
                        onCellMouseDown={handleCellMouseDown}
                        onCellMouseEnter={handleCellMouseEnter}
                        onUpdate={handleUpdateResource}
                        onDelete={handleDeleteResource}
                        onMoveUp={handleMoveUp}
                        onMoveDown={handleMoveDown}
                        onPhaseToggle={togglePhase}
                        typeResources={effTab === 'crew' ? crewResources : equipResources}
                        people={people}
                        onCreatePerson={handleCreatePerson}
                        onUpdatePerson={handleUpdatePerson}
                        onDeletePerson={handleDeletePerson}
                        estEndDate={production?.shootEndDate ?? ''}
                        onRowContextMenu={handleRowContextMenu}
                        showDetails={showDetails}
                        rateCalcSettings={rateCalcSettings}
                        canViewRates={canViewRates}
                        hiatuses={production?.hiatuses ?? EMPTY_HIATUSES}
                        starterStatus={starterStatuses.find(st => st.crewId === resource.id) ?? null}
                        onStarterToggle={handleStarterToggle}
                      />
                    ))}
                  </Fragment>
                ))
              )}
              <tr className="gantt-add-bottom-row">
                <td colSpan={colSpecs.length + 1 + extraCols}>
                  <button
                    className="pm-btn pm-btn--ghost pm-btn--sm gantt-add-bottom-btn"
                    onClick={handleAddResource}
                  >
                    + Add {typeLabel}
                  </button>
                </td>
              </tr>
            </tbody>
          </table>

          {/* ── Row context menu (right-click on a crew name) ───────────────── */}
          {rowMenu && (
            <div
              className="gantt-row-menu"
              style={{ position: 'fixed', left: rowMenu.x, top: rowMenu.y }}
              onMouseDown={e => e.stopPropagation()}
            >
              <div className="gantt-row-menu-name">{rowMenu.name || 'Unnamed'}</div>
              {rowMenu.rowType === 'crew' ? (
                CREW_TABS.filter(t => t !== rowMenu.cls).map(t => (
                  <button
                    key={t}
                    className="gantt-row-menu-item"
                    onClick={() => {
                      const f = crewTabFields(t)
                      updateResource(rowMenu.resourceId, 'crewClass', f.crewClass)
                      updateResource(rowMenu.resourceId, 'isVendorCrew', f.isVendorCrew)
                      setRowMenu(null)
                    }}
                  >
                    Move to {t === 'cast' ? 'Cast' : `${CREW_TAB_LABEL[t]} Crew`}
                  </button>
                ))
              ) : (
                <button
                  className="gantt-row-menu-item"
                  onClick={() => {
                    const next = rowMenu.cls === 'ros' ? 'additional' : 'ros'
                    updateResource(rowMenu.resourceId, 'equipClass', next)
                    setRowMenu(null)
                  }}
                >
                  Move to {rowMenu.cls === 'ros' ? 'Additional Equipment' : 'Run of Show'}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {mode === 'crew' && !pendingDismissed && resources.some(r => r.type === 'crew' && r.sheetPending) && (
        <SheetArrivalsModal
          pending={resources.filter(r => r.type === 'crew' && r.sheetPending)}
          onAllowAll={async ids => {
            const { error } = await supabase
              .from('resources')
              .update({ sheet_synced: true, sheet_pending: false })
              .in('id', ids)
            if (error) { window.alert(`Could not allow sync: ${error.message}`); return }
            setPendingDismissed(true)
          }}
          onClose={() => setPendingDismissed(true)}
        />
      )}

      {xlsxDiff && (
        <CrewXlsxImportModal
          diff={xlsxDiff}
          crewClassLabel={crewClassLabel}
          onCancel={() => setXlsxDiff(null)}
          onApply={applyXlsxImport}
        />
      )}
    </div>
  )
}
