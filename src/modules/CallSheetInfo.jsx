import { useState, useMemo } from 'react'
import { useCrewStore } from '../store/useCrewStore'
import { useBackpageStore } from '../store/useBackpageStore'
import { intlPhone } from '../lib/phone'
import { useCallSheetMarks } from '../store/useCallSheetMarks'

// ─── Helpers ──────────────────────────────────────────────────────────────────

function dayOptionLabel(d) {
  const date = d.date
    ? new Date(d.date + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short' })
    : 'No date'
  if (d.dayCategory === 'main') return `D${d.dayNumber} — ${date}`
  const cat = d.dayCategory ? d.dayCategory.charAt(0).toUpperCase() + d.dayCategory.slice(1) : 'Day'
  return `${cat} — ${date}`
}

function addMins(timeStr, mins) {
  if (!timeStr) return ''
  const [h, m] = timeStr.split(':').map(Number)
  const total = h * 60 + (m || 0) + mins
  const norm = ((total % 1440) + 1440) % 1440
  return `${String(Math.floor(norm / 60)).padStart(2, '0')}:${String(norm % 60).padStart(2, '0')}`
}
// "06:15", "06:15:00", "6.15" → "0615" (call-sheet style); anything else as typed
function hhmm(t) {
  const m = String(t ?? '').trim().match(/^(\d{1,2})[:.](\d{2})(?::\d{2})?$/)
  return m ? `${m[1].padStart(2, '0')}${m[2]}` : String(t ?? '').trim()
}

// Crew Tracker department → the heading used on the call sheet's
// "Requirements / Additional Crew" table.
const DEPT_ALIASES = [
  [/^(ad|ads|ad's|assistant directors?)$/, "AD's"],
  [/^(art|art dep(ar)?t(ment)?)$/, 'ART DEPT'],
  [/rigging/, 'RIGGING'],
  [/^electrical$/, 'ELECTRICAL'],
  [/^(hair|make-?up|hair (&|and) make-?up|hmu)$/, 'HAIR & MAKE-UP'],
  [/^intimacy/, 'INTIMACY'],
  [/^medic(al|s)?$/, 'MEDICAL'],
  [/^set dec(oration)?$/, 'SET DECORATION'],
  [/^props?( - .*)?$/, 'PROPS'],
  [/^grips?$/, 'GRIPS'],
  [/^stunts?( performers?)?$/, 'STUNTS'],
  [/^chaperones?/, 'CHAPERONES'],
  [/^(dit|dit \/ rushes)$/, 'DIT / RUSHES'],
]
function callSheetDept(raw) {
  const base = String(raw ?? '').replace(/\bdailies\b/ig, '').replace(/\s*-\s*$/, '').replace(/\s+-\s+-\s+/g, ' - ').replace(/\s+/g, ' ').trim()
  if (!base) return 'OTHER'
  const key = base.toLowerCase()
  for (const [re, label] of DEPT_ALIASES) if (re.test(key)) return label
  return base.toUpperCase()
}

// "RIGGING ELECTRICIAN" → "Rigging Electrician"; keeps acronyms and ordinals
const KEEP_UPPER = new Set(['AD', 'AC', 'DIT', 'DOP', 'SFX', 'VFX', 'HMU', 'HOD', 'PA', 'SA', 'TBC', 'MUFX', 'B', 'A'])
function titleCase(role) {
  return String(role ?? '').trim().split(/(\s+|\/|-)/).map(w => {
    if (!/[a-z]/i.test(w)) return w
    const up = w.toUpperCase()
    if (KEEP_UPPER.has(up)) return up
    if (/^\d+(ST|ND|RD|TH)$/.test(up)) return up.toLowerCase()
    return up.charAt(0) + up.slice(1).toLowerCase()
  }).join('')
}
const plural = (role, n) => (n > 1 && role && !/s$/i.test(role) ? `${role}s` : role)

const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

async function copyRich(text, html) {
  if (window.ClipboardItem && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({
      'text/plain': new Blob([text], { type: 'text/plain' }),
      'text/html': new Blob([html], { type: 'text/html' }),
    })])
  } else {
    await navigator.clipboard.writeText(text)
  }
}

// ─── Module ───────────────────────────────────────────────────────────────────

export default function CallSheetInfo({ store }) {
  const { shootDays } = store
  const { resources, bookings } = useCrewStore()
  const { getMemberOverride, getDeptSetting } = useBackpageStore()

  const days = useMemo(
    () => [...shootDays]
      .filter(d => d.date && ['main', 'splinter', 'prep', 'rehearsal', 'other'].includes(d.dayCategory))
      .sort((a, b) => a.date.localeCompare(b.date) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
    [shootDays]
  )
  const [dayId, setDayId] = useState(() => {
    const saved = localStorage.getItem('fm_csinfo_day_id')
    if (saved && shootDays.some(d => d.id === saved)) return saved
    const today = new Date().toISOString().slice(0, 10)
    const sorted = [...shootDays].filter(d => d.date).sort((a, b) => a.date.localeCompare(b.date))
    return (sorted.find(d => d.date >= today) ?? sorted[0])?.id ?? ''
  })
  const day = days.find(d => d.id === dayId) ?? days[0] ?? null
  function pickDay(id) { setDayId(id); localStorage.setItem('fm_csinfo_day_id', id) }
  const dayIdx = day ? days.findIndex(d => d.id === day.id) : -1
  // "Tomorrow" = the next listed day after today (so Friday jumps to Monday);
  // the main unit wins when several days share that date.
  const nextDay = useMemo(() => {
    const n = new Date()
    const today = `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`
    const first = days.find(d => d.date > today)
    if (!first) return null
    return days.find(d => d.date === first.date && d.dayCategory === 'main') ?? first
  }, [days])

  const [showPhones, setShowPhones] = useState(() => localStorage.getItem('fm_csinfo_phones') !== '0')
  const [copied, setCopied] = useState('')

  // ── Copied tracking ────────────────────────────────────────────────────────
  // Each copy / Excel download snapshots what was in the section at that moment
  // (per day, shared with everyone on the production). Rows still matching the snapshot show grey;
  // rows added or changed since show green; rows gone since are listed as removed.
  const { marks, error: marksError, markSections, clearDay } = useCallSheetMarks()
  const seen = (day && marks[day.id]) || {}
  function markSeen(sections) {   // [{ key, rows }]
    if (!day) return
    markSections(day.id, sections.map(sec => ({
      key: sec.key, items: Object.fromEntries(sec.rows.map(r => [r.key, { s: r.sig, n: r.label }])),
    })))
  }
  function clearSeen() {
    if (!day) return
    if (!window.confirm('Clear the copied marks for this day, for everyone? Everything will show as not yet copied.')) return
    clearDay(day.id)
  }
  // Per-section status: row class lookup, counts, and anything removed since the copy
  function sectionStatus(key, rows) {
    const snap = seen[key]
    if (!snap) return { cls: () => '', fresh: 0, removed: [], at: null }
    const live = new Set(rows.map(r => r.key))
    const state = r => (snap.items[r.key]?.s === r.sig ? 'csi-row--done' : 'csi-row--new')
    return {
      cls: state,
      fresh: rows.filter(r => state(r) === 'csi-row--new').length,
      removed: Object.entries(snap.items).filter(([k]) => !live.has(k)).map(([, v]) => v.n),
      at: snap.at,
    }
  }
  const fmtAt = iso => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  const crewSec = g => ({ key: `crew:${g.dept}`, rows: g.rows })
  const equipSec = g => ({ key: `equip:${g.cat}`, rows: g.items })

  // Additional crew (dailies + vendors) booked on this day, grouped by
  // call-sheet department, then by role. Same day rule as the Backpage.
  const groups = useMemo(() => {
    if (!day) return []
    const isMain = day.dayCategory === 'main'
    const booked = new Set()
    for (const b of bookings) {
      if (!(b.status === 'booked' || b.status === 'hold')) continue
      if (isMain ? (b.date === day.date && !b.dayId) : b.dayId === day.id) booked.add(b.resourceId)
    }
    const byDept = new Map()
    for (const r of resources) {
      if (r.type !== 'crew' || r.crewClass !== 'additional' || !booked.has(r.id)) continue
      const ov = getMemberOverride(day.id, r.id)
      if (ov?.exclude || (ov?.status && ov.status !== 'work')) continue   // N/A, O/C or excluded on the Backpage
      // Call time: Backpage override, else the department pre-call, else general call
      const trackerDept = (r.department ?? '').trim() || 'Unassigned'
      const pre = getDeptSetting(day.id, `${trackerDept} - Additional`).preCallMins ?? 0
      const gen = day.generalCall ? hhmm(day.generalCall) : ''
      const call = ov?.callTime ? hhmm(ov.callTime) : (day.generalCall ? hhmm(addMins(day.generalCall, -pre)) : '')
      const dept = callSheetDept(r.department)
      if (!byDept.has(dept)) byDept.set(dept, [])
      byDept.get(dept).push({
        id: r.id, name: r.name || '(unnamed)', role: titleCase(r.role), phone: intlPhone(r.contactPhone),
        call: call && call !== gen ? call : '', sortOrder: r.sortOrder ?? 0, isVendor: Boolean(r.isVendorCrew),
      })
    }
    return [...byDept.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([dept, people]) => {
        people.sort((a, b) => a.sortOrder - b.sortOrder)
        // One row per person: Title | Name | Phone. Unnamed placeholders
        // ("TBC UNIT DRIVER #1") collapse to one row per role: "Unit Drivers | 3 x TBC".
        const clean = role => role.replace(/[.\s]+$/, '')
        const rows = []
        const tbc = new Map()
        for (const p of people) {
          if (/^tbc\b/i.test(p.name)) {
            const k = clean(p.role).toLowerCase()
            if (!tbc.has(k)) { const row = { key: `tbc:${k}`, title: clean(p.role), n: 0, tbc: true }; tbc.set(k, row); rows.push(row) }
            tbc.get(k).n++
          } else rows.push({ key: p.id, title: clean(p.role), name: p.name, phone: p.phone, call: p.call })
        }
        for (const r of rows) if (r.tbc) { r.title = plural(r.title, r.n); r.name = `${r.n} x TBC`; r.phone = ''; r.call = '' }
        for (const r of rows) { r.sig = [r.title, r.name, r.phone, r.call].join('|'); r.label = r.tbc ? `${r.name} ${r.title}` : r.name }
        return { dept, count: people.length, rows, people }
      })
  }, [day, bookings, resources, getMemberOverride, getDeptSetting])

  // Additional equipment on hire this day (run-of-show kit is left out, as on
  // Daily Info), grouped by category: "Item (Supplier)" one per line.
  const equipGroups = useMemo(() => {
    if (!day) return []
    const isMain = day.dayCategory === 'main'
    const booked = new Set()
    for (const b of bookings) {
      if (!(b.status === 'booked' || b.status === 'hold')) continue
      if (isMain ? (b.date === day.date && !b.dayId) : b.dayId === day.id) booked.add(b.resourceId)
    }
    const byCat = new Map()
    for (const r of resources) {
      if (r.type !== 'equipment' || (r.equipClass ?? 'ros') !== 'additional' || !booked.has(r.id)) continue
      const cat = (r.category ?? '').trim() || 'Uncategorised'
      if (!byCat.has(cat)) byCat.set(cat, [])
      const vendor = (r.vendor ?? '').trim(), name = r.name || '(unnamed)'
      byCat.get(cat).push({ id: r.id, key: r.id, name, vendor, sig: `${name}|${vendor}`, label: name, sortOrder: r.sortOrder ?? 0 })
    }
    return [...byCat.entries()]
      .sort(([a], [b]) => (a === 'Uncategorised') - (b === 'Uncategorised') || a.localeCompare(b))
      .map(([cat, items]) => ({ cat, items: items.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)) }))
  }, [day, bookings, resources])
  const equipLine = it => (it.vendor ? `${it.name} (${it.vendor})` : it.name)
  const equipText = g => g.items.map(equipLine).join('\n')
  const equipHtml = g => g.items.map(it => esc(equipLine(it))).join('<br>')
  const equipTotal = equipGroups.reduce((n, g) => n + g.items.length, 0)
  function copyAllEquip() {
    const text = equipGroups.map(g => `${g.cat.toUpperCase()}\n${equipText(g)}`).join('\n\n')
    const html = equipGroups.map(g => `<p><b>${esc(g.cat.toUpperCase())}</b><br>${equipHtml(g)}</p>`).join('')
    copy('equip-all', text, html, equipGroups.map(equipSec))
  }

  // ── Excel export ───────────────────────────────────────────────────────────
  const [exporting, setExporting] = useState(false)
  async function exportExcel() {
    if (!day || exporting) return
    setExporting(true)
    try {
      const XLSX = (await import('xlsx-js-style')).default
      const bold = { font: { bold: true } }
      const head = { font: { bold: true, color: { rgb: 'FFFFFF' } }, fill: { fgColor: { rgb: '1A2741' } } }
      const label = dayOptionLabel(day)

      // Sheet 1 — per department: a heading row, then Title | Name | Phone
      const sub = { font: { bold: true }, fill: { fgColor: { rgb: 'E5E7EB' } } }
      const aoa = [[`Call Sheet Info — ${label}`], [], ['ADDITIONAL CREW', '', ''], ['Title', 'Name', 'Phone number']]
      const styles = { A1: { font: { bold: true, sz: 14 } }, A3: head, B3: head, C3: head, A4: bold, B4: bold, C4: bold }
      const merges = [{ s: { r: 2, c: 0 }, e: { r: 2, c: 2 } }]
      const heading = (text, st) => {
        aoa.push([text, '', ''])
        for (const c of 'ABC') styles[`${c}${aoa.length}`] = st
        merges.push({ s: { r: aoa.length - 1, c: 0 }, e: { r: aoa.length - 1, c: 2 } })
      }
      for (const g of groups) {
        heading(g.dept, sub)
        for (const r of g.rows) aoa.push([r.title, r.call ? `${r.name} — called for ${r.call}` : r.name, r.phone])
      }
      if (!groups.length) aoa.push(['No additional crew booked'])
      aoa.push([])
      heading('ADDITIONAL EQUIPMENT', head)
      aoa.push(['Item', 'Supplier', ''])
      for (const c of 'AB') styles[`${c}${aoa.length}`] = bold
      for (const g of equipGroups) {
        heading(g.cat.toUpperCase(), sub)
        for (const it of g.items) aoa.push([it.name, it.vendor, ''])
      }
      if (!equipGroups.length) aoa.push(['No additional equipment booked'])
      const ws = XLSX.utils.aoa_to_sheet(aoa)
      for (const [a, st] of Object.entries(styles)) if (ws[a]) ws[a].s = st
      ws['!merges'] = merges
      ws['!cols'] = [{ wch: 36 }, { wch: 40 }, { wch: 22 }]

      // Sheets 2 & 3 — plain lists, one row per person / item
      const crewRows = [['Department', 'Role', 'Name', 'Phone', 'Call (if not general call)']]
      for (const g of groups) for (const p of g.people) crewRows.push([g.dept, p.role, p.name, p.phone, p.call])
      const wsCrew = XLSX.utils.aoa_to_sheet(crewRows)
      wsCrew['!cols'] = [{ wch: 22 }, { wch: 34 }, { wch: 28 }, { wch: 20 }, { wch: 24 }]
      const equipRows = [['Category', 'Item', 'Supplier']]
      for (const g of equipGroups) for (const it of g.items) equipRows.push([g.cat, it.name, it.vendor])
      const wsEquip = XLSX.utils.aoa_to_sheet(equipRows)
      wsEquip['!cols'] = [{ wch: 24 }, { wch: 44 }, { wch: 28 }]
      for (const w of [wsCrew, wsEquip]) for (const c of ['A1', 'B1', 'C1', 'D1', 'E1']) if (w[c]) w[c].s = head

      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'Call Sheet Info')
      XLSX.utils.book_append_sheet(wb, wsCrew, 'Additional Crew')
      XLSX.utils.book_append_sheet(wb, wsEquip, 'Additional Equipment')
      const tag = day.dayCategory === 'main' && day.dayNumber ? `D${day.dayNumber}` : (day.dayCategory ?? 'day')
      XLSX.writeFile(wb, `CallSheetInfo-${tag}-${day.date}.xlsx`)
      markSeen([...groups.map(crewSec), ...equipGroups.map(equipSec)])
    } catch (e) {
      console.error('[call sheet info] export failed', e)
      alert('Export failed — check console for details.')
    } finally {
      setExporting(false)
    }
  }

  // A department as rows of cells: Title | Name | Phone (phone column optional).
  // A call time that differs from the general call rides with the name.
  const nameCell = (r, html) => {
    const n = html ? esc(r.name) : r.name
    return r.call ? (html ? `${n} — called for <b>${esc(r.call)}</b>` : `${n} — called for ${r.call}`) : n
  }
  const cellsOf = (r, html) => [html ? esc(r.title) : r.title, nameCell(r, html), ...(showPhones ? [html ? esc(r.phone) : r.phone] : [])]
  const TD = 'border:1px solid #ccc;padding:3px 8px;vertical-align:top;'
  const rowsHtml = g => g.rows.map(r => `<tr>${cellsOf(r, true).map(c => `<td style="${TD}">${c}</td>`).join('')}</tr>`).join('')
  const TABLE = 'border-collapse:collapse;font-family:Arial,sans-serif;font-size:12px'
  const deptText = g => g.rows.map(r => cellsOf(r, false).join('\t')).join('\n')
  const deptHtml = g => `<table style="${TABLE}">${rowsHtml(g)}</table>`

  async function copy(key, text, html, sections = []) {
    try { await copyRich(text, html); setCopied(key); markSeen(sections) } catch { setCopied('error') }
    setTimeout(() => setCopied(''), 2000)
  }
  function copyAll() {
    const span = showPhones ? 3 : 2
    const text = groups.map(g => `${g.dept}\n${deptText(g)}`).join('\n\n')
    const html = `<table style="${TABLE}">` + groups.map(g =>
      `<tr><td colspan="${span}" style="${TD}background:#e5e7eb;font-weight:bold">${esc(g.dept)}</td></tr>${rowsHtml(g)}`).join('') + '</table>'
    copy('all', text, html, groups.map(crewSec))
  }

  const total = groups.reduce((n, g) => n + g.count, 0)

  return (
    <div className="pm-module">
      <div className="pm-module-head">
        <div>
          <div className="pm-eyebrow">Football Manager</div>
          <h1 className="pm-h1">Call Sheet Info</h1>
          <div className="pm-h1-sub">Additional crew by department, ready to paste into the call sheet</div>
        </div>
        <div className="pm-module-head-actions">
          <button className="pm-btn pm-btn--ghost pm-btn--sm" disabled={!nextDay || nextDay.id === day?.id}
            title={nextDay ? dayOptionLabel(nextDay) : 'No days after today'} onClick={() => pickDay(nextDay.id)}>Jump to tomorrow</button>
          <button className="pm-btn pm-btn--ghost pm-btn--sm" disabled={dayIdx <= 0} onClick={() => pickDay(days[dayIdx - 1].id)}>‹</button>
          <select className="bp-day-select" value={day?.id ?? ''} onChange={e => pickDay(e.target.value)}>
            {days.map(d => <option key={d.id} value={d.id}>{dayOptionLabel(d)}</option>)}
          </select>
          <button className="pm-btn pm-btn--ghost pm-btn--sm" disabled={dayIdx < 0 || dayIdx >= days.length - 1} onClick={() => pickDay(days[dayIdx + 1].id)}>›</button>
        </div>
      </div>

      {!day && <div className="stc-none">No shoot days yet — add them in the Schedule.</div>}

      {day && (
        <>
          <div className="csi-bar">
            <span className="csi-bar-count"><strong>{total}</strong> additional crew in <strong>{groups.length}</strong> department{groups.length === 1 ? '' : 's'}</span>
            <label className="csi-bar-toggle">
              <input type="checkbox" checked={showPhones}
                onChange={e => { setShowPhones(e.target.checked); localStorage.setItem('fm_csinfo_phones', e.target.checked ? '1' : '0') }} />
              Include phone numbers
            </label>
            <button className="pm-btn pm-btn--primary pm-btn--sm" disabled={!groups.length} onClick={copyAll}>
              {copied === 'all' ? '✓ Copied' : 'Copy all departments'}
            </button>
            <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={exportExcel} disabled={exporting}>
              {exporting ? 'Exporting…' : '↓ Export Excel'}
            </button>
            {Object.keys(seen).length > 0 && (
              <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={clearSeen}>Clear copied marks</button>
            )}
            <span className="csi-legend">
              <span className="csi-legend-dot csi-legend-dot--done" /> copied
              <span className="csi-legend-dot csi-legend-dot--new" /> new or changed since copied
            </span>
            {marksError && <span className="csi-bar-err">Copied marks aren't saving: {marksError}</span>}
            {copied === 'error' && <span className="csi-bar-err">Copy failed — your browser blocked the clipboard</span>}
          </div>

          {groups.length === 0 && (
            <div className="stc-none">No additional crew booked on this day in the Crew Tracker.</div>
          )}

          {groups.map(g => { const st = sectionStatus(`crew:${g.dept}`, g.rows); return (
            <div key={g.dept} className="sa-day-card csi-card">
              <div className="sa-day-head">
                <span className="sa-day-label">{g.dept}</span>
                <span className="sa-day-total">{g.count}</span>
                {st.fresh > 0 && <span className="csi-badge-new">{st.fresh} new</span>}
                {st.at && <span className="csi-copied-at">Copied {fmtAt(st.at)}</span>}
                <button className="pm-btn pm-btn--ghost pm-btn--sm csi-copy"
                  onClick={() => copy(g.dept, deptText(g), deptHtml(g), [crewSec(g)])}>
                  {copied === g.dept ? '✓ Copied' : '⎘ Copy'}
                </button>
              </div>
              <table className="csi-table">
                <thead>
                  <tr><th>Title</th><th>Name</th>{showPhones && <th>Phone number</th>}</tr>
                </thead>
                <tbody>
                  {g.rows.map((r, i) => (
                    <tr key={i} className={st.cls(r)}>
                      <td>{r.title || '—'}</td>
                      <td>{r.name}{r.call && <> — called for <strong>{r.call}</strong></>}</td>
                      {showPhones && <td>{r.phone || '—'}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
              {st.removed.length > 0 && <div className="csi-removed">Removed since copied: {st.removed.join(', ')}</div>}
            </div>
          ) })}

          <div className="csi-section">
            <span className="csi-section-title">Additional Equipment</span>
            <span className="csi-bar-count"><strong>{equipTotal}</strong> item{equipTotal === 1 ? '' : 's'}</span>
            <button className="pm-btn pm-btn--primary pm-btn--sm" disabled={!equipGroups.length} onClick={copyAllEquip}>
              {copied === 'equip-all' ? '✓ Copied' : 'Copy all equipment'}
            </button>
          </div>
          {equipGroups.length === 0 && (
            <div className="stc-none">No additional equipment booked on this day in the Equipment gantt.</div>
          )}
          {equipGroups.map(g => { const st = sectionStatus(`equip:${g.cat}`, g.items); return (
            <div key={g.cat} className="sa-day-card csi-card">
              <div className="sa-day-head">
                <span className="sa-day-label">{g.cat.toUpperCase()}</span>
                <span className="sa-day-total">{g.items.length}</span>
                {st.fresh > 0 && <span className="csi-badge-new">{st.fresh} new</span>}
                {st.at && <span className="csi-copied-at">Copied {fmtAt(st.at)}</span>}
                <button className="pm-btn pm-btn--ghost pm-btn--sm csi-copy"
                  onClick={() => copy(`equip-${g.cat}`, equipText(g), equipHtml(g), [equipSec(g)])}>
                  {copied === `equip-${g.cat}` ? '✓ Copied' : '⎘ Copy'}
                </button>
              </div>
              <div className="csi-text">
                {g.items.map(it => <div key={it.id} className={st.cls(it)}>{equipLine(it)}</div>)}
              </div>
              {st.removed.length > 0 && <div className="csi-removed">Removed since copied: {st.removed.join(', ')}</div>}
            </div>
          ) })}
        </>
      )}
    </div>
  )
}
