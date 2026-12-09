import { useState, useMemo } from 'react'

import { castNumCompare } from '../lib/castNum'
import { useCrewStore } from '../store/useCrewStore'

const fmtDay = iso => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', {
  weekday: 'short', day: '2-digit', month: 'short',
})

function dayLabel(d) {
  if (d.dayCategory === 'main' && d.dayNumber != null) return `D${d.dayNumber}`
  const cat = d.dayCategory ?? 'day'
  return cat.charAt(0).toUpperCase() + cat.slice(1)
}

// A cast member is a stunt performer when their number carries the "st"
// suffix (1st, 20st) or their name / role says stunt.
const isStuntCast = c =>
  /^\d+\s*st$/i.test(String(c.castNumber ?? '').trim()) || /stunt/i.test(`${c.name ?? ''} ${c.role ?? ''}`)
// Crew Tracker people filed as stunt performers (not the coordinator's own department)
const isStuntCrew = r =>
  r.type === 'crew' && (/stunt\s*(perf|double)/i.test(r.department ?? '') || /stunt\s*(double|perf)/i.test(r.role ?? ''))
const isCoordinator = r => r.type === 'crew' && /stunt\s*co-?ord/i.test(r.role ?? '')
const isActive = b => b.status === 'booked' || b.status === 'hold'

