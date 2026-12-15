import { useState, useMemo } from 'react'
import { sheetCatered, sheetAllowance, isOffSet, stuntDoubleCastKeys, isStuntDoubleCountedAsCast } from '../lib/sheetCatering'
import { useFullCrewList } from '../store/useFullCrewList'
import { useCrewStore }         from '../store/useCrewStore'
import { useBackpageStore }     from '../store/useBackpageStore'
import { useCateringStore }     from '../store/useCateringStore'
import { saDayTotal } from '../lib/saTotals'

// Round up to nearest 5
function roundUp5(n) {
  return Math.ceil(n / 5) * 5
}

function dayLabel(d) {
  const dateStr = d.date
    ? new Date(d.date + 'T00:00:00').toLocaleDateString('en-GB', {
        weekday: 'short', day: '2-digit', month: 'short',
      })
    : 'No date'
  if (d.dayCategory === 'main') {
    return { primary: `D${d.dayNumber} — ${dateStr}`, sub: d.locations?.[0] ?? '' }
  }
  const cat = d.dayCategory
    ? d.dayCategory.charAt(0).toUpperCase() + d.dayCategory.slice(1)
    : 'Day'
  return { primary: `${cat} — ${dateStr}`, sub: '' }
}

const STORAGE_KEY = 'fm_cat_additionals'

function loadAdditionals() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') } catch { return {} }
}

