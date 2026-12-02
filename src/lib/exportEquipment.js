// ─── Equipment tracker → Excel ───────────────────────────────────────────────
// One sheet in the style of the production's tech-vehicles calendar: a block
// of detail columns on the left (category, item, supplier, hire dates,
// charged days, rate, total) and a day-by-day calendar on the right with a
// cell filled on every day the item is on hire. Run of Show and Additional
// equipment are separate sections on the same sheet, each with a subtotal.
// Styled with xlsx-js-style, loaded lazily like the other exports.

const C = {
  white: 'FFFFFF', text: '1F2937', muted: '6B7280',
  header: '6AA84F',      // green column-header row
  section: '1A2741', subtotal: 'E2E8F0',
  weekend: 'EDEDED', week: 'D8D1ED', shootDay: 'CCDDF7',
  booked: '4285F4', hold: 'F6B26B', reconfirm: 'FFD966', unavailable: 'E06666',
  prep: 'D8D1ED', shoot: 'B2E0D8', wrap: 'D9EAD3', hiatus: 'EDB2B2',
  border: 'D1D5DB',
}
const STATUS_RANK = { booked: 3, hold: 2, to_reconfirm: 1, unavailable: 0 }
const STATUS_FILL = { booked: C.booked, hold: C.hold, to_reconfirm: C.reconfirm, unavailable: C.unavailable }
export const EQUIP_SECTIONS = [
  { key: 'ros', label: 'RUN OF SHOW' },
  { key: 'additional', label: 'ADDITIONAL EQUIPMENT' },
]

const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const parse = s => new Date(s + 'T00:00:00')
const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return iso(d) }
const fmtDay = s => s ? parse(s).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : ''
const WEEKDAY = ['Su', 'M', 'T', 'W', 'Th', 'F', 'Sa']

// Cost of the booked days, the same way Cost Tracking works it out
function totalCost(resource, days) {
  const amt = parseFloat(resource.costAmount) || 0
  if (!amt || !days) return 0
  if (resource.costType === 'daily' || resource.costType === 'halfday') return amt * days
  return amt * (days / (resource.weekType === '3day' ? 3 : 5))
}
const rateLabel = r => r.costType === 'weekly' ? 'week' : r.costType === 'halfday' ? '½ day' : 'day'

// Categories present, for the picker: [{ category, ros, additional }]
export function equipmentCategories(resources) {
  const map = new Map()
  for (const r of resources) {
    if (r.type !== 'equipment') continue
    const cat = (r.category || '').trim() || 'Uncategorised'
    const row = map.get(cat) ?? { category: cat, ros: 0, additional: 0 }
    row[(r.equipClass ?? 'ros') === 'additional' ? 'additional' : 'ros']++
    map.set(cat, row)
  }
  return [...map.values()].sort((a, b) => a.category.localeCompare(b.category))
}

