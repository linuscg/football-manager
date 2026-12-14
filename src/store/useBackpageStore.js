import { useState, useEffect, useRef, useMemo } from 'react'
import { supabase } from '../lib/supabase'
import { getCurrentProductionId, onProductionChange } from '../lib/productionContext'

// ─── Row mappers ──────────────────────────────────────────────────────────────

function mapSetting(row) {
  return {
    id:           row.id,
    dayId:        row.day_id,
    department:   row.department    ?? '',
    preCallMins:  row.pre_call_mins ?? 0,
    derigMins:    row.derig_mins    ?? 0,
  }
}

function mapOverride(row) {
  return {
    id:            row.id,
    dayId:         row.day_id,
    memberId:      row.member_id,
    callTime:      row.call_time      ?? null,
    wrapTime:      row.wrap_time      ?? null,
    lunch:         row.lunch          ?? true,
    scenechronize: row.scenechronize  ?? false,
    // null = not set on this day → carried over from the previous day
    exclude:       row.exclude        ?? null,
    status:        row.status         ?? null,
  }
}

function mapDaySetting(row) {
  return {
    id:            row.id,
    dayId:         row.day_id,
    lunchIncluded: row.lunch_included ?? true,
    scenechronize: row.scenechronize  ?? false,
  }
}

// ─── Store hook ───────────────────────────────────────────────────────────────