export default function StuntsCalendar({ store }) {
  const { shootDays, castMembers } = store
  const { resources, bookings } = useCrewStore()
  const [view, setView] = useState(() => localStorage.getItem('fm_stuntcal_view') ?? 'calendar')
  function pickView(v) { setView(v); localStorage.setItem('fm_stuntcal_view', v) }

  const days = useMemo(
    () => [...shootDays]
      .filter(d => d.date && d.dayCategory !== 'unscheduled')
      .sort((a, b) => a.date.localeCompare(b.date) || (a.sortOrder ?? 0) - (b.sortOrder ?? 0)),
    [shootDays]
  )

  // ── Performers ─────────────────────────────────────────────────────────────
  // One list of "performers" from both sources, each with the dates they work.
  const { performers, allPerformers, byDate } = useMemo(() => {
    const perf = new Map()   // key → { key, label, short, sub, source, dates:Set, dayIds:Set }
    const add = (key, base) => { if (!perf.has(key)) perf.set(key, { ...base, key, dates: new Set(), dayIds: new Set() }); return perf.get(key) }

    const castBase = c => {
      const hasNum = c.castNumber != null && c.castNumber !== ''
      return {
        source: 'cast', castNumber: c.castNumber,
        label: [hasNum ? `${c.castNumber}.` : null, c.name || '(unnamed)'].filter(Boolean).join(' '),
        short: hasNum ? String(c.castNumber) : (c.name || '?').slice(0, 8),
        sub: c.role || '',
      }
    }
    const crewBase = r => ({
      source: 'crew',
      label: r.name || '(unnamed)',
      short: (r.name || '?').split(/\s+/).map(w => w[0]).join('').slice(0, 3).toUpperCase(),
      sub: r.role || '',
    })

    const stuntCast = new Map(castMembers.filter(isStuntCast).map(c => [c.id, c]))
    for (const d of days) {
      const ids = new Set()
      for (const sc of d.scenes ?? []) for (const id of sc.castMemberIds ?? []) ids.add(id)
      for (const id of d.castMemberIds ?? []) ids.add(id)
      for (const id of ids) {
        const c = stuntCast.get(id)
        if (!c) continue
        const p = add(`cast-${c.id}`, castBase(c))
        p.dates.add(d.date); p.dayIds.add(d.id)
      }
    }

    const stuntCrew = new Map(resources.filter(isStuntCrew).map(r => [r.id, r]))
    for (const b of bookings) {
      const r = stuntCrew.get(b.resourceId)
      if (!r || !b.date || !isActive(b)) continue
      add(`crew-${r.id}`, crewBase(r)).dates.add(b.date)
    }

    const order = (a, b) =>
      (a.source === 'crew') - (b.source === 'crew') ||
      (a.source === 'cast' ? castNumCompare(a.castNumber, b.castNumber) : a.label.localeCompare(b.label))
    const finish = p => {
      const dates = [...p.dates].sort()
      return { ...p, sortedDates: dates, first: dates[0], last: dates[dates.length - 1], count: dates.length }
    }
    const list = [...perf.values()].map(finish).sort(order)
    const dateMap = {}       // iso → performers working that date
    for (const p of list) for (const dt of p.dates) (dateMap[dt] ??= []).push(p)
    // Stunts view: every stunt performer, including those with no days yet
    const everyone = [...list]
    for (const c of stuntCast.values()) if (!perf.has(`cast-${c.id}`)) everyone.push(finish({ ...castBase(c), key: `cast-${c.id}`, dates: new Set() }))
    for (const r of stuntCrew.values()) if (!perf.has(`crew-${r.id}`)) everyone.push(finish({ ...crewBase(r), key: `crew-${r.id}`, dates: new Set() }))
    everyone.sort(order)
    return { performers: list, allPerformers: everyone, byDate: dateMap }
  }, [days, castMembers, resources, bookings])

  // ── Stunt descriptions from the Schedule breakdown ─────────────────────────
  const stuntsByDate = useMemo(() => {
    const out = {}
    for (const d of days) {
      const seen = new Set(out[d.date] ?? [])
      for (const e of d.extras?.stunts ?? []) {
        const t = (e.description ?? '').trim()
        if (t) seen.add(e.scene ? `Sc. ${e.scene} — ${t}` : t)
      }
      if (seen.size) out[d.date] = [...seen]
    }
    return out
  }, [days])

  // ── Stunt coordinator check ────────────────────────────────────────────────
  // On every date a stunt performer works, the coordinator must be in too.
  // "In" = marked on the crew tracker sheet (X or O) where the sheet has a
  // column for that date, otherwise booked on FM's Crew Tracker.
  const coordinators = useMemo(() => resources.filter(isCoordinator), [resources])
  const coordStatus = useMemo(() => {
    const bookedDates = new Map(coordinators.map(c => [c.id, new Set()]))
    for (const b of bookings) if (b.date && isActive(b)) bookedDates.get(b.resourceId)?.add(b.date)
    return date => {
      if (!coordinators.length) return { ok: false, why: 'No stunt coordinator on the Crew Tracker' }
      const missing = []
      for (const c of coordinators) {
        const sc = c.sheetCatering
        const sheetCovers = sc && sc.from && sc.to && date >= sc.from && date <= sc.to
        const onSheet = sheetCovers && ((sc.days ?? []).includes(date) || (sc.allowance ?? []).includes(date))
        const inFM = bookedDates.get(c.id).has(date)
        if (sheetCovers ? onSheet : inFM) return { ok: true, why: `${c.name} is in` }
        missing.push(`${c.name}: ${sheetCovers ? 'no X on the crew tracker sheet' : 'not booked on the Crew Tracker'}${sheetCovers && inFM ? ' (booked in FM)' : ''}`)
      }
      return { ok: false, why: missing.join('; ') }
    }
  }, [coordinators, bookings])

  const stuntDates = useMemo(() => Object.keys(byDate).sort(), [byDate])
  const missingDates = useMemo(() => stuntDates.filter(dt => !coordStatus(dt).ok), [stuntDates, coordStatus])
  // Cross-check: stunts written in the breakdown on a date with no performer
  const noPerformerDates = useMemo(
    () => Object.keys(stuntsByDate).filter(dt => !byDate[dt]).sort(),
    [stuntsByDate, byDate]
  )
  const coordName = coordinators.map(c => c.name).join(' / ') || 'Stunt coordinator'

  function chip(p, date) {
    const isFirst = p.first === date, isLast = p.last === date
    const cls = isFirst && isLast ? ' cc-chip--only' : isFirst ? ' cc-chip--first' : isLast ? ' cc-chip--last' : ''
    return (
      <span key={p.key} className={`cc-chip${cls}`}
        title={`${p.label}${p.sub ? ` (${p.sub})` : ''}${isFirst ? ' — FIRST day' : ''}${isLast ? `${isFirst ? ' and' : ' —'} LAST day` : ''}`}>
        {p.short}
        {isFirst && <span className="cc-flag cc-flag--first">1st</span>}
        {isLast && <span className="cc-flag cc-flag--last">last</span>}
      </span>
    )
  }

  // ── Calendar grid ──────────────────────────────────────────────────────────
  const [calMonth, setCalMonth] = useState(() => (stuntDates[0] ?? days[0]?.date ?? new Date().toISOString().slice(0, 10)).slice(0, 7))
  function shiftMonth(delta) {
    const [y, m] = calMonth.split('-').map(Number)
    setCalMonth(new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7))
  }
  function calCells() {
    const [y, m] = calMonth.split('-').map(Number)
    const startDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate()
    const cells = []
    for (let i = 0; i < startDow; i++) cells.push(null)
    for (let d = 1; d <= dim; d++) {
      const iso = `${calMonth}-${String(d).padStart(2, '0')}`
      cells.push({ iso, dayNum: d, days: days.filter(x => x.date === iso) })
    }
    return cells
  }

  // Every date worth a row in the list view: performers and/or breakdown stunts
  const listDates = useMemo(
    () => [...new Set([...stuntDates, ...Object.keys(stuntsByDate)])].sort(),
    [stuntDates, stuntsByDate]
  )

  return (
    <div className="pm-module">
      <div className="pm-module-head">
        <div>
          <div className="pm-eyebrow">Football Manager</div>
          <h1 className="pm-h1">Stunts Calendar</h1>
          <div className="pm-h1-sub">
            {performers.length} stunt performer{performers.length === 1 ? '' : 's'} across {stuntDates.length} day{stuntDates.length === 1 ? '' : 's'} — first/last days flagged
          </div>
        </div>
        <div className="pm-module-head-actions">
          <div className="gantt-tabs">
            <button className={`gantt-tab${view === 'calendar' ? ' active' : ''}`} onClick={() => pickView('calendar')}>Calendar</button>
            <button className={`gantt-tab${view === 'list' ? ' active' : ''}`} onClick={() => pickView('list')}>List</button>
            <button className={`gantt-tab${view === 'stunts' ? ' active' : ''}`} onClick={() => pickView('stunts')}>Stunts</button>
          </div>
        </div>
      </div>

      {/* Cross-check flags */}
      {stuntDates.length > 0 && (missingDates.length > 0
        ? (
          <div className="stc-banner stc-banner--warn">
            <strong>{coordName} is not in on {missingDates.length} stunt day{missingDates.length === 1 ? '' : 's'}:</strong>{' '}
            {missingDates.map(fmtDay).join(' · ')}
            <div className="stc-banner-sub">Checked against the crew tracker sheet (an X or O under that date); dates the sheet doesn't cover are checked against FM's Crew Tracker.</div>
          </div>
        ) : (
          <div className="stc-banner stc-banner--ok">{coordName} is in on every stunt day.</div>
        ))}
      {noPerformerDates.length > 0 && (
        <div className="stc-banner stc-banner--note">
          <strong>Stunts in the breakdown but no stunt performer scheduled:</strong>{' '}
          {noPerformerDates.map(fmtDay).join(' · ')}
        </div>
      )}

      {/* Performer spans */}
      {view !== 'stunts' && <div className="crew-db-table-wrap" style={{ marginBottom: 18 }}>
        <table className="crew-db-table">
          <thead>
            <tr>
              <th className="crew-db-th">Stunt performer</th>
              <th className="crew-db-th">Role</th>
              <th className="crew-db-th">From</th>
              <th className="crew-db-th">First day</th>
              <th className="crew-db-th">Last day</th>
              <th className="crew-db-th">Days</th>
            </tr>
          </thead>
          <tbody>
            {performers.map(p => (
              <tr key={p.key} className="crew-db-row">
                <td className="crew-db-cell" style={{ fontWeight: 600 }}>{p.label}</td>
                <td className="crew-db-cell" style={{ color: '#6b7280' }}>{p.sub || '—'}</td>
                <td className="crew-db-cell" style={{ color: '#6b7280' }}>{p.source === 'cast' ? 'Schedule' : 'Crew Tracker'}</td>
                <td className="crew-db-cell"><span className="cc-date cc-date--first">{fmtDay(p.first)}</span></td>
                <td className="crew-db-cell"><span className="cc-date cc-date--last">{fmtDay(p.last)}</span></td>
                <td className="crew-db-cell">{p.count}</td>
              </tr>
            ))}
            {performers.length === 0 && (
              <tr><td className="crew-db-cell" colSpan={6} style={{ color: '#9ca3af' }}>
                No stunt performers scheduled yet — they come from cast numbered “st” (or named stunt) in the Schedule, and stunt performers booked on the Crew Tracker.
              </td></tr>
            )}
          </tbody>
        </table>
      </div>}

      {view === 'stunts' && allPerformers.map(p => (
        <div key={p.key} className="sa-day-card">
          <div className="sa-day-head">
            <span className="sa-day-label">{p.label}</span>
            {p.sub && <span className="sa-day-loc">{p.sub}</span>}
            <span className="sa-day-loc">{p.source === 'cast' ? 'Schedule' : 'Crew Tracker'}</span>
            <span className="sa-day-total">{p.count ? `${p.count} day${p.count === 1 ? '' : 's'}` : 'Not scheduled'}</span>
          </div>
          {p.count > 0
            ? (
              <div className="cc-list-chips">
                {p.sortedDates.map(date => {
                  const isFirst = p.first === date, isLast = p.last === date
                  const dd = days.filter(d => d.date === date)
                  const coord = coordStatus(date)
                  return (
                    <span key={date} className={`cc-list-item${isFirst ? ' is-first' : ''}${isLast ? ' is-last' : ''}`}
                      title={[...(stuntsByDate[date] ?? []), coord.ok ? null : `Coordinator not in — ${coord.why}`].filter(Boolean).join('\n')}>
                      {dd.length > 0 && <><strong>{dd.map(dayLabel).join(' / ')}</strong>&nbsp;</>}{fmtDay(date)}
                      {!coord.ok && <span className="cc-flag cc-flag--last">⚠ NO COORD</span>}
                      {isFirst && <span className="cc-flag cc-flag--first">FIRST DAY</span>}
                      {isLast && <span className="cc-flag cc-flag--last">LAST DAY</span>}
                    </span>
                  )
                })}
              </div>
            ) : <div className="stc-none">No days in the schedule yet.</div>}
        </div>
      ))}
      {view === 'stunts' && allPerformers.length === 0 && <div className="stc-none">No stunt performers yet.</div>}

      {view === 'calendar' && (
        <>
          <div className="cal-nav" style={{ marginBottom: 10 }}>
            <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={() => shiftMonth(-1)}>‹</button>
            <span className="sa-cal-month">
              {new Date(calMonth + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}
            </span>
            <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={() => shiftMonth(1)}>›</button>
          </div>
          <div className="sa-cal-grid">
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => <div key={d} className="sa-cal-dow">{d}</div>)}
            {calCells().map((cell, i) => {
              if (cell === null) return <div key={`b${i}`} className="sa-cal-cell sa-cal-cell--blank" />
              const perf = byDate[cell.iso] ?? []
              const stunts = stuntsByDate[cell.iso] ?? []
              const coord = perf.length ? coordStatus(cell.iso) : null
              return (
                <div key={cell.iso} className={`sa-cal-cell${cell.days.length ? ' sa-cal-cell--shoot' : ''}${coord && !coord.ok ? ' stc-cell--warn' : ''}`}>
                  <div className="sa-cal-daynum">{cell.dayNum}</div>
                  {cell.days.map(d => <div key={d.id} className="sa-cal-chip">{dayLabel(d)}</div>)}
                  {perf.length > 0 && <div className="cc-chips">{perf.map(p => chip(p, cell.iso))}</div>}
                  {coord && (
                    <div className={`stc-coord${coord.ok ? ' stc-coord--ok' : ' stc-coord--miss'}`} title={coord.why}>
                      {coord.ok ? '✓ Coordinator in' : '⚠ Coordinator not in'}
                    </div>
                  )}
                  {stunts.length > 0 && (
                    <ul className="stc-stunts" title={stunts.join('\n')}>
                      {stunts.map((s, k) => <li key={k}>{s}</li>)}
                    </ul>
                  )}
                </div>
              )
            })}
          </div>
        </>
      )}

      {view === 'list' && listDates.map(date => {
        const perf = byDate[date] ?? []
        const stunts = stuntsByDate[date] ?? []
        const coord = perf.length ? coordStatus(date) : null
        const dd = days.filter(d => d.date === date)
        return (
          <div key={date} className="sa-day-card">
            <div className="sa-day-head">
              <span className="sa-day-label">{dd.length ? dd.map(dayLabel).join(' / ') : 'No shoot day'}</span>
              <span className="sa-day-date">{fmtDay(date)}</span>
              {dd[0]?.location && <span className="sa-day-loc">{dd[0].location}</span>}
              {coord && (
                <span className={`stc-coord${coord.ok ? ' stc-coord--ok' : ' stc-coord--miss'}`} title={coord.why}>
                  {coord.ok ? `✓ ${coordName} in` : `⚠ ${coord.why}`}
                </span>
              )}
              <span className="sa-day-total">{perf.length} performer{perf.length === 1 ? '' : 's'}</span>
            </div>
            {perf.length > 0
              ? (
                <div className="cc-list-chips">
                  {perf.map(p => {
                    const isFirst = p.first === date, isLast = p.last === date
                    return (
                      <span key={p.key} className={`cc-list-item${isFirst ? ' is-first' : ''}${isLast ? ' is-last' : ''}`}>
                        {p.label}
                        {isFirst && <span className="cc-flag cc-flag--first">FIRST DAY</span>}
                        {isLast && <span className="cc-flag cc-flag--last">LAST DAY</span>}
                      </span>
                    )
                  })}
                </div>
              ) : <div className="stc-none">No stunt performer scheduled on this day.</div>}
            {stunts.length > 0 && (
              <ul className="stc-stunts stc-stunts--list">
                {stunts.map((s, k) => <li key={k}>{s}</li>)}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}