export async function exportEquipmentXLSX({ production, resources, bookings, shootDays, categories }) {
  const XLSX = (await import('xlsx-js-style')).default
  const wanted = new Set(categories)
  const items = resources
    .filter(r => r.type === 'equipment' && wanted.has((r.category || '').trim() || 'Uncategorised'))
    .sort((a, b) => (a.category || '').localeCompare(b.category || '') || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))

  // date → status per item (one cell per day; the firmest status wins)
  const byItem = new Map(items.map(r => [r.id, new Map()]))
  for (const b of bookings) {
    const m = byItem.get(b.resourceId)
    if (!m || !b.date || b.status === 'cancelled') continue
    const cur = m.get(b.date)
    if (!cur || (STATUS_RANK[b.status] ?? -1) > (STATUS_RANK[cur] ?? -1)) m.set(b.date, b.status)
  }

  // ── Calendar range: whole weeks covering every hire day (and the shoot)
  const dates = []
  for (const r of items) {
    if (r.hireStartDate) dates.push(r.hireStartDate)
    if (r.hireEndDate) dates.push(r.hireEndDate)
    for (const d of byItem.get(r.id).keys()) dates.push(d)
  }
  if (production.shootStartDate) dates.push(production.shootStartDate)
  if (production.shootEndDate) dates.push(production.shootEndDate)
  if (!dates.length) dates.push(iso(new Date()))
  dates.sort()
  let first = dates[0], last = dates[dates.length - 1]
  first = addDays(first, -((parse(first).getDay() + 6) % 7))          // back to Monday
  last = addDays(last, (7 - parse(last).getDay()) % 7)               // on to Sunday
  const days = []
  for (let d = first; d <= last && days.length < 730; d = addDays(d, 1)) days.push(d)

  const shootDayNo = {}
  for (const sd of shootDays ?? []) if (sd.dayCategory === 'main' && sd.date && !sd.isNonShootDay && sd.dayNumber != null) shootDayNo[sd.date] = sd.dayNumber
  const hiatuses = (production.hiatuses ?? []).filter(h => h.startDate && h.endDate)
  const phaseOf = d => {
    const h = hiatuses.find(x => d >= x.startDate && d <= x.endDate)
    if (h) return { label: (h.title || 'Hiatus').toUpperCase(), fill: C.hiatus }
    const within = (s, e) => s && e && d >= s && d <= e
    if (within(production.shootStartDate, production.shootEndDate)) return { label: 'SHOOT', fill: C.shoot }
    if (within(production.prepStartDate, production.prepEndDate)) return { label: 'PREP', fill: C.prep }
    if (within(production.wrapStartDate, production.wrapEndDate)) return { label: 'WRAP', fill: C.wrap }
    return { label: '', fill: C.white }
  }

  // ── Sheet state
  const COLS = ['Category', 'Equipment', 'Supplier', 'PO number', 'From', 'To', 'Charged days', 'Rate £', 'Per', 'Total cost £', 'Notes']
  const D0 = COLS.length                     // first day column
  const LABEL_COL = D0 - 1                   // row labels ("Phase", "Date"…) sit just left of the calendar
  const lastCol = D0 + days.length - 1
  const aoa = [], sty = {}, merges = []
  const addr = (r, c) => XLSX.utils.encode_cell({ r, c })
  const set = (r, c, v, s) => { (aoa[r] ??= [])[c] = v; if (s) sty[addr(r, c)] = s }
  const fill = rgb => ({ patternType: 'solid', fgColor: { rgb } })
  const thin = { style: 'thin', color: { rgb: C.border } }
  const box = { top: thin, left: thin, bottom: thin, right: thin }
  const font = (o = {}) => ({ name: 'Arial', sz: 10, color: { rgb: C.text }, ...o })
  const money = '"£"#,##0.00'

  // Rows 0–4: title + calendar header (phase / week commencing / date / day / shoot day)
  const R = { phase: 0, week: 1, date: 2, dow: 3, shoot: 4, total: 5, head: 6 }
  set(R.phase, 0, `${(production.name || 'Production').toUpperCase()}: equipment`, { font: font({ bold: true, sz: 14 }) })
  set(R.week, 0, `Exported ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} · ${categories.length} categor${categories.length === 1 ? 'y' : 'ies'}`, { font: font({ color: { rgb: C.muted } }) })
  const label = (r, text) => set(r, LABEL_COL, text, { font: font({ bold: true }), alignment: { horizontal: 'right' } })
  label(R.phase, 'Phase'); label(R.week, 'Week commencing'); label(R.date, 'Date'); label(R.dow, 'Day'); label(R.shoot, 'Shoot day')

  let runStart = 0
  days.forEach((d, i) => {
    const c = D0 + i, dt = parse(d), weekend = dt.getDay() === 0 || dt.getDay() === 6
    const ph = phaseOf(d)
    const prev = i > 0 ? phaseOf(days[i - 1]) : null
    const newRun = !prev || prev.label !== ph.label
    if (newRun) runStart = i
    set(R.phase, c, newRun ? ph.label : '', { font: font({ bold: true, sz: 9 }), fill: fill(ph.fill), alignment: { horizontal: 'left' } })
    const next = i + 1 < days.length ? phaseOf(days[i + 1]) : null
    if ((!next || next.label !== ph.label) && i > runStart) merges.push({ s: { r: R.phase, c: D0 + runStart }, e: { r: R.phase, c } })
    const monday = dt.getDay() === 1
    set(R.week, c, monday ? dt.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '', { font: font({ bold: true, sz: 9 }), fill: fill(C.week), alignment: { horizontal: 'left' } })
    if (monday && i + 6 < days.length) merges.push({ s: { r: R.week, c }, e: { r: R.week, c: c + 6 } })
    const dayFill = weekend ? fill(C.weekend) : fill(C.white)
    set(R.date, c, dt.getDate(), { font: font({ sz: 9 }), fill: dayFill, alignment: { horizontal: 'center' }, border: box })
    set(R.dow, c, WEEKDAY[dt.getDay()], { font: font({ sz: 8, color: { rgb: C.muted } }), fill: dayFill, alignment: { horizontal: 'center' }, border: box })
    const sdn = shootDayNo[d]
    set(R.shoot, c, sdn ?? '', { font: font({ sz: 9, bold: true }), fill: sdn != null ? fill(C.shootDay) : dayFill, alignment: { horizontal: 'center' }, border: box })
  })

  // Row 6: column headers
  COLS.forEach((h, c) => set(R.head, c, h, {
    font: font({ bold: true, color: { rgb: C.white } }), fill: fill(C.header),
    alignment: { horizontal: c >= 6 && c <= 9 ? 'center' : 'left', vertical: 'center', wrapText: true }, border: box,
  }))
  days.forEach((_, i) => set(R.head, D0 + i, '', { fill: fill(C.header), border: box }))

  // ── Sections
  let r = R.head + 1
  let grand = 0, sheetTotal = 0
  const subtotalRows = []
  for (const sec of EQUIP_SECTIONS) {
    const rows = items.filter(it => ((it.equipClass ?? 'ros') === 'additional' ? 'additional' : 'ros') === sec.key)
    set(r, 0, `${sec.label}  (${rows.length} item${rows.length === 1 ? '' : 's'})`, { font: font({ bold: true, sz: 11, color: { rgb: C.white } }), fill: fill(C.section) })
    for (let c = 1; c <= lastCol; c++) set(r, c, '', { fill: fill(C.section) })
    merges.push({ s: { r, c: 0 }, e: { r, c: LABEL_COL } })
    r++
    if (!rows.length) {
      set(r, 0, 'Nothing in the selected categories', { font: font({ italic: true, color: { rgb: C.muted } }) })
      r += 2
      continue
    }
    const firstRow = r
    let secDays = 0, secCost = 0
    for (const it of rows) {
      const m = byItem.get(it.id)
      const booked = [...m.values()].filter(s => s === 'booked').length
      const bookedDates = [...m.entries()].filter(([, s]) => s !== 'unavailable').map(([d]) => d).sort()
      const from = it.hireStartDate || bookedDates[0] || ''
      const to = it.hireEndDate || bookedDates[bookedDates.length - 1] || ''
      const rate = it.costAmount === '' || it.costAmount == null ? null : (parseFloat(it.costAmount) || 0)
      const cost = totalCost(it, booked)
      grand += cost; secDays += booked; secCost += rate != null ? Math.round(cost * 100) / 100 : 0
      const cell = (c, v, extra = {}) => set(r, c, v, { font: font(), border: box, alignment: { vertical: 'center' }, ...extra })
      cell(0, (it.category || '').trim() || 'Uncategorised')
      cell(1, it.name || '')
      cell(2, it.vendor || '')
      cell(3, it.poNumber || '')
      cell(4, fmtDay(from))
      cell(5, fmtDay(to))
      cell(6, booked, { alignment: { horizontal: 'center', vertical: 'center' } })
      cell(7, rate ?? '', { numFmt: money, alignment: { horizontal: 'right', vertical: 'center' } })
      cell(8, rate != null ? rateLabel(it) : '', { alignment: { horizontal: 'center', vertical: 'center' } })
      cell(9, rate != null ? Math.round(cost * 100) / 100 : '', { numFmt: money, alignment: { horizontal: 'right', vertical: 'center' } })
      cell(10, it.notes || '')
      days.forEach((d, i) => {
        const st = m.get(d)
        const dt = parse(d), weekend = dt.getDay() === 0 || dt.getDay() === 6
        set(r, D0 + i, '', { fill: fill(st ? STATUS_FILL[st] ?? C.booked : weekend ? C.weekend : C.white), border: box })
      })
      r++
    }
    // Subtotal (a live formula, so edits in Excel carry through)
    const sub = { font: font({ bold: true }), fill: fill(C.subtotal), border: box }
    for (let c = 0; c <= LABEL_COL; c++) set(r, c, '', sub)
    set(r, 1, `${sec.label === 'RUN OF SHOW' ? 'Run of Show' : 'Additional'} subtotal`, sub)
    set(r, 6, { t: 'n', v: secDays, f: `SUM(${addr(firstRow, 6)}:${addr(r - 1, 6)})` }, { ...sub, alignment: { horizontal: 'center' } })
    set(r, 9, { t: 'n', v: Math.round(secCost * 100) / 100, f: `SUM(${addr(firstRow, 9)}:${addr(r - 1, 9)})` }, { ...sub, numFmt: money, alignment: { horizontal: 'right' } })
    subtotalRows.push(r); sheetTotal += secCost
    r += 2
  }

  // Row 5: grand total (top, as on the reference sheet) + colour key
  set(R.total, 7, 'Total', { font: font({ bold: true }), alignment: { horizontal: 'right' } })
  set(R.total, 9, subtotalRows.length ? { t: 'n', v: Math.round(sheetTotal * 100) / 100, f: subtotalRows.map(x => addr(x, 9)).join('+') } : 0, { font: font({ bold: true }), numFmt: money, fill: fill(C.subtotal), alignment: { horizontal: 'right' }, border: box })
  const key = [['Confirmed', C.booked], ['On hold', C.hold], ['To reconfirm', C.reconfirm], ['Unavailable', C.unavailable]]
  set(R.total, 0, 'Key:', { font: font({ bold: true }) })
  key.forEach(([text, rgb], i) => set(R.total, 1 + i, text, { font: font({ sz: 9, color: { rgb: rgb === C.booked || rgb === C.unavailable ? C.white : C.text } }), fill: fill(rgb), alignment: { horizontal: 'center' } }))

  // ── Build the sheet
  const width = lastCol + 1
  for (let i = 0; i < r; i++) { aoa[i] ??= []; for (let c = 0; c < width; c++) if (aoa[i][c] === undefined) aoa[i][c] = '' }
  const ws = XLSX.utils.aoa_to_sheet(aoa.map(row => row.map(v => (v && typeof v === 'object' ? '' : v))))
  for (let i = 0; i < r; i++) for (let c = 0; c < width; c++) {
    const a = addr(i, c), v = aoa[i][c]
    if (v && typeof v === 'object') ws[a] = { t: 'n', v: v.v, f: v.f }
    if (!ws[a]) ws[a] = { t: 's', v: '' }
    if (sty[a]) { const { numFmt, ...s } = sty[a]; ws[a].s = s; if (numFmt) { ws[a].z = numFmt; ws[a].s.numFmt = numFmt } }
  }
  ws['!merges'] = merges
  ws['!cols'] = [{ wch: 24 }, { wch: 58 }, { wch: 22 }, { wch: 13 }, { wch: 13 }, { wch: 13 }, { wch: 9 }, { wch: 11 }, { wch: 7 }, { wch: 13 }, { wch: 30 }, ...days.map(() => ({ wch: 3.2 }))]
  ws['!rows'] = aoa.map((_, i) => ({ hpt: i === R.phase ? 22 : i === R.head ? 26 : 16 }))

  const wb = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(wb, ws, 'Equipment')
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' })
  const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${(production.name || 'Production').replace(/[^\w-]+/g, '_')}_Equipment_${iso(new Date())}.xlsx`
  a.click()
  URL.revokeObjectURL(url)
  return { items: items.length, days: days.length, total: grand }
}