export default function CateringNumbers({ store }) {
  const { shootDays, castMembers } = store

  const { members: ftcMembers }  = useFullCrewList()
  const { resources, bookings }  = useCrewStore()
  const { getMemberOverride }    = useBackpageStore()
  const { records: catRecords }  = useCateringStore()

  // Per-day "catering additionals" — stored in localStorage by dayId
  const [additionals, setAdditionals] = useState(loadAdditionals)

  function setAdditional(dayId, val) {
    setAdditionals(prev => {
      const next = { ...prev, [dayId]: val }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      return next
    })
  }

  // All relevant days sorted by date
  const allDays = useMemo(() =>
    shootDays
      .filter(d => ['main', 'splinter', 'prep', 'rehearsal', 'other'].includes(d.dayCategory))
      .sort((a, b) => a.date < b.date ? -1 : 1)
  , [shootDays])

  // Per-day counts
  const resById = useMemo(() => new Map(resources.map(r => [r.id, r])), [resources])
  const rows = useMemo(() => allDays.map(day => {

    // Working-but-not-catered days ("O" in the crew sheet)
    const noCatering = new Set(
      bookings.filter(b => b.date === day.date && b.catering === false &&
        (day.dayCategory === 'main' ? !b.dayId : b.dayId === day.id)).map(b => b.resourceId)
    )

    // Stunt doubles in today's scenes are counted as cast, not again as crew
    const sdKeys = stuntDoubleCastKeys(day, castMembers)

    // 1. Fulltime crew — minus those excluded or not catered on this day
    const ftCount = ftcMembers.filter(m => {
      const ov = getMemberOverride(day.id, m.id)
      // On the crew sheet → counted only with an X that day
      return !ov?.exclude && !isOffSet(resById.get(m.id)) && (sheetCatered(resById.get(m.id), day.date) ?? !noCatering.has(m.id))
    }).length

    // 2. Additional crew — active bookings on this day, not already fulltime
    const ftIds = new Set(ftcMembers.map(m => m.id))
    const additionalIds = new Set(
      bookings
        .filter(b =>
          b.date === day.date &&
          (b.status === 'booked' || b.status === 'hold') &&
          b.catering !== false &&
          (day.dayCategory === 'main' ? !b.dayId : b.dayId === day.id)
        )
        .map(b => resources.find(r => r.id === b.resourceId && r.type === 'crew' && r.crewClass === 'additional' && !isOffSet(r) && !isStuntDoubleCountedAsCast(r, sdKeys))?.id)
        .filter(id => id && !ftIds.has(id))
    )
    const addCount = additionalIds.size

    // Catering Allowance — working with an "O" (no meal). Shown for
    // information only: never part of the total or the estimate.
    const allowIds = new Set(
      ftcMembers.filter(m => sheetAllowance(resById.get(m.id), day.date) ?? noCatering.has(m.id)).map(m => m.id)
    )
    for (const b of bookings) {
      if (b.date !== day.date || b.catering !== false) continue
      if (!(b.status === 'booked' || b.status === 'hold')) continue
      if (!(day.dayCategory === 'main' ? !b.dayId : b.dayId === day.id)) continue
      const r = resById.get(b.resourceId)
      if (r && r.type === 'crew' && r.crewClass === 'additional' && !ftIds.has(r.id) && !isStuntDoubleCountedAsCast(r, sdKeys)) allowIds.add(r.id)
    }
    const allowance = allowIds.size

    // 3. Cast — unique cast IDs from scenes on this day
    const sceneCastIds = new Set(
      (day.scenes ?? []).flatMap(s => s.castMemberIds ?? [])
    )
    const castCount = castMembers.filter(c => sceneCastIds.has(c.id)).length

    // 4. Supporting artists — deduplicated day total (linked groups once)
    const saCount = saDayTotal(day)

    // 5. Manual additionals
    const addl = Number(additionals[day.id] ?? 0)

    const total     = ftCount + addCount + castCount + saCount + addl
    const adjusted  = roundUp5(total * 1.12)
    const collected = catRecords.filter(r => r.dayId === day.id && r.collected).length

    return { day, ftCount, addCount, castCount, saCount, addl, total, adjusted, collected, allowance }
  }), [allDays, ftcMembers, bookings, resources, castMembers, getMemberOverride, additionals, catRecords, resById])

  // Column totals
  const totals = useMemo(() => rows.reduce((acc, r) => ({
    ft:        acc.ft        + r.ftCount,
    add:       acc.add       + r.addCount,
    cast:      acc.cast      + r.castCount,
    sa:        acc.sa        + r.saCount,
    addl:      acc.addl      + r.addl,
    total:     acc.total     + r.total,
    adjusted:  acc.adjusted  + r.adjusted,
    collected: acc.collected + r.collected,
    allowance: acc.allowance + r.allowance,
  }), { allowance: 0, ft: 0, add: 0, cast: 0, sa: 0, addl: 0, total: 0, adjusted: 0, collected: 0 }), [rows])

  // ── Select rows + copy ─────────────────────────────────────────────────────
  const [picked, setPicked] = useState(() => new Set())
  const [copied, setCopied] = useState('')
  const pickedRows = rows.filter(r => picked.has(r.day.id))
  const allPicked = rows.length > 0 && pickedRows.length === rows.length
  function togglePick(id) {
    setPicked(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })
  }
  async function copyPicked() {
    const head = ['Day', 'Fulltime Crew', 'Additional Crew', 'Cast', 'SAs', 'Catering Additionals', 'Total', 'Catering Estimate', 'Catering Allowance']
    const body = pickedRows.map(r => [
      dayLabel(r.day).primary, r.ftCount, r.addCount, r.castCount, r.saCount, r.addl, r.total, r.adjusted, r.allowance,
    ])
    const text = [head, ...body].map(l => l.join('\t')).join('\n')
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    const cell = 'border:1px solid #ccc;padding:4px 8px;'
    const html = `<table style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px">`
      + `<tr>${head.map(h => `<th style="${cell}background:#f3f4f6;text-align:left">${esc(h)}</th>`).join('')}</tr>`
      + body.map(l => `<tr>${l.map((v, i) => `<td style="${cell}${i ? 'text-align:right' : ''}">${esc(v)}</td>`).join('')}</tr>`).join('')
      + `</table>`
    try {
      if (window.ClipboardItem && navigator.clipboard?.write) {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': new Blob([text], { type: 'text/plain' }),
          'text/html': new Blob([html], { type: 'text/html' }),
        })])
      } else {
        await navigator.clipboard.writeText(text)
      }
      setCopied(`Copied ${body.length} day${body.length === 1 ? '' : 's'}`)
    } catch {
      setCopied('Copy failed — your browser blocked the clipboard')
    }
    setTimeout(() => setCopied(''), 2500)
  }

  if (allDays.length === 0) {
    return (
      <div className="catn-empty">
        <div style={{ fontSize: 32, opacity: 0.2 }}>📋</div>
        <div className="catn-empty-title">No shoot days yet</div>
        <div className="catn-empty-sub">Add shoot days in the Schedule to see catering numbers.</div>
      </div>
    )
  }

  return (
    <div className="catn-wrap">
      <div className="catn-copybar">
        <button className="pm-btn pm-btn--primary pm-btn--sm" disabled={pickedRows.length === 0} onClick={copyPicked}>
          Copy {pickedRows.length || ''} selected day{pickedRows.length === 1 ? '' : 's'}
        </button>
        {pickedRows.length > 0 && <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={() => setPicked(new Set())}>Clear</button>}
        <span className="catn-copybar-note">{copied || 'Tick the days you want, then copy — pastes as a table into an email or spreadsheet.'}</span>
      </div>
      <div className="catn-table-wrap">
        <table className="catn-table">
          <thead>
            <tr>
              <th className="catn-th catn-th--pick">
                <input type="checkbox" checked={allPicked} title="Select all days"
                  onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map(r => r.day.id)))} />
              </th>
              <th className="catn-th catn-th--day">Day</th>
              <th className="catn-th catn-th--num" title="Fulltime crew (excluding those marked absent on this day)">Fulltime Crew</th>
              <th className="catn-th catn-th--num" title="Additional crew with active bookings on this day">Additional Crew</th>
              <th className="catn-th catn-th--num" title="Cast members with scenes on this day">Cast</th>
              <th className="catn-th catn-th--num" title="Supporting artists — sum of the day's SA group totals from the Schedule">SAs</th>
              <th className="catn-th catn-th--num catn-th--addl" title="Manual additions (e.g. visitors)">Catering Additionals</th>
              <th className="catn-th catn-th--num catn-th--total">Total</th>
              <th className="catn-th catn-th--num catn-th--adj" title="Total × 112%, rounded up to nearest 5">Catering Estimate</th>
              <th className="catn-th catn-th--num catn-th--collected" title="Lunches collected on this day (from Catering List)">Total Collected</th>
              <th className="catn-th catn-th--num catn-th--allow" title="Crew marked “O” on the crew tracker: working, catering allowance instead of a meal. Not included in the Total or the Catering Estimate.">Catering Allowance</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ day, ftCount, addCount, castCount, saCount, addl, total, adjusted, collected, allowance }) => {
              const { primary, sub } = dayLabel(day)
              return (
                <tr key={day.id} className={`catn-row catn-row--${day.dayCategory}${picked.has(day.id) ? ' is-picked' : ''}`}>
                  <td className="catn-td catn-td--pick">
                    <input type="checkbox" checked={picked.has(day.id)} onChange={() => togglePick(day.id)} title="Select this day to copy" />
                  </td>
                  <td className="catn-td catn-td--day">
                    <span className="catn-day-primary">{primary}</span>
                    {sub && <span className="catn-day-sub">{sub}</span>}
                  </td>
                  <td className="catn-td catn-td--num">{ftCount > 0 ? ftCount : <span className="catn-zero">—</span>}</td>
                  <td className="catn-td catn-td--num">{addCount > 0 ? addCount : <span className="catn-zero">—</span>}</td>
                  <td className="catn-td catn-td--num">{castCount > 0 ? castCount : <span className="catn-zero">—</span>}</td>
                  <td className="catn-td catn-td--num">{saCount > 0 ? saCount : <span className="catn-zero">—</span>}</td>
                  <td className="catn-td catn-td--addl">
                    <input
                      className="catn-addl-input"
                      type="number"
                      min="0"
                      value={additionals[day.id] ?? ''}
                      placeholder="0"
                      onChange={e => {
                        const v = e.target.value === '' ? 0 : Math.max(0, parseInt(e.target.value, 10) || 0)
                        setAdditional(day.id, v)
                      }}
                    />
                  </td>
                  <td className="catn-td catn-td--num catn-td--total">{total}</td>
                  <td className="catn-td catn-td--num catn-td--adj">{adjusted}</td>
                  <td className="catn-td catn-td--num catn-td--collected">{collected > 0 ? collected : <span className="catn-zero">—</span>}</td>
                  <td className="catn-td catn-td--num catn-td--allow">{allowance > 0 ? allowance : <span className="catn-zero">—</span>}</td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className="catn-foot-row">
              <td className="catn-td catn-td--foot" />
              <td className="catn-td catn-td--foot-label">Totals</td>
              <td className="catn-td catn-td--num catn-td--foot">{totals.ft}</td>
              <td className="catn-td catn-td--num catn-td--foot">{totals.add}</td>
              <td className="catn-td catn-td--num catn-td--foot">{totals.cast}</td>
              <td className="catn-td catn-td--num catn-td--foot">{totals.sa}</td>
              <td className="catn-td catn-td--num catn-td--foot">{totals.addl}</td>
              <td className="catn-td catn-td--num catn-td--foot catn-td--total">{totals.total}</td>
              <td className="catn-td catn-td--num catn-td--foot catn-td--adj">{totals.adjusted}</td>
              <td className="catn-td catn-td--num catn-td--foot catn-td--collected">{totals.collected}</td>
              <td className="catn-td catn-td--num catn-td--foot catn-td--allow">{totals.allowance}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  )
}
