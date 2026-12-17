import { useState, useEffect, useRef, useMemo } from 'react'
import { useFullCrewList } from '../store/useFullCrewList'
import { useCrewStore }            from '../store/useCrewStore'
import { useBackpageStore }        from '../store/useBackpageStore'
import { sheetAllowance }          from '../lib/sheetCatering'
import { exportBackpageXLSX }      from '../lib/exportBackpage'
import { exportBackpagePDF }       from '../lib/exportBackpagePDF'
import { generatePreCallSummary }  from '../lib/backpageSummary'

// ─── Time helpers ─────────────────────────────────────────────────────────────

function addMins(timeStr, mins) {
  if (!timeStr) return ''
  const [h, m] = timeStr.split(':').map(Number)
  const total  = h * 60 + (m || 0) + mins
  const norm   = ((total % 1440) + 1440) % 1440
  return `${String(Math.floor(norm / 60)).padStart(2, '0')}:${String(norm % 60).padStart(2, '0')}`
}

function calcWrapTime(generalCall, dayType, production, lunchIncluded = true) {
  if (!generalCall) return null
  const type  = dayType || production.defaultDayType || 'SWD'
  const lunch = lunchIncluded
    ? (type === 'CWD'  ? (production.cwdLunch  ?? 0)
     : type === 'SCWD' ? (production.scwdLunch ?? 30)
     :                   (production.swdLunch  ?? 60))
    : 0
  return addMins(generalCall, (production.workHours ?? 10) * 60 + lunch)
}

function fmt24(timeStr) { return timeStr || '—' }

function fmtMins(mins) {
  if (!mins || mins === 0) return null
  const h = Math.floor(Math.abs(mins) / 60)
  const m = Math.abs(mins) % 60
  const parts = []
  if (h) parts.push(`${h}hr`)
  if (m) parts.push(`${m}min`)
  return parts.join(' ')
}

// Label for day selector dropdown
function dayOptionLabel(d) {
  const dateStr = d.date
    ? new Date(d.date + 'T00:00:00').toLocaleDateString('en-GB', {
        weekday: 'short', day: '2-digit', month: 'short',
      })
    : 'No date'
  if (d.dayCategory === 'main') {
    return `D${d.dayNumber} — ${dateStr}${d.locations?.[0] ? ` · ${d.locations[0]}` : ''}`
  }
  const cat = d.dayCategory
    ? d.dayCategory.charAt(0).toUpperCase() + d.dayCategory.slice(1)
    : 'Day'
  return `${cat} — ${dateStr}${d.locations?.[0] ? ` · ${d.locations[0]}` : ''}`
}

// ─── CrewRow ──────────────────────────────────────────────────────────────────

const STATUS_OPTIONS = ['work', 'O/C', 'SPL', 'N/A', 'PREP', 'MAIN', 'OTHER']

// Maps a sub-unit dayCategory to the label written on the main day
// when the coordinator moves someone from main to that unit.
function subUnitLabel(dayCategory) {
  if (dayCategory === 'prep')      return 'PREP'
  if (dayCategory === 'other')     return 'OTHER'
  if (dayCategory === 'rehearsal') return 'REHR'
  return 'SPL'
}

/**
 * Status derivation for FULLTIME crew (no Gantt booking).
 * Cross-references sibling days on the same date via backpage_member_overrides.
 */
function getEffectiveStatus(dayId, dayCategory, sameDateDays, memberId, ownOverride, getMemberOverride) {
  const ownSt = ownOverride?.status ?? 'work'
  if (ownSt === 'N/A' || ownSt === 'O/C') return ownSt

  if (dayCategory !== 'main' && sameDateDays?.length > 0) {
    const mainDay = sameDateDays.find(d => d.dayCategory === 'main')
    if (mainDay) {
      const mainSt = getMemberOverride(mainDay.id, memberId)?.status ?? 'work'
      if (mainSt === 'N/A' || mainSt === 'O/C') return mainSt
      if (mainSt === 'work' && ownSt === 'work' && !ownOverride?.callTime) return 'MAIN'
      if (mainSt === 'SPL' || mainSt === 'PREP' || mainSt === 'OTHER') {
        return mainSt === subUnitLabel(dayCategory) ? ownSt : mainSt
      }
      return ownSt
    }
  }

  if (dayCategory === 'main' && sameDateDays?.length > 0 && ownSt === 'work') {
    for (const sd of sameDateDays) {
      const subSt = getMemberOverride(sd.id, memberId)?.status ?? 'work'
      if (subSt === 'N/A' || subSt === 'O/C') return subSt
    }
  }

  return ownSt
}

// Status for additional (Gantt) crew: just read the override, default to 'work'.
// The three allowed values are 'work', 'O/C', and 'N/A'.
function additionalCrewStatus(override) {
  const s = override?.status
  if (s === 'O/C' || s === 'N/A') return s
  return 'work'
}