export function useBackpageStore() {
  const [deptSettings,    setDeptSettings]    = useState([])
  const [memberOverrides, setMemberOverrides] = useState([])
  const [daySettings,     setDaySettings]     = useState([])
  const [dayOrder,        setDayOrder]        = useState([])   // shoot days, for carry-over
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState(null)

  // Guards against the production-switch race: a slow loadAll for the previous
  // production must never land its rows after a newer load began.
  const loadGenRef = useRef(0)

  async function loadAll() {
    const prodId = getCurrentProductionId()
    if (!prodId) return
    const gen = ++loadGenRef.current
    try {
      // Overrides can pass Supabase's 1,000-row read cap on a long shoot → paged
      async function allOverrides() {
        const rows = []
        for (let from = 0; ; from += 1000) {
          const { data, error: err } = await supabase.from('backpage_member_overrides')
            .select('*').eq('production_id', prodId).order('id').range(from, from + 999)
          if (err) return { error: err }
          rows.push(...data)
          if (data.length < 1000) return { data: rows }
        }
      }
      const [settingsRes, overridesRes, daySettingsRes, daysRes] = await Promise.all([
        supabase.from('backpage_dept_settings')    .select('*').eq('production_id', prodId),
        allOverrides(),
        supabase.from('backpage_day_settings')     .select('*').eq('production_id', prodId),
        supabase.from('shoot_days').select('id, date, day_category, sort_order').eq('production_id', prodId),
      ])
      if (daysRes.error)        throw daysRes.error
      if (settingsRes.error)    throw settingsRes.error
      if (overridesRes.error)   throw overridesRes.error
      if (daySettingsRes.error) throw daySettingsRes.error
      // A newer load (production switch) started while we were fetching —
      // discard this result instead of overwriting the newer production.
      if (gen !== loadGenRef.current) return
      setDeptSettings((settingsRes.data    ?? []).map(mapSetting))
      setMemberOverrides((overridesRes.data ?? []).map(mapOverride))
      setDaySettings((daySettingsRes.data   ?? []).map(mapDaySetting))
      setDayOrder(daysRes.data ?? [])
      setError(null)
    } catch (err) {
      if (gen !== loadGenRef.current) return
      console.error('[backpage store] loadAll:', err)
      setError(err.message)
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    loadAll()
    const unsub = onProductionChange(() => {
      setLoading(true)
      setDeptSettings([])
      setMemberOverrides([])
      setDaySettings([])
      setDayOrder([])
      loadAll()
    })
    // Unique topics per hook instance — duplicate joins on a fixed topic
    // conflict in supabase-js when several components mount the same hook.
    const ch1 = supabase
      .channel(`backpage_dept_changes_${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'backpage_dept_settings' }, loadAll)
      .subscribe()
    const ch2 = supabase
      .channel(`backpage_override_changes_${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'backpage_member_overrides' }, loadAll)
      .subscribe()
    const ch3 = supabase
      .channel(`backpage_day_changes_${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'backpage_day_settings' }, loadAll)
      .subscribe()
    const ch4 = supabase
      .channel(`backpage_days_${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shoot_days' }, loadAll)
      .subscribe()
    return () => { unsub(); supabase.removeChannel(ch1); supabase.removeChannel(ch2); supabase.removeChannel(ch3); supabase.removeChannel(ch4) }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Dept settings ─────────────────────────────────────────────────────────

  function getDeptSetting(dayId, department) {
    return deptSettings.find(s => s.dayId === dayId && s.department === department)
      ?? { preCallMins: 0, derigMins: 0 }
  }

  async function upsertDeptSetting(dayId, department, field, value) {
    const prodId   = getCurrentProductionId()
    const existing = deptSettings.find(s => s.dayId === dayId && s.department === department)

    if (existing) {
      setDeptSettings(ss => ss.map(s => s.id === existing.id ? { ...s, [field]: value } : s))
      const col = field === 'preCallMins' ? 'pre_call_mins' : 'derig_mins'
      const { error: err } = await supabase
        .from('backpage_dept_settings').update({ [col]: value }).eq('id', existing.id)
      if (err) { console.error('[backpage store] update dept:', err); loadAll() }
    } else {
      const newId       = crypto.randomUUID()
      const preCallMins = field === 'preCallMins' ? value : 0
      const derigMins   = field === 'derigMins'   ? value : 0
      const newSetting  = { id: newId, dayId, department, preCallMins, derigMins }
      setDeptSettings(ss => [...ss, newSetting])
      const { error: err } = await supabase
        .from('backpage_dept_settings')
        .insert({ id: newId, production_id: prodId, day_id: dayId, department, pre_call_mins: preCallMins, derig_mins: derigMins })
      if (err) { console.error('[backpage store] insert dept:', err); loadAll() }
    }
  }

  // ── Day settings (lunch toggle, scenechronize) ────────────────────────────

  function getDaySetting(dayId) {
    return daySettings.find(s => s.dayId === dayId)
      ?? { lunchIncluded: true, scenechronize: false }
  }

  async function upsertDaySetting(dayId, field, value) {
    const prodId   = getCurrentProductionId()
    const existing = daySettings.find(s => s.dayId === dayId)

    if (existing) {
      setDaySettings(ss => ss.map(s => s.id === existing.id ? { ...s, [field]: value } : s))
      const col = field === 'lunchIncluded' ? 'lunch_included' : 'scenechronize'
      const { error: err } = await supabase
        .from('backpage_day_settings').update({ [col]: value }).eq('id', existing.id)
      if (err) { console.error('[backpage store] update day setting:', err); loadAll() }
    } else {
      const newId        = crypto.randomUUID()
      const lunchIncluded = field === 'lunchIncluded' ? value : true
      const scenechronize = field === 'scenechronize'  ? value : false
      setDaySettings(ss => [...ss, { id: newId, dayId, lunchIncluded, scenechronize }])
      const { error: err } = await supabase
        .from('backpage_day_settings')
        .insert({ id: newId, production_id: prodId, day_id: dayId, lunch_included: lunchIncluded, scenechronize })
      if (err) { console.error('[backpage store] insert day setting:', err); loadAll() }
    }
  }

  // ── Member overrides ──────────────────────────────────────────────────────

  // Status and Exclude carry forward: a day with nothing set for a person
  // takes the value from the previous day of the same unit (main → previous
  // main day, splinter → previous splinter day…), and so on back, until a day
  // where it was set. Only Work / O/C / N/A carry; a unit move (SPL, PREP…)
  // belongs to its own date, so the day after reads as Work.
  const prevDayOf = useMemo(() => {
    const byCat = new Map()
    for (const d of dayOrder) {
      if (!d.date) continue
      const cat = d.day_category ?? 'main'
      if (!byCat.has(cat)) byCat.set(cat, [])
      byCat.get(cat).push(d)
    }
    const prev = new Map()
    for (const list of byCat.values()) {
      list.sort((a, b) => a.date.localeCompare(b.date) || (a.sort_order ?? 0) - (b.sort_order ?? 0))
      list.forEach((d, i) => { if (i > 0) prev.set(d.id, list[i - 1].id) })
    }
    return prev
  }, [dayOrder])

  const overrideIndex = useMemo(
    () => new Map(memberOverrides.map(o => [`${o.dayId}|${o.memberId}`, o])),
    [memberOverrides]
  )

  const CARRIED_STATUS = new Set(['work', 'O/C', 'N/A'])
  function inheritedValue(dayId, memberId, field) {
    let d = prevDayOf.get(dayId)
    for (let guard = 0; d && guard < 1000; guard++) {
      const v = overrideIndex.get(`${d}|${memberId}`)?.[field]
      if (v != null) return field === 'status' ? (CARRIED_STATUS.has(v) ? v : 'work') : v
      d = prevDayOf.get(d)
    }
    return null
  }

  // The override as it applies on this day: what was set on the day itself,
  // with Status / Exclude filled in from earlier days when not set here.
  function getMemberOverride(dayId, memberId) {
    const raw     = overrideIndex.get(`${dayId}|${memberId}`) ?? null
    const status  = raw?.status  ?? inheritedValue(dayId, memberId, 'status')  ?? 'work'
    const exclude = raw?.exclude ?? inheritedValue(dayId, memberId, 'exclude') ?? false
    if (!raw && status === 'work' && !exclude) return null
    return {
      ...(raw ?? { id: null, dayId, memberId, callTime: null, wrapTime: null, lunch: true, scenechronize: false }),
      status, exclude,
      statusInherited:  raw?.status  == null && status !== 'work',
      excludeInherited: raw?.exclude == null && exclude,
    }
  }

  // Column name map for all override fields
  const OVERRIDE_COL = {
    callTime:      'call_time',
    wrapTime:      'wrap_time',
    lunch:         'lunch',
    scenechronize: 'scenechronize',
    exclude:       'exclude',
    status:        'status',
  }

  // A row is "all defaults" if it carries no meaningful data worth storing
  function isDefaultOverride(o) {
    return o.callTime === null && o.wrapTime === null &&
           (o.lunch === true || o.lunch == null) &&
           !o.scenechronize &&
           o.exclude == null &&
           o.status == null
  }

  async function upsertMemberOverride(dayId, memberId, field, value) {
    const prodId   = getCurrentProductionId()
    const existing = memberOverrides.find(o => o.dayId === dayId && o.memberId === memberId)

    // Normalise: empty strings on text fields become null
    // Status / Exclude: choosing what the day would show anyway (carried over,
    // or Work / not excluded) stores nothing, so the day keeps following the
    // one before; anything else is pinned on this day.
    let norm = (field === 'callTime' || field === 'wrapTime')
      ? (value?.trim() || null)
      : value
    if (field === 'status' && value === (inheritedValue(dayId, memberId, 'status') ?? 'work')) norm = null
    if (field === 'exclude' && Boolean(value) === Boolean(inheritedValue(dayId, memberId, 'exclude'))) norm = null

    if (existing) {
      const updated = { ...existing, [field]: norm }
      if (isDefaultOverride(updated)) {
        // Row back to all-defaults — clean it up
        setMemberOverrides(oo => oo.filter(o => o.id !== existing.id))
        const { error: err } = await supabase
          .from('backpage_member_overrides').delete().eq('id', existing.id)
        if (err) { console.error('[backpage store] delete override:', err); loadAll() }
      } else {
        setMemberOverrides(oo => oo.map(o => o.id === existing.id ? updated : o))
        const { error: err } = await supabase
          .from('backpage_member_overrides')
          .update({ [OVERRIDE_COL[field]]: norm })
          .eq('id', existing.id)
        if (err) { console.error('[backpage store] update override:', err); loadAll() }
      }
    } else {
      // Don't create a row for a no-op (e.g. clearing an already-default value)
      const candidate = {
        callTime: null, wrapTime: null, lunch: true, scenechronize: false, exclude: null, status: null,
        [field]: norm,
      }
      if (isDefaultOverride(candidate)) return

      const newId = crypto.randomUUID()
      const row   = { id: newId, dayId, memberId, ...candidate }
      setMemberOverrides(oo => [...oo, row])
      const { error: err } = await supabase
        .from('backpage_member_overrides')
        .insert({
          id: newId, production_id: prodId, day_id: dayId, member_id: memberId,
          call_time:     candidate.callTime,
          wrap_time:     candidate.wrapTime,
          lunch:         candidate.lunch,
          scenechronize: candidate.scenechronize,
          exclude:       candidate.exclude,
          status:        candidate.status,
        })
      if (err) { console.error('[backpage store] insert override:', err); loadAll() }
    }
  }

  return {
    deptSettings, memberOverrides, daySettings, loading, error,
    getDeptSetting,    upsertDeptSetting,
    getDaySetting,     upsertDaySetting,
    getMemberOverride, upsertMemberOverride,
  }
}