function CrewRow({
  m, dayId, deptCall, deptWrap,
  dayCategory, sameDateDays,
  getMemberOverride, upsertMemberOverride,
  isAdditional,   // bool — true for Gantt-booked crew
  noLunch = false, // "O" on the crew tracker that day → catering allowance, no lunch
}) {
  const override = getMemberOverride(dayId, m.id)

  const [lCall, setLCall] = useState(override?.callTime ?? '')
  const [lWrap, setLWrap] = useState(override?.wrapTime ?? '')
  useEffect(() => setLCall(override?.callTime ?? ''), [override?.callTime])
  useEffect(() => setLWrap(override?.wrapTime ?? ''), [override?.wrapTime])

  function commitCall() { upsertMemberOverride(dayId, m.id, 'callTime', lCall) }
  function commitWrap() { upsertMemberOverride(dayId, m.id, 'wrapTime', lWrap) }

  const hasCallOv     = Boolean(lCall)
  const hasWrapOv     = Boolean(lWrap)
  const lunch         = !noLunch && (override?.lunch ?? true)
  const scenechronize = override?.scenechronize ?? false
  const exclude       = override?.exclude       ?? false

  // Additional crew: simple override-based status (Work / O/C / N/A only).
  // Fulltime crew: cross-day derivation from backpage_member_overrides.
  const status = isAdditional
    ? additionalCrewStatus(override)
    : getEffectiveStatus(dayId, dayCategory, sameDateDays, m.id, override, getMemberOverride)

  const isOffWork = status !== 'work'
  const isNA      = status === 'N/A'

  // Additional crew: Work / O/C / N/A only — no unit-switching options.
  // Fulltime crew: full STATUS_OPTIONS minus the current page's own unit label.
  const selfStatus    = dayCategory === 'main' ? 'MAIN' : subUnitLabel(dayCategory)
  const visibleOptions = isAdditional
    ? ['work', 'O/C', 'N/A']
    : STATUS_OPTIONS.filter(opt => opt !== selfStatus)

  const rowClass = [
    'bp-crew-row',
    (isOffWork || exclude) ? 'bp-crew-row--dimmed' : '',
    isNA                   ? 'bp-crew-row--na'     : '',
  ].filter(Boolean).join(' ')

  return (
    <tr className={rowClass}>
      <td className="bp-td bp-td-name">{m.name || <span className="bp-empty-name">—</span>}</td>
      <td className="bp-td bp-td-role">{m.role}</td>

      {/* Status dropdown */}
      <td className="bp-td bp-td-status">
        <select
          className={`bp-status-select${isOffWork ? ' is-offwork' : ''}`}
          title={override?.statusInherited ? 'Carried over from the previous day — change it here to set this day' : undefined}
          value={status}
          onChange={e => {
            const newVal = e.target.value

            if (isAdditional) {
              // Simple override write — no Gantt sync
              upsertMemberOverride(dayId, m.id, 'status', newVal)
              return
            }

            // ── Fulltime crew: bidirectional override logic ─────────────────
            if (dayCategory !== 'main' && sameDateDays?.length > 0) {
              const mainDay = sameDateDays.find(d => d.dayCategory === 'main')
              if (mainDay) {
                const mainSt = getMemberOverride(mainDay.id, m.id)?.status ?? 'work'
                if (mainSt === 'work' && newVal === 'work') {
                  upsertMemberOverride(mainDay.id, m.id, 'status', subUnitLabel(dayCategory))
                  return
                }
                if (newVal === 'MAIN') {
                  upsertMemberOverride(mainDay.id, m.id, 'status', 'work')
                  return
                }
              }
            }
            upsertMemberOverride(dayId, m.id, 'status', newVal)
          }}
        >
          {visibleOptions.map(opt => (
            <option key={opt} value={opt}>{opt === 'work' ? 'Work' : opt}</option>
          ))}
        </select>
      </td>

      {/* Call time — shows status label when off-work, editable when working */}
      <td className="bp-td bp-td-time">
        {isOffWork ? (
          <span className="bp-status-label">{status}</span>
        ) : (
          <div className="bp-time-cell">
            <input
              className={`bp-time-input${hasCallOv ? ' is-override' : ''}`}
              value={lCall}
              placeholder={deptCall || '—'}
              onChange={e => setLCall(e.target.value)}
              onBlur={commitCall}
              title={hasCallOv ? 'Override active — clear to use dept default' : 'Type to override'}
            />
            {hasCallOv && (
              <button
                className="bp-clear-btn"
                title="Clear override"
                onMouseDown={e => e.preventDefault()}
                onClick={() => { setLCall(''); upsertMemberOverride(dayId, m.id, 'callTime', '') }}
              >×</button>
            )}
          </div>
        )}
      </td>

      {/* Wrap time — hidden when off-work */}
      <td className="bp-td bp-td-time">
        {!isOffWork && (
          <div className="bp-time-cell">
            <input
              className={`bp-time-input${hasWrapOv ? ' is-override' : ''}`}
              value={lWrap}
              placeholder={deptWrap || '—'}
              onChange={e => setLWrap(e.target.value)}
              onBlur={commitWrap}
              title={hasWrapOv ? 'Override active — clear to use dept default' : 'Type to override'}
            />
            {hasWrapOv && (
              <button
                className="bp-clear-btn"
                title="Clear override"
                onMouseDown={e => e.preventDefault()}
                onClick={() => { setLWrap(''); upsertMemberOverride(dayId, m.id, 'wrapTime', '') }}
              >×</button>
            )}
          </div>
        )}
      </td>

      {/* Exclude */}
      <td className="bp-td bp-td-check">
        <input type="checkbox" className="bp-row-check bp-row-check--exclude"
          checked={exclude}
          title={override?.excludeInherited ? 'Excluded — carried over from the previous day. Click to include on this day'
            : exclude ? 'Excluded — click to include' : 'Included — click to exclude'}
          onChange={e => upsertMemberOverride(dayId, m.id, 'exclude', e.target.checked)}
        />
      </td>

      {/* Lunch */}
      <td className="bp-td bp-td-check">
        <input type="checkbox" className="bp-row-check"
          checked={lunch}
          disabled={noLunch}
          title={noLunch ? 'O on the crew tracker — catering allowance, no lunch' : lunch ? 'Taking lunch' : 'No lunch'}
          onChange={e => upsertMemberOverride(dayId, m.id, 'lunch', e.target.checked)}
        />
      </td>

      {/* Scenechronize */}
      <td className="bp-td bp-td-check">
        <input type="checkbox" className="bp-row-check"
          checked={scenechronize}
          title={scenechronize ? 'On Scenechronize' : 'Not on Scenechronize'}
          onChange={e => upsertMemberOverride(dayId, m.id, 'scenechronize', e.target.checked)}
        />
      </td>
    </tr>
  )
}

// ─── DeptSection ──────────────────────────────────────────────────────────────

function DeptSection({
  dept, members, dayId, generalCall, wrapTime,
  dayCategory, sameDateDays,
  getDeptSetting, upsertDeptSetting,
  getMemberOverride, upsertMemberOverride,
  isAdditional,   // bool — true for the Additional Crew sections
  allowanceIds,   // Set of member ids with an "O" on the tracker this day
}) {
  const setting     = getDeptSetting(dayId, dept)
  const preCallMins = setting.preCallMins ?? 0
  const derigMins   = setting.derigMins   ?? 0

  const deptCall = generalCall ? addMins(generalCall, -preCallMins) : null
  const deptWrap = wrapTime    ? addMins(wrapTime,     derigMins)   : null

  // ── Select-all state ──────────────────────────────────────────────────────
  const lunchable  = members.filter(m => !allowanceIds?.has(m.id))
  const lunchCount = lunchable.filter(m => (getMemberOverride(dayId, m.id)?.lunch ?? true)).length
  const lunchN     = lunchable.length
  const scCount    = members.filter(m => (getMemberOverride(dayId, m.id)?.scenechronize ?? false)).length
  const n          = members.length

  const lunchAllRef = useRef(null)
  const scAllRef    = useRef(null)

  useEffect(() => {
    if (lunchAllRef.current) lunchAllRef.current.indeterminate = lunchCount > 0 && lunchCount < lunchN
  }, [lunchCount, lunchN])
  useEffect(() => {
    if (scAllRef.current) scAllRef.current.indeterminate = scCount > 0 && scCount < n
  }, [scCount, n])

  function toggleAllLunch() {
    const newVal = lunchCount < lunchN   // if not all on, turn all on; if all on, turn all off
    lunchable.forEach(m => upsertMemberOverride(dayId, m.id, 'lunch', newVal))
  }
  function toggleAllSc() {
    const newVal = scCount < n
    members.forEach(m => upsertMemberOverride(dayId, m.id, 'scenechronize', newVal))
  }

  return (
    <div className="bp-dept">
      {/* Dept header row */}
      <div className="bp-dept-head">
        <span className="bp-dept-name">{dept}</span>

        <div className="bp-dept-controls">
          <label className="bp-ctrl-label">Pre-call</label>
          <input
            className="bp-ctrl-input"
            type="number"
            min="0"
            step="5"
            value={preCallMins}
            onChange={e => upsertDeptSetting(dayId, dept, 'preCallMins', Number(e.target.value) || 0)}
            title="Minutes before general call"
          />
          <span className="bp-ctrl-unit">min</span>
          {deptCall && <span className="bp-ctrl-result">→ {fmt24(deptCall)}</span>}
        </div>

        <div className="bp-dept-controls">
          <label className="bp-ctrl-label">Derig</label>
          <input
            className="bp-ctrl-input"
            type="number"
            min="0"
            step="5"
            value={derigMins}
            onChange={e => upsertDeptSetting(dayId, dept, 'derigMins', Number(e.target.value) || 0)}
            title="Minutes after wrap time"
          />
          <span className="bp-ctrl-unit">min</span>
          {deptWrap && <span className="bp-ctrl-result">→ {fmt24(deptWrap)}</span>}
        </div>

        <span className="bp-dept-count">{members.length}</span>
      </div>

      {/* Crew table */}
      <table className="bp-crew-table">
        <thead>
          <tr>
            <th className="bp-th">Name</th>
            <th className="bp-th">Role</th>
            <th className="bp-th bp-th-status">Status</th>
            <th className="bp-th bp-th-time">Call</th>
            <th className="bp-th bp-th-time">Wrap</th>
            <th className="bp-th bp-th-check" title="Exclude from backpage and export">Ex</th>
            <th className="bp-th bp-th-check" title="Lunch — click to toggle all">
              <label className="bp-th-selectall">
                <span className="bp-th-check-label">L</span>
                <input
                  ref={lunchAllRef}
                  type="checkbox"
                  className="bp-row-check"
                  checked={lunchN > 0 && lunchCount === lunchN}
                  onChange={toggleAllLunch}
                />
              </label>
            </th>
            <th className="bp-th bp-th-check" title="Scenechronize — click to toggle all">
              <label className="bp-th-selectall">
                <span className="bp-th-check-label">Sc</span>
                <input
                  ref={scAllRef}
                  type="checkbox"
                  className="bp-row-check"
                  checked={scCount === n && n > 0}
                  onChange={toggleAllSc}
                />
              </label>
            </th>
          </tr>
        </thead>
        <tbody>
          {members.map(m => (
            <CrewRow
              key={m.id}
              m={m}
              dayId={dayId}
              deptCall={deptCall}
              deptWrap={deptWrap}
              dayCategory={dayCategory}
              sameDateDays={sameDateDays}
              noLunch={Boolean(allowanceIds?.has(m.id))}
              getMemberOverride={getMemberOverride}
              upsertMemberOverride={upsertMemberOverride}
              isAdditional={isAdditional}
            />
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ─── Main component ───────────────────────────────────────────────────────────

export default function Backpage({ store }) {
  const { production, shootDays } = store
  const { members: allFulltime }       = useFullCrewList()
  const { resources, bookings } = useCrewStore()
  const {
    loading: bpLoading,
    getDeptSetting,    upsertDeptSetting,
    getDaySetting,     upsertDaySetting,
    getMemberOverride, upsertMemberOverride,
  } = useBackpageStore()

  const [exporting,    setExporting]    = useState(false)
  const [exportingPDF, setExportingPDF] = useState(false)
  const [summaryCopied, setSummaryCopied] = useState(false)

  // ── All productive days (main + splinter + prep + other) ──────────────
  // Any day with a recognised dayCategory gets a backpage, regardless of
  // isNonShootDay (splinter is a real shoot day; prep/other may be flagged
  // as non-shoot but still need a backpage).
  const allDays = shootDays
    .filter(d => ['main', 'splinter', 'prep', 'rehearsal', 'other'].includes(d.dayCategory))
    .sort((a, b) => (a.date < b.date ? -1 : 1))

  const today       = new Date().toISOString().slice(0, 10)
  const todayDayId  = allDays.find(d => d.date === today)?.id ?? null

  const BP_DAY_KEY = 'fm_bp_day_id'
  const [selectedDayId, setSelectedDayIdRaw] = useState(() => {
    const saved = localStorage.getItem(BP_DAY_KEY)
    if (saved && allDays.find(d => d.id === saved)) return saved
    return (
      allDays.find(d => d.date === today)?.id ??
      allDays.find(d => d.date >= today)?.id  ??
      allDays[0]?.id ?? null
    )
  })

  function setSelectedDayId(id) {
    setSelectedDayIdRaw(id)
    if (id) localStorage.setItem(BP_DAY_KEY, id)
    else     localStorage.removeItem(BP_DAY_KEY)
  }

  // The saved day id can go stale (production switch, deleted day, or days not
  // yet loaded when the initializer ran) — re-resolve whenever days change so
  // the page never shows an empty body under a day selector.
  useEffect(() => {
    if (allDays.length === 0) return
    if (selectedDayId && allDays.some(d => d.id === selectedDayId)) return
    setSelectedDayIdRaw(
      allDays.find(d => d.date === today)?.id ??
      allDays.find(d => d.date >= today)?.id  ??
      allDays[0]?.id ?? null
    )
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDays])

  const currentIdx = allDays.findIndex(d => d.id === selectedDayId)
  const prevDay    = currentIdx > 0                    ? allDays[currentIdx - 1] : null
  const nextDay    = currentIdx < allDays.length - 1   ? allDays[currentIdx + 1] : null

  const day              = shootDays.find(d => d.id === selectedDayId) ?? null
  const daySetting       = day ? getDaySetting(day.id) : null
  const lunchIncluded    = daySetting?.lunchIncluded ?? true
  const scenechronize    = daySetting?.scenechronize  ?? false
  const effectiveDayType = day ? (day.dayType || production.defaultDayType || 'SWD') : null
  const wrapTime         = day ? calcWrapTime(day.generalCall, day.dayType, production, lunchIncluded) : null

  // ── Same-date sibling days (for cross-day status derivation) ───────────
  // e.g. main + splinter on same calendar date → statuses cross-reference
  const sameDateDays = day
    ? allDays.filter(d => d.date === day.date && d.id !== day.id)
    : []

  // ── Gantt booking sync ─────────────────────────────────────────────────
  // Called by the additional crew status dropdown.
  // Uses direct Supabase writes (no stale-closure issues).
  // Realtime channel propagates changes to both Backpage and Gantt.
  //
  // Actions:
  //   restore-booked  → set current unit booking back to 'booked'
  //   move-unit       → cancel current, activate target unit
  //   set-unavailable → N/A (unavailable) or O/C (cancelled) in Gantt

  // Fulltime crew who haven't started yet are left off the day entirely (page,
  // counts and exports). No start date → always listed.
  const members = useMemo(
    () => (day?.date ? allFulltime.filter(m => !m.startDate || m.startDate <= day.date) : allFulltime),
    [allFulltime, day?.date]
  )

  // ── Group fulltime crew by department ──────────────────────────────────
  const FALLBACK = 'Unassigned'
  const groupMap = {}
  for (const m of members) {
    const key = m.department.trim() || FALLBACK
    if (!groupMap[key]) groupMap[key] = []
    groupMap[key].push(m)
  }
  const depts = Object.keys(groupMap).sort((a, b) => {
    if (a === FALLBACK) return 1
    if (b === FALLBACK) return -1
    return a.localeCompare(b)
  })

  // ── Additional crew (Gantt resources with any booking on this day) ────────
  // Include ALL booking statuses (booked, hold, unavailable, cancelled) so that
  // crew who have been set to N/A or moved to another unit still appear on this
  // backpage (dimmed/labelled), giving the coordinator full visibility.
  const additionalBookingMap = useMemo(() => {
    if (!day) return {}
    const isMain = day.dayCategory === 'main'
    const map = {}
    for (const b of bookings) {
      const match = isMain
        ? (b.date === day.date && !b.dayId)
        : (b.dayId === day.id)
      if (match) map[b.resourceId] = b
    }
    return map
  }, [day, bookings])

  const additionalMembers = useMemo(() => {
    const ids = new Set(Object.keys(additionalBookingMap))
    return resources
      .filter(r => r.type === 'crew' && r.crewClass === 'additional' && ids.has(r.id))
      .sort((a, b) => a.sortOrder - b.sortOrder)
  }, [additionalBookingMap, resources])

  // "O" on the crew tracker that day = working, catering allowance, no lunch.
  // Full-time: from the sheet marks; dailies/vendors: the booking's catering flag.
  const allowanceIds = useMemo(() => {
    const ids = new Set()
    if (!day) return ids
    const resById = new Map(resources.map(r => [r.id, r]))
    for (const m of members) if (sheetAllowance(resById.get(m.id), day.date) === true) ids.add(m.id)
    for (const [id, b] of Object.entries(additionalBookingMap)) if (b.catering === false) ids.add(id)
    return ids
  }, [day, members, resources, additionalBookingMap])

  const addGroupMap = useMemo(() => {
    const map = {}
    for (const m of additionalMembers) {
      const key = m.department.trim() || FALLBACK
      if (!map[key]) map[key] = []
      map[key].push(m)
    }
    return map
  }, [additionalMembers])

  const addDepts = useMemo(() =>
    Object.keys(addGroupMap).sort((a, b) => {
      if (a === FALLBACK) return 1
      if (b === FALLBACK) return -1
      return a.localeCompare(b)
    })
  , [addGroupMap])

  // ── Excel export ───────────────────────────────────────────────────────
  // Whether the exports carry OUT (wrap) times — remembered per browser
  const [includeOut, setIncludeOut] = useState(() => localStorage.getItem('fm_bp_include_out') !== '0')
  // Excluded ("Ex") people are left off the page and the exports; this only
  // brings them back into view so they can be un-ticked.
  const [showExcluded, setShowExcluded] = useState(() => localStorage.getItem('fm_bp_show_excluded') === '1')
  const isExcluded = m => Boolean(day && getMemberOverride(day.id, m.id)?.exclude)
  const shown      = list => (showExcluded ? (list ?? []) : (list ?? []).filter(m => !isExcluded(m)))

  async function handleExport() {
    if (!day || exporting) return
    setExporting(true)
    try {
      function buildDeptRows(deptList, sourceMap, settingsKeyFn) {
        return deptList.map(dept => {
          const key         = settingsKeyFn(dept)
          const setting     = getDeptSetting(day.id, key)
          const preCallMins = setting.preCallMins ?? 0
          const derigMins   = setting.derigMins   ?? 0
          const deptCall    = day.generalCall ? addMins(day.generalCall, -preCallMins) : ''
          const deptWrap    = wrapTime        ? addMins(wrapTime,         derigMins)   : ''
          return {
            name: key,
            members: (sourceMap[dept] ?? []).filter(m => !isExcluded(m)).map(m => {
              const ov = getMemberOverride(day.id, m.id)
              // Use the same cross-day derivation as the UI
              const st        = getEffectiveStatus(day.id, day.dayCategory, sameDateDays, m.id, ov, getMemberOverride)
              const isOffWork = st !== 'work'
              return {
                name:     m.name,
                role:     m.role,
                callTime: isOffWork ? st   : (ov?.callTime || deptCall || ''),
                wrapTime: isOffWork ? ''   : (ov?.wrapTime || deptWrap || ''),
                excluded: ov?.exclude ?? false,
                status:   st,
              }
            }),
          }
        }).filter(d => d.members.length > 0)
      }

      // Fulltime crew — settings key is just the dept name
      const exportDepts    = buildDeptRows(depts,    groupMap,    d => d)
      // Additional crew — settings key includes the "- Additional" suffix (matches UI)
      const exportAddDepts = buildDeptRows(addDepts, addGroupMap, d => `${d} - Additional`)

      await exportBackpageXLSX({ production, day, depts: exportDepts, addDepts: exportAddDepts, includeOut })
    } catch (err) {
      console.error('[backpage] export error:', err)
      alert('Export failed — check console for details.')
    } finally {
      setExporting(false)
    }
  }

  // ── PDF export ────────────────────────────────────────────────────────
  async function handleExportPDF() {
    if (!day || exportingPDF) return
    setExportingPDF(true)
    try {
      function buildDeptRows(deptList, sourceMap, settingsKeyFn) {
        return deptList.map(dept => {
          const key         = settingsKeyFn(dept)
          const setting     = getDeptSetting(day.id, key)
          const preCallMins = setting.preCallMins ?? 0
          const derigMins   = setting.derigMins   ?? 0
          const deptCall    = day.generalCall ? addMins(day.generalCall, -preCallMins) : ''
          const deptWrap    = wrapTime        ? addMins(wrapTime,         derigMins)   : ''
          return {
            name: key,
            members: (sourceMap[dept] ?? []).filter(m => !isExcluded(m)).map(m => {
              const ov = getMemberOverride(day.id, m.id)
              const st        = getEffectiveStatus(day.id, day.dayCategory, sameDateDays, m.id, ov, getMemberOverride)
              const isOffWork = st !== 'work'
              return {
                name:     m.name,
                role:     m.role,
                callTime: isOffWork ? st : (ov?.callTime || deptCall || ''),
                wrapTime: isOffWork ? '' : (ov?.wrapTime || deptWrap || ''),
                excluded: ov?.exclude ?? false,
                status:   st,
              }
            }),
          }
        }).filter(d => d.members.length > 0)
      }

      const exportDepts    = buildDeptRows(depts,    groupMap,    d => d)
      const exportAddDepts = buildDeptRows(addDepts, addGroupMap, d => `${d} - Additional`)

      exportBackpagePDF({ production, day, depts: exportDepts, addDepts: exportAddDepts, includeOut })
    } catch (err) {
      console.error('[backpage] PDF export error:', err)
      alert('PDF export failed — check console for details.')
    } finally {
      setExportingPDF(false)
    }
  }

  // ── Lunch / Scenechronize totals (fulltime + additional) ───────────────
  const allDayMembers      = day ? [...members, ...additionalMembers].filter(m => !isExcluded(m)) : []
  const excludedCount      = day ? [...members, ...additionalMembers].filter(isExcluded).length : 0
  const totalCrew          = allDayMembers.length
  const totalLunch         = day
    ? allDayMembers.filter(m => !allowanceIds.has(m.id) && (getMemberOverride(day.id, m.id)?.lunch ?? true)).length
    : 0
  const totalScenechronize = day
    ? allDayMembers.filter(m => (getMemberOverride(day.id, m.id)?.scenechronize ?? false)).length
    : 0

  // ── Pre-call summary ────────────────────────────────────────────────────

  const preCallSummary = day
    ? generatePreCallSummary({
        dayId:             day.id,
        depts,
        groupMap,
        addDepts,
        addGroupMap,
        getDeptSetting,
        getMemberOverride,
        generalCall:       day.generalCall,
      })
    : ''

  async function copySummary() {
    if (!preCallSummary) return
    try {
      await navigator.clipboard.writeText(preCallSummary)
    } catch {
      const el = document.createElement('textarea')
      el.value = preCallSummary
      document.body.appendChild(el); el.select(); document.execCommand('copy')
      document.body.removeChild(el)
    }
    setSummaryCopied(true)
    setTimeout(() => setSummaryCopied(false), 2000)
  }

  // ── Empty states ────────────────────────────────────────────────────

  if (allDays.length === 0) {
    return (
      <div className="bp-empty-wrap">
        <div className="bp-empty-icon">📋</div>
        <div className="bp-empty-title">No shoot days yet</div>
        <div className="bp-empty-sub">Generate shoot days in Project Setup to use the Backpage.</div>
      </div>
    )
  }

  if (members.length === 0) {
    return (
      <div className="bp-empty-wrap">
        <div className="bp-empty-icon">👥</div>
        <div className="bp-empty-title">No fulltime crew yet</div>
        <div className="bp-empty-sub">Add crew in Crew Times → Fulltime Crew first.</div>
      </div>
    )
  }

  return (
    <div className={`bp-wrap bp-wrap--${day?.dayCategory ?? 'main'}`}>

      {/* ── Day selector bar ──────────────────────────────────────────────── */}
      <div className="bp-selector-bar">
        <div className="bp-selector-l">
          <label className="bp-selector-label">Day</label>
          <button
            className="pm-btn pm-btn--ghost pm-btn--sm bp-nav-btn"
            onClick={() => prevDay && setSelectedDayId(prevDay.id)}
            disabled={!prevDay}
            title={prevDay ? dayOptionLabel(prevDay) : 'No previous day'}
          >‹</button>
          <select
            className="bp-day-select"
            value={selectedDayId ?? ''}
            onChange={e => setSelectedDayId(e.target.value || null)}
          >
            {allDays.map(d => (
              <option key={d.id} value={d.id}>{dayOptionLabel(d)}</option>
            ))}
          </select>
          <button
            className="pm-btn pm-btn--ghost pm-btn--sm bp-nav-btn"
            onClick={() => nextDay && setSelectedDayId(nextDay.id)}
            disabled={!nextDay}
            title={nextDay ? dayOptionLabel(nextDay) : 'No next day'}
          >›</button>
        </div>

        {/* Info pills */}
        {day && (
          <div className="bp-selector-info">
            {day.date && (
              <span className="bp-info-pill">
                {new Date(day.date + 'T00:00:00').toLocaleDateString('en-GB', {
                  weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
                })}
              </span>
            )}
            {day.dayCategory !== 'main' && (
              <span className="bp-info-pill bp-info-pill--cat">
                {day.dayCategory?.toUpperCase()}
              </span>
            )}
            {day.locations?.[0] && <span className="bp-info-pill bp-info-pill--loc">📍 {day.locations[0]}</span>}
            {day.unitBase      && <span className="bp-info-pill">🚌 {day.unitBase}</span>}
          </div>
        )}

        {/* Action buttons */}
        <div className="bp-selector-actions">
          {todayDayId && todayDayId !== selectedDayId && (
            <button className="pm-btn pm-btn--ghost pm-btn--sm" onClick={() => setSelectedDayId(todayDayId)}>
              Open Today
            </button>
          )}
          {day && (
            <>
              {(excludedCount > 0 || showExcluded) && (
                <label className="bp-out-toggle" title="Excluded people are left off the back page and its exports. Tick to see them here so you can include them again">
                  <input type="checkbox" checked={showExcluded}
                    onChange={e => { setShowExcluded(e.target.checked); localStorage.setItem('fm_bp_show_excluded', e.target.checked ? '1' : '0') }} />
                  Show excluded ({excludedCount})
                </label>
              )}
              <label className="bp-out-toggle" title="Show OUT (wrap) times on the Excel and PDF exports">
                <input type="checkbox" checked={includeOut}
                  onChange={e => { setIncludeOut(e.target.checked); localStorage.setItem('fm_bp_include_out', e.target.checked ? '1' : '0') }} />
                Include OUT Times
              </label>
              <button
                className="pm-btn pm-btn--primary pm-btn--sm"
                onClick={handleExport}
                disabled={exporting}
              >
                {exporting ? 'Exporting…' : '↓ Export Excel'}
              </button>
              <button
                className="pm-btn pm-btn--ghost pm-btn--sm"
                onClick={handleExportPDF}
                disabled={exportingPDF}
              >
                {exportingPDF ? 'Opening…' : '↓ Export PDF'}
              </button>
            </>
          )}
        </div>
      </div>

      {/* ── Call / Wrap / Day Type strip ──────────────────────────────────── */}
      {day && (
        <div className="bp-time-strip">
          <div className="bp-time-block">
            <div className="bp-time-label">General Call</div>
            <div className="bp-time-value">{fmt24(day.generalCall) || '—'}</div>
          </div>
          <div className="bp-time-divider" />
          <div className="bp-time-block">
            <div className="bp-time-label">Wrap</div>
            <div className="bp-time-value">{wrapTime ? fmt24(wrapTime) : '—'}</div>
          </div>
          <div className="bp-time-divider" />
          <div className="bp-time-block">
            <div className="bp-time-label">Day Type</div>
            <div className="bp-time-value bp-time-value--tag">{effectiveDayType}</div>
          </div>
          <div className="bp-time-block">
            <div className="bp-time-label">Hours</div>
            <div className="bp-time-value">{production.workHours ?? 10}h</div>
          </div>
          <div className="bp-time-divider" />
          <div className="bp-time-block">
            <div className="bp-time-label">Lunch</div>
            <div className="bp-time-value">
              {totalLunch}
              <span className="bp-time-sub">/{totalCrew}</span>
            </div>
          </div>
          <div className="bp-time-block">
            <div className="bp-time-label">Scenechronize</div>
            <div className="bp-time-value">
              {totalScenechronize}
              <span className="bp-time-sub">/{totalCrew}</span>
            </div>
          </div>
          <div className="bp-time-spacer" />
          {!day.generalCall && (
            <div className="bp-time-warn">⚠ No general call set — set it in Schedule</div>
          )}
        </div>
      )}

      {/* ── Single scrollable content area ───────────────────────────────── */}
      {day && (
        <div className="bp-scroll-area">

          <div className="bp-hint">
            Dept Pre-call / Derig adjusts the whole department.
            Click any individual Call or Wrap time to override it for that person.
          </div>

          {/* Fulltime crew */}
          <div className="bp-body">
            {depts.filter(dept => shown(groupMap[dept]).length > 0).map(dept => (
              <DeptSection
                key={`ftc-${dept}`}
                dept={dept}
                members={shown(groupMap[dept])}
                dayId={day.id}
                generalCall={day.generalCall}
                wrapTime={wrapTime}
                dayCategory={day.dayCategory}
                sameDateDays={sameDateDays}
                getDeptSetting={getDeptSetting}
                upsertDeptSetting={upsertDeptSetting}
                allowanceIds={allowanceIds}
                getMemberOverride={getMemberOverride}
                upsertMemberOverride={upsertMemberOverride}
              />
            ))}
          </div>

          {/* Additional crew — each dept gets a "- Additional" suffix so its
              pre-call/derig settings are stored separately from fulltime */}
          {shown(additionalMembers).length > 0 && (
            <>
              <div className="bp-additional-header">
                <span className="bp-additional-title">Additional Crew</span>
                <span className="bp-additional-count">{shown(additionalMembers).length}</span>
                <span className="bp-additional-sub">booked via Crew Gantt</span>
              </div>
              <div className="bp-body">
                {addDepts.filter(dept => shown(addGroupMap[dept]).length > 0).map(dept => (
                  <DeptSection
                    key={`add-${dept}`}
                    dept={`${dept} - Additional`}
                    members={shown(addGroupMap[dept])}
                    dayId={day.id}
                    generalCall={day.generalCall}
                    wrapTime={wrapTime}
                    dayCategory={day.dayCategory}
                    sameDateDays={sameDateDays}
                    getDeptSetting={getDeptSetting}
                    upsertDeptSetting={upsertDeptSetting}
                    allowanceIds={allowanceIds}
                    getMemberOverride={getMemberOverride}
                    upsertMemberOverride={upsertMemberOverride}
                    isAdditional={true}
                  />
                ))}
              </div>
            </>
          )}

        </div>
      )}

      {/* ── Pre-call summary bar ─────────────────────────────────────────── */}
      {day && (
        <div className="bp-summary-bar">
          <div className="bp-summary-label">Pre-call Summary</div>
          {preCallSummary ? (
            <>
              <div className="bp-summary-text">{preCallSummary}</div>
              <button
                className={`bp-summary-copy${summaryCopied ? ' copied' : ''}`}
                onClick={copySummary}
                title="Copy to clipboard"
              >
                {summaryCopied ? '✓ Copied' : '⎘ Copy'}
              </button>
            </>
          ) : (
            <div className="bp-summary-empty">
              No pre-calls set — add a Pre-call offset to any department above, or override individual call times.
            </div>
          )}
        </div>
      )}
    </div>
  )
}
