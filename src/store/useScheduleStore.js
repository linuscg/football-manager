import { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { markIdsNotified } from '../lib/ganttNotified'
import { syncFulltimeBookings } from '../lib/fulltimeBookingSync'
import {
  getCurrentProductionId,
  setCurrentProductionId,
  onProductionChange,
} from '../lib/productionContext'

// ─── Row mappers (snake_case DB → camelCase React) ────────────────────────────

function groupExtrasByCategory(extras) {
  const out = {}
  for (const e of extras ?? []) {
    if (!out[e.category]) out[e.category] = []
    out[e.category].push({
      id: e.id,
      description: e.description,
      sortOrder: e.sort_order,
      scene: e.scene ?? '',
      saName: e.sa_name ?? '',
      totalNumber: e.total_number ?? null,
      linkKey: e.link_key ?? null,
      doodId: e.dood_id ?? null,
      sceneId: e.scene_id ?? null,
      source: e.source ?? null,
    })
  }
  return out
}

function mapDay(row, scenes = [], extras = []) {
  // Support both the legacy single `location` text column and the new `locations`
  // jsonb array. The derived `location` field (first element) keeps all existing
  // code working without changes.
  const rawLocs = Array.isArray(row.locations) ? row.locations : []
  const locArr  = rawLocs.length
    ? rawLocs
    : (row.location ? [row.location] : [])

  return {
    id:            row.id,
    dayNumber:     row.day_number      ?? null,
    date:          row.date            ?? '',
    location:      locArr[0]           ?? '',      // backward-compat
    locations:     locArr.length ? locArr : [''],  // always ≥ 1 slot for the UI
    unitBase:      row.unit_base       ?? '',
    generalCall:   row.general_call    ?? '',
    wrapTime:      row.wrap_time        ?? '',
    dayType:       row.day_type        ?? '',
    isNonShootDay: row.is_non_shoot_day ?? false,
    description:   row.description     ?? '',
    notes:         row.notes           ?? '',
    sortOrder:     row.sort_order      ?? 0,
    dayCategory:   row.day_category    ?? 'main',
    dayLabel:      row.day_label       ?? '',
    castMemberIds: row.cast_member_ids ?? [],
    scenes:        scenes.map(mapScene).sort((a, b) => a.sortOrder - b.sortOrder),
    extras:        groupExtrasByCategory(extras),
  }
}

function mapScene(row) {
  return {
    id:            row.id,
    sceneNumber:   row.scene_number   ?? '',
    intExt:        row.int_ext        ?? 'INT',
    location:      row.location       ?? '',
    dayNight:      row.day_night      ?? 'DAY',
    description:   row.description    ?? '',
    pages:         row.pages          ?? '',
    storyDay:      row.story_day      ?? '',
    sortOrder:     row.sort_order     ?? 0,
    castMemberIds: row.cast_member_ids ?? [],
    episodeNumber: row.episode_number  ?? null,
  }
}

function mapProduction(row) {
  return {
    id:             row.id,
    name:           row.name            ?? 'Untitled Production',
    currency:       row.currency        ?? '£',
    exchangeRates:  row.exchange_rates  ?? {},
    prepStartDate:  row.prep_start_date  ?? '',
    prepEndDate:    row.prep_end_date    ?? '',
    shootStartDate: row.shoot_start_date ?? '',
    shootEndDate:   row.shoot_end_date   ?? '',
    wrapStartDate:  row.wrap_start_date  ?? '',
    wrapEndDate:    row.wrap_end_date    ?? '',
    defaultDayType: row.default_day_type ?? 'SWD',
    workHours:      row.work_hours       ?? 10,
    swdLunch:       row.swd_lunch        ?? 60,
    cwdLunch:       row.cwd_lunch        ?? 0,
    scwdLunch:      row.scwd_lunch       ?? 30,
    format:         row.format           ?? 'film',
    episodeCount:   row.episode_count    ?? null,
    rateCalc:       row.rate_calc        ?? {},
    hiatuses:       row.hiatuses         ?? [],
    omittedScenes:  row.omitted_scenes   ?? [],
    crewSheetUrl:   row.crew_sheet_url   ?? '',
    diarySheetUrl:  row.diary_sheet_url  ?? '',
    travelSheetUrl: row.travel_sheet_url ?? '',
    featureFlags:   row.feature_flags    ?? {},
  }
}

function mapProductionSummary(row) {
  return { id: row.id, name: row.name ?? 'Untitled Production', disabled: row.disabled === true }
}

function mapCastMember(row) {
  return {
    id:          row.id,
    name:        row.name        ?? '',
    role:        row.role        ?? '',
    notes:       row.notes       ?? '',
    sortOrder:   row.sort_order  ?? 0,
    castNumber:  row.cast_number ?? null,
  }
}

// camelCase field → snake_case DB column
const DAY_FIELD_MAP = {
  dayNumber:   'day_number',
  date:        'date',
  location:    'location',
  unitBase:    'unit_base',
  generalCall: 'general_call',
  wrapTime:    'wrap_time',
  dayType:     'day_type',
  description: 'description',
  notes:       'notes',
  dayCategory: 'day_category',
  dayLabel:    'day_label',
  castMemberIds: 'cast_member_ids',
}

const SCENE_FIELD_MAP = {
  sceneNumber:   'scene_number',
  intExt:        'int_ext',
  location:      'location',
  dayNight:      'day_night',
  description:   'description',
  pages:         'pages',
  storyDay:      'story_day',
  castMemberIds: 'cast_member_ids',
  episodeNumber: 'episode_number',
}

const PRODUCTION_FIELD_MAP = {
  name:           'name',
  currency:       'currency',
  exchangeRates:  'exchange_rates',
  prepStartDate:  'prep_start_date',
  prepEndDate:    'prep_end_date',
  shootStartDate: 'shoot_start_date',
  shootEndDate:   'shoot_end_date',
  wrapStartDate:  'wrap_start_date',
  wrapEndDate:    'wrap_end_date',
  defaultDayType: 'default_day_type',
  workHours:      'work_hours',
  swdLunch:       'swd_lunch',
  cwdLunch:       'cwd_lunch',
  scwdLunch:      'scwd_lunch',
  format:         'format',
  episodeCount:   'episode_count',
  rateCalc:       'rate_calc',
  hiatuses:       'hiatuses',
  omittedScenes:  'omitted_scenes',
  crewSheetUrl:   'crew_sheet_url',
  diarySheetUrl:  'diary_sheet_url',
  travelSheetUrl: 'travel_sheet_url',
  featureFlags:   'feature_flags',
}

function dbVal(value) {
  return value === '' ? null : value
}

// ─── Store hook ───────────────────────────────────────────────────────────────

export function useScheduleStore() {
  const [loading,     setLoading]     = useState(true)
  const [error,       setError]       = useState(null)
  const [productions, setProductions] = useState([])   // all productions (id + name)
  const [store,       setStore]       = useState({
    production: {
      id: null, name: '', currency: '£', exchangeRates: {},
      prepStartDate: '', prepEndDate: '',
      shootStartDate: '', shootEndDate: '',
      wrapStartDate:  '', wrapEndDate:  '',
      defaultDayType: 'SWD', workHours: 10,
      swdLunch: 60, cwdLunch: 0, scwdLunch: 30,
    },
    shootDays:   [],
    castMembers: [],
    deletedScenes: [],
  })

  // Guards against the production-switch race: a slow loadAll for the previous
  // production must never land its rows after a newer load began.
  const loadGenRef = useRef(0)

  // ── Load data for the current production ─────────────────────────────────────

  async function loadAll() {
    const prodId = getCurrentProductionId()
    if (!prodId) return
    const gen = ++loadGenRef.current

    try {
      const { data: prod, error: prodErr } = await supabase
        .from('production').select('*').eq('id', prodId).single()
      if (prodErr) throw prodErr

      const { data: days, error: daysErr } = await supabase
        .from('shoot_days').select('*')
        .eq('production_id', prodId)
        .order('sort_order', { ascending: true })
      if (daysErr) throw daysErr

      const dayIds = (days ?? []).map(d => d.id)

      // Scenes grow with the schedule and can exceed Supabase's 1,000-row
      // per-request cap — fetch in pages until exhausted.
      const PAGE = 1000
      const scenes = []
      if (dayIds.length) {
        for (let from = 0; ; from += PAGE) {
          const { data, error: scenesErr } = await supabase.from('scenes').select('*')
            .in('day_id', dayIds)
            .is('deleted_at', null)
            .order('sort_order', { ascending: true })
            .order('id', { ascending: true })
            .range(from, from + PAGE - 1)
          if (scenesErr) throw scenesErr
          scenes.push(...(data ?? []))
          if (!data || data.length < PAGE) break
        }
      }

      // Day extras can also exceed the 1,000-row cap — same paged fetch.
      const extras = []
      if (dayIds.length) {
        for (let from = 0; ; from += PAGE) {
          const { data, error: extrasErr } = await supabase.from('day_extras').select('*')
            .in('day_id', dayIds)
            .is('deleted_at', null)
            .order('sort_order', { ascending: true })
            .order('id', { ascending: true })
            .range(from, from + PAGE - 1)
          if (extrasErr) throw extrasErr
          extras.push(...(data ?? []))
          if (!data || data.length < PAGE) break
        }
      }

      const { data: castRows, error: castErr } = await supabase
        .from('cast_members').select('*')
        .eq('production_id', prodId)
        .order('sort_order', { ascending: true })
      if (castErr) throw castErr

      // Deleted scenes (kept for the Schedule's "Deleted scenes" section)
      let deletedRows = []
      if (dayIds.length) {
        const { data, error: delErr } = await supabase.from('scenes').select('*')
          .in('day_id', dayIds).not('deleted_at', 'is', null)
          .order('deleted_at', { ascending: false }).limit(1000)
        if (delErr) throw delErr
        deletedRows = data ?? []
      }

      const byDay = {}
      for (const sc of scenes ?? []) {
        if (!byDay[sc.day_id]) byDay[sc.day_id] = []
        byDay[sc.day_id].push(sc)
      }

      const extrasByDay = {}
      for (const ex of extras ?? []) {
        if (!extrasByDay[ex.day_id]) extrasByDay[ex.day_id] = []
        extrasByDay[ex.day_id].push(ex)
      }

      // A newer load (production switch) started while we were fetching —
      // discard this result instead of overwriting the newer production.
      if (gen !== loadGenRef.current) return

      setStore({
        production:  mapProduction(prod),
        shootDays:   (days ?? []).map(d => mapDay(d, byDay[d.id] ?? [], extrasByDay[d.id] ?? [])),
        castMembers: (castRows ?? []).map(mapCastMember),
        deletedScenes: deletedRows.map(r => ({
          ...mapScene(r), dayId: r.day_id, deletedAt: r.deleted_at, deletedFrom: r.deleted_from ?? '',
        })),
      })
      setError(null)
    } catch (err) {
      if (gen !== loadGenRef.current) return
      console.error('[store] loadAll:', err)
      setError(err.message)
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
    }
  }

  // ── Load the full productions list ──────────────────────────────────────────

  async function loadProductions() {
    try {
      let { data: prods, error: prodErr } = await supabase
        .from('production')
        .select('id, name, disabled')
        .order('id', { ascending: true })
      if (prodErr) throw prodErr

      if (!prods?.length) {
        const { data: created, error: createErr } = await supabase
          .from('production').insert({ name: 'Untitled Production' }).select().single()
        if (createErr) throw createErr
        prods = [created]
      }

      setProductions(prods.map(mapProductionSummary))

      // Determine which production is current
      const savedId = getCurrentProductionId()
      const valid   = prods.find(p => p.id === savedId)
      const activeId = valid ? savedId : prods[0].id
      setCurrentProductionId(activeId)

      await loadAll()
    } catch (err) {
      console.error('[store] loadProductions:', err)
      setError(err.message)
      setLoading(false)
    }
  }

  // ── Real-time + init ────────────────────────────────────────────────────────

  useEffect(() => {
    loadProductions()
    const unsub = onProductionChange(() => {
      setLoading(true)
      loadAll()
    })
    // Unique topic per hook instance — duplicate joins on a fixed topic
    // conflict in supabase-js when several components mount the same hook.
    const channel = supabase
      .channel(`fm_changes_${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shoot_days' },   loadAll)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'scenes' },        loadAll)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'day_extras' },    loadAll)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cast_members' },  loadAll)
      .subscribe()
    return () => {
      unsub()
      supabase.removeChannel(channel)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Helpers ────────────────────────────────────────────────────────────────

  function optimistic(updater) { setStore(s => updater(s)) }

  async function dbWrite(promise) {
    const { error: err } = await promise
    if (err) { console.error('[store] write error:', err); loadAll() }
  }

  // ── Production management ──────────────────────────────────────────────────

  function updateProduction(field, value) {
    optimistic(s => ({ ...s, production: { ...s.production, [field]: value } }))
    const prodId = getCurrentProductionId()
    const col = PRODUCTION_FIELD_MAP[field] ?? field
    const write = dbWrite(supabase.from('production').update({ [col]: dbVal(value) }).eq('id', prodId))
    // Keep productions list name in sync
    if (field === 'name') {
      setProductions(ps => ps.map(p => p.id === prodId ? { ...p, name: value } : p))
    }
    // The final shoot day doubles as the ESTIMATED end date for fulltime crew
    // with no real end date — moving it re-syncs their weekday auto-bookings.
    // Hiatus changes re-sync every fulltime member (the auto-fill skips, and
    // clears auto-booked days inside, any hiatus).
    // Title edits don't affect bookings — only hiatus DATE changes resync.
    const hiatusDatesChanged = field === 'hiatuses' &&
      JSON.stringify((store.production.hiatuses ?? []).map(h => [h.startDate, h.endDate]).sort()) !==
      JSON.stringify((value ?? []).map(h => [h.startDate, h.endDate]).sort())
    if ((field === 'shootEndDate' && value) || hiatusDatesChanged) {
      const estimateOnly = field === 'shootEndDate'
      Promise.resolve(write).then(async () => {
        let q = supabase
          .from('resources')
          .select('id, hire_start_date, hire_end_date')
          .eq('production_id', prodId)
          .eq('type', 'crew')
          .eq('crew_class', 'fulltime')
          .not('hire_start_date', 'is', null)
        if (estimateOnly) q = q.is('hire_end_date', null)
        const { data, error } = await q
        if (error) { console.error('[store] fulltime resync:', error); return }
        for (const r of data ?? []) {
          await syncFulltimeBookings(supabase, r.id, r.hire_start_date, r.hire_end_date || null)
        }
      })
    }
  }

  async function createProduction() {
    // Generate the ID client-side so we can fetch after the insert.
    // We can't use insert().select() because RETURNING runs before the
    // handle_new_production trigger fires, so RLS blocks the read-back.
    const newId = crypto.randomUUID()
    const { error: insertErr } = await supabase
      .from('production').insert({ id: newId, name: 'New Production' })
    if (insertErr) { console.error('[store] create production:', insertErr); return null }

    // By now the trigger has added us to production_members — safe to SELECT
    const { data, error: fetchErr } = await supabase
      .from('production').select('id, name').eq('id', newId).single()
    if (fetchErr) { console.error('[store] fetch new production:', fetchErr); return null }

    setProductions(ps => [...ps, mapProductionSummary(data)])
    setCurrentProductionId(newId)
    return newId
  }

  async function deleteProduction(id) {
    if (productions.length <= 1) return  // can't delete the last one
    const remaining = productions.filter(p => p.id !== id)
    if (getCurrentProductionId() === id) {
      setCurrentProductionId(remaining[0].id)
      // loadAll fires via listener
    }
    setProductions(remaining)
    await supabase.from('production').delete().eq('id', id)
  }

  function switchProduction(id) {
    if (id === getCurrentProductionId()) return
    setLoading(true)
    setCurrentProductionId(id)
    // loadAll fires via onProductionChange listener
  }

  // ── Shoot days ─────────────────────────────────────────────────────────────

  function addShootDay(category = 'main', initialDate = null) {
    const prodId = getCurrentProductionId()
    const days = store.shootDays
    const shootingDays = days.filter(d => !d.isNonShootDay && d.dayCategory === 'main')
    const lastDayNum   = shootingDays.length
      ? Math.max(...shootingDays.map(d => d.dayNumber ?? 0)) : 0

    function datePlusOne(dateStr) {
      const d = new Date(dateStr + 'T00:00:00')
      d.setDate(d.getDate() + 1)
      return [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-')
    }

    let nextDate = null
    if (initialDate) {
      // Use the provided date as-is (e.g. beside-button → same date)
      nextDate = initialDate
    } else {
      // Header button → auto-pick the day after the last scheduled day
      const sorted = days.filter(d => d.date).sort((a, b) => (a.date < b.date ? -1 : 1))
      if (sorted.length) nextDate = datePlusOne(sorted[sorted.length - 1].date)
    }

    const newId        = crypto.randomUUID()
    const newSortOrder = Date.now()   // timestamp: collision-safe vs concurrent adds
    const newDayNumber = category === 'main' ? lastDayNum + 1 : null

    const newDay = {
      id: newId, dayNumber: newDayNumber, date: nextDate ?? '',
      location: '', locations: [''], unitBase: '', generalCall: '', dayType: '',
      isNonShootDay: false, description: '', notes: '',
      sortOrder: newSortOrder, scenes: [], dayCategory: category, dayLabel: '', extras: {},
    }
    optimistic(s => ({ ...s, shootDays: [...s.shootDays, newDay] }))

    dbWrite(
      supabase.from('shoot_days').insert({
        id: newId, production_id: prodId,
        day_number: newDayNumber, date: nextDate,
        locations: [], location: null,
        is_non_shoot_day: false, sort_order: newSortOrder,
        day_category: category,
      })
    )
    return newId
  }

  function addPrepDay(parentDay) {
    const prodId = getCurrentProductionId()
    const days = store.shootDays
    const newId = crypto.randomUUID()
    const newSortOrder = Date.now()   // timestamp: collision-safe vs concurrent adds

    // Prep days are ALWAYS non-shooting days
    const newDay = {
      id: newId, dayNumber: null, date: parentDay.date,
      location: '', locations: [''], unitBase: '', generalCall: '', dayType: '',
      isNonShootDay: true, description: '', notes: '',
      sortOrder: newSortOrder, scenes: [], dayCategory: 'prep', extras: {},
    }
    optimistic(s => ({ ...s, shootDays: [...s.shootDays, newDay] }))

    dbWrite(
      supabase.from('shoot_days').insert({
        id: newId, production_id: prodId,
        day_number: null, date: parentDay.date,
        locations: [], location: null,
        is_non_shoot_day: true, sort_order: newSortOrder,
        day_category: 'prep',
      })
    )
    return newId
  }

  function addSplinterDay(parentDay) {
    const prodId = getCurrentProductionId()
    const days = store.shootDays
    const newId = crypto.randomUUID()
    const newSortOrder = Date.now()   // timestamp: collision-safe vs concurrent adds

    const newDay = {
      id: newId, dayNumber: parentDay.dayNumber, date: parentDay.date,
      location: '', locations: [''], unitBase: '', generalCall: '', dayType: '',
      isNonShootDay: false, description: '', notes: '',
      sortOrder: newSortOrder, scenes: [], dayCategory: 'splinter', extras: {},
    }
    optimistic(s => ({ ...s, shootDays: [...s.shootDays, newDay] }))

    dbWrite(
      supabase.from('shoot_days').insert({
        id: newId, production_id: prodId,
        day_number: parentDay.dayNumber, date: parentDay.date,
        locations: [], location: null,
        is_non_shoot_day: false, sort_order: newSortOrder,
        day_category: 'splinter',
      })
    )
    return newId
  }

  function deleteShootDay(id) {
    optimistic(s => ({ ...s, shootDays: s.shootDays.filter(d => d.id !== id) }))
    dbWrite(supabase.from('shoot_days').delete().eq('id', id))
  }

  function deleteAllShootDays() {
    const prodId = store.production.id
    if (!prodId) return
    optimistic(s => ({ ...s, shootDays: [] }))
    dbWrite(supabase.from('shoot_days').delete().eq('production_id', prodId))
  }

  function updateShootDay(id, field, value) {
    let newDayNumber = null

    if (field === 'isNonShootDay' && value === false) {
      const maxNum = Math.max(
        0,
        ...store.shootDays
          .filter(x => x.id !== id && !x.isNonShootDay)
          .map(x => x.dayNumber ?? 0)
      )
      newDayNumber = maxNum + 1
    }

    // Changing to Main Unit: re-assign a day number
    if (field === 'dayCategory' && value === 'main') {
      const maxNum = Math.max(
        0,
        ...store.shootDays
          .filter(x => x.id !== id && x.dayCategory === 'main')
          .map(x => x.dayNumber ?? 0)
      )
      newDayNumber = maxNum + 1
    }

    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id !== id) return d
        if (field === 'isNonShootDay') {
          return value === true
            ? { ...d, isNonShootDay: true,  dayNumber: null }
            : { ...d, isNonShootDay: false, dayNumber: newDayNumber }
        }
        if (field === 'dayCategory') {
          const isNonShoot = value === 'prep' || value === 'other' || value === 'rehearsal' || value === 'unscheduled'
          return {
            ...d,
            dayCategory:   value,
            isNonShootDay: isNonShoot,
            dayNumber:     value === 'main' ? newDayNumber : null,
          }
        }
        // Keep derived location in sync when locations array changes
        if (field === 'locations') {
          return { ...d, locations: value, location: value[0] ?? '' }
        }
        return { ...d, [field]: value }
      }),
    }))

    let patch = {}
    if (field === 'isNonShootDay') {
      patch = value === true
        ? { is_non_shoot_day: true,  day_number: null }
        : { is_non_shoot_day: false, day_number: newDayNumber }
    } else if (field === 'dayCategory') {
      const isNonShoot = value === 'prep' || value === 'other' || value === 'rehearsal' || value === 'unscheduled'
      patch = {
        day_category:    value,
        is_non_shoot_day: isNonShoot,
        day_number:      value === 'main' ? newDayNumber : null,
      }
    } else if (field === 'locations') {
      const nonEmpty = value.filter(Boolean)
      patch = { locations: nonEmpty, location: dbVal(nonEmpty[0] ?? '') }
    } else {
      const col = DAY_FIELD_MAP[field] ?? field
      patch = { [col]: dbVal(value) }
    }
    dbWrite(supabase.from('shoot_days').update(patch).eq('id', id))
  }

  async function _reorder(orderedDays) {
    const updated = orderedDays.map((d, i) => ({ ...d, sortOrder: i }))
    optimistic(s => ({ ...s, shootDays: updated }))
    // A partially-failed reorder (flaky network) leaves permanently duplicated
    // / holey sort_order values — reload to resync if any write failed.
    const results = await Promise.all(
      updated.map(d =>
        supabase.from('shoot_days').update({ sort_order: d.sortOrder }).eq('id', d.id)
      )
    )
    if (results.some(r => r.error)) {
      console.error('[schedule store] _reorder: partial failure, reloading')
      loadAll()
    }
  }

  function moveDayUp(id) {
    const days = [...store.shootDays]
    const idx = days.findIndex(d => d.id === id)
    if (idx <= 0) return
    ;[days[idx - 1], days[idx]] = [days[idx], days[idx - 1]]
    _reorder(days)
  }

  function moveDayDown(id) {
    const days = [...store.shootDays]
    const idx = days.findIndex(d => d.id === id)
    if (idx < 0 || idx >= days.length - 1) return
    ;[days[idx], days[idx + 1]] = [days[idx + 1], days[idx]]
    _reorder(days)
  }

  function reorderDays(fromId, toId) {
    const days = [...store.shootDays]
    const fromIdx = days.findIndex(d => d.id === fromId)
    const toIdx   = days.findIndex(d => d.id === toId)
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return
    const [moved] = days.splice(fromIdx, 1)
    days.splice(toIdx, 0, moved)
    _reorder(days)
  }

  // ── Scenes ─────────────────────────────────────────────────────────────────

  function addScene(dayId) {
    const day = store.shootDays.find(d => d.id === dayId)
    const sortOrder = day?.scenes.length ?? 0
    const newId = crypto.randomUUID()
    const newScene = {
      id: newId, sceneNumber: '', intExt: 'INT', location: '',
      dayNight: 'DAY', description: '', pages: '', storyDay: '', sortOrder,
      castMemberIds: [],
    }
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d =>
        d.id === dayId ? { ...d, scenes: [...d.scenes, newScene] } : d
      ),
    }))
    dbWrite(supabase.from('scenes').insert({ id: newId, day_id: dayId, sort_order: sortOrder }))
  }

  // "Day 19 · 2027-01-25" — where a deleted scene sat
  function dayLabelFor(day) {
    if (!day) return ''
    const base = day.dayCategory === 'unscheduled' ? 'Unscheduled'
      : day.dayNumber != null ? `Day ${day.dayNumber}`
      : (day.dayLabel || (day.dayCategory ? day.dayCategory[0].toUpperCase() + day.dayCategory.slice(1) : 'Day'))
    return day.date ? `${base} · ${day.date}` : base
  }

  // Scenes are never destroyed outright: deleting one sets deleted_at on it
  // and on the Additional Info rows tied to it, so it drops out of every view
  // but can be restored from the Schedule's "Deleted scenes" section.
  async function archiveScenesInDb(ids, labelById = {}) {
    const now = new Date().toISOString()
    const byLabel = new Map()
    for (const id of ids) { const l = labelById[id] ?? ''; if (!byLabel.has(l)) byLabel.set(l, []); byLabel.get(l).push(id) }
    for (const [label, group] of byLabel) {
      for (let i = 0; i < group.length; i += 200) {
        const part = group.slice(i, i + 200)
        const r1 = await supabase.from('scenes').update({ deleted_at: now, deleted_from: label }).in('id', part)
        if (r1.error) throw new Error(`delete scenes: ${r1.error.message}`)
        const r2 = await supabase.from('day_extras').update({ deleted_at: now }).in('scene_id', part).is('deleted_at', null)
        if (r2.error) throw new Error(`delete scene items: ${r2.error.message}`)
      }
    }
  }

  function deleteScene(dayId, sceneId) {
    const day = store.shootDays.find(d => d.id === dayId)
    const scene = day?.scenes.find(sc => sc.id === sceneId)
    const label = dayLabelFor(day)
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id !== dayId) return d
        const extras = {}
        for (const [cat, items] of Object.entries(d.extras ?? {})) {
          const keep = items.filter(e => e.sceneId !== sceneId)
          if (keep.length) extras[cat] = keep
        }
        return { ...d, scenes: d.scenes.filter(sc => sc.id !== sceneId), extras }
      }),
      deletedScenes: scene
        ? [{ ...scene, dayId, deletedAt: new Date().toISOString(), deletedFrom: label }, ...(s.deletedScenes ?? [])]
        : (s.deletedScenes ?? []),
    }))
    dbWrite(archiveScenesInDb([sceneId], { [sceneId]: label }).then(() => ({ error: null }), e => ({ error: e })))
  }

  // Put a deleted scene (and its Additional Info) back on the day it was on.
  async function restoreScene(sceneId) {
    const r1 = await supabase.from('scenes').update({ deleted_at: null, deleted_from: null }).eq('id', sceneId)
    if (!r1.error) await supabase.from('day_extras').update({ deleted_at: null }).eq('scene_id', sceneId).not('deleted_at', 'is', null)
    await loadAll()
    return r1.error ? { ok: false, error: r1.error.message } : { ok: true }
  }

  // Remove deleted scenes for good (and the items that were deleted with them).
  async function purgeDeletedScenes(sceneIds) {
    for (let i = 0; i < sceneIds.length; i += 200) {
      const part = sceneIds.slice(i, i + 200)
      await supabase.from('day_extras').delete().in('scene_id', part).not('deleted_at', 'is', null)
      await supabase.from('scenes').delete().in('id', part).not('deleted_at', 'is', null)
    }
    await loadAll()
    return { ok: true }
  }

  function updateScene(dayId, sceneId, field, value) {
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d =>
        d.id === dayId
          ? { ...d, scenes: d.scenes.map(sc => sc.id === sceneId ? { ...sc, [field]: value } : sc) }
          : d
      ),
    }))
    const col = SCENE_FIELD_MAP[field] ?? field
    dbWrite(supabase.from('scenes').update({ [col]: dbVal(value) }).eq('id', sceneId))
  }

  // SA groups are tied to their scene, not the day: when scenes change day,
  // their SA rows (day_extras category 'extras', matched by the row's scene-
  // number text) move with them. sceneNumbers is a Set of number strings, or
  // null to move every SA row on the day (used when all scenes move).
  // Rows of ANY category linked by scene_id (e.g. breakdown props) move too;
  // sceneIds is a Set of scene ids, or null alongside sceneNumbers=null.
  function moveSaRowsForScenes(fromDay, toDayId, sceneNumbers, sceneIds = null) {
    const moves = []  // { id, category, row }
    for (const [cat, rows] of Object.entries(fromDay.extras ?? {})) {
      const isSa = cat.toLowerCase() === 'extras'
      for (const row of rows) {
        const sc = String(row.scene ?? '').trim()
        const bySceneId = row.sceneId && (sceneNumbers === null || sceneIds?.has(row.sceneId))
        const bySaNum = isSa && (sceneNumbers === null || (!row.sceneId && sc && sceneNumbers.has(sc)))
        if (bySceneId || bySaNum) {
          moves.push({ id: row.id, category: cat, row })
        }
      }
    }
    if (!moves.length) return
    const moveIds = new Set(moves.map(m => m.id))
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id === fromDay.id) {
          const next = {}
          for (const [cat, rows] of Object.entries(d.extras ?? {})) {
            const keep = rows.filter(r => !moveIds.has(r.id))
            if (keep.length) next[cat] = keep
          }
          return { ...d, extras: next }
        }
        if (d.id === toDayId) {
          const next = { ...(d.extras ?? {}) }
          for (const m of moves) {
            const key = Object.keys(next).find(k => k.toLowerCase() === m.category.toLowerCase()) ?? m.category
            next[key] = [...(next[key] ?? []), m.row]
          }
          return { ...d, extras: next }
        }
        return d
      }),
    }))
    for (const m of moves) {
      dbWrite(supabase.from('day_extras').update({ day_id: toDayId }).eq('id', m.id))
    }
  }

  // Move one scene onto another day (calendar drag-drop). Appends at the end
  // of the target day's scene list.
  function moveSceneToDay(sceneId, fromDayId, toDayId) {
    if (fromDayId === toDayId) return
    const from  = store.shootDays.find(d => d.id === fromDayId)
    const to    = store.shootDays.find(d => d.id === toDayId)
    const scene = from?.scenes.find(sc => sc.id === sceneId)
    if (!from || !to || !scene) return
    const sortOrder = to.scenes.length
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id === fromDayId) return { ...d, scenes: d.scenes.filter(sc => sc.id !== sceneId) }
        if (d.id === toDayId)   return { ...d, scenes: [...d.scenes, { ...scene, sortOrder }] }
        return d
      }),
    }))
    dbWrite(supabase.from('scenes').update({ day_id: toDayId, sort_order: sortOrder }).eq('id', sceneId))
    const num = String(scene.sceneNumber ?? '').trim()
    moveSaRowsForScenes(from, toDayId, num ? new Set([num]) : new Set(), new Set([sceneId]))
  }

  // Reorder scenes within one day (list-view drag): write 0..n sort orders.
  function reorderScenes(dayId, orderedIds) {
    optimistic(s2 => ({
      ...s2,
      shootDays: s2.shootDays.map(d => {
        if (d.id !== dayId) return d
        const byId = Object.fromEntries(d.scenes.map(sc => [sc.id, sc]))
        return {
          ...d,
          scenes: orderedIds.filter(id => byId[id]).map((id, i) => ({ ...byId[id], sortOrder: i })),
        }
      }),
    }))
    orderedIds.forEach((id, i) => {
      dbWrite(supabase.from('scenes').update({ sort_order: i }).eq('id', id))
    })
  }

  // Move every scene from one day onto another (dragging a day title onto a
  // day). Order is preserved; scenes land after the target's existing scenes.
  function moveAllScenes(fromDayId, toDayId) {
    if (fromDayId === toDayId) return
    const from = store.shootDays.find(d => d.id === fromDayId)
    const to   = store.shootDays.find(d => d.id === toDayId)
    if (!from || !to || from.scenes.length === 0) return
    const base  = to.scenes.length
    const moved = from.scenes.map((sc, i) => ({ ...sc, sortOrder: base + i }))
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id === fromDayId) return { ...d, scenes: [] }
        if (d.id === toDayId)   return { ...d, scenes: [...d.scenes, ...moved] }
        return d
      }),
    }))
    for (const sc of moved) {
      dbWrite(supabase.from('scenes').update({ day_id: toDayId, sort_order: sc.sortOrder }).eq('id', sc.id))
    }
    moveSaRowsForScenes(from, toDayId, null)
  }

  function updateSceneCast(dayId, sceneId, castMemberIds) {
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d =>
        d.id === dayId
          ? { ...d, scenes: d.scenes.map(sc => sc.id === sceneId ? { ...sc, castMemberIds } : sc) }
          : d
      ),
    }))
    dbWrite(supabase.from('scenes').update({ cast_member_ids: castMemberIds }).eq('id', sceneId))
  }

  // ── Day extras ─────────────────────────────────────────────────────────────

  function addDayExtra(dayId, category) {
    const newId = crypto.randomUUID()
    const day = store.shootDays.find(d => d.id === dayId)
    const existing = day?.extras?.[category] ?? []
    const sortOrder = Date.now()   // timestamp: collision-safe vs concurrent adds

    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id !== dayId) return d
        const prev = d.extras?.[category] ?? []
        return {
          ...d,
          extras: {
            ...d.extras,
            [category]: [...prev, { id: newId, description: '', sortOrder, scene: '', saName: '', totalNumber: null }],
          },
        }
      }),
    }))

    dbWrite(supabase.from('day_extras').insert({
      id: newId, day_id: dayId, category, description: '', sort_order: sortOrder,
    }))
  }

  // Insert a pre-filled SA row (category 'extras') — used by the DooD import.
  function addSaRow(dayId, fields = {}) {
    const newId = crypto.randomUUID()
    const sortOrder = Date.now()
    const row = {
      id: newId, description: fields.description ?? '', sortOrder,
      scene: fields.scene ?? '', saName: fields.saName ?? '',
      totalNumber: fields.totalNumber ?? null,
      linkKey: fields.linkKey ?? null, doodId: fields.doodId ?? null,
    }
    optimistic(s2 => ({
      ...s2,
      shootDays: s2.shootDays.map(d => {
        if (d.id !== dayId) return d
        const prev = d.extras?.extras ?? []
        return { ...d, extras: { ...d.extras, extras: [...prev, row] } }
      }),
    }))
    const dayForLink = store.shootDays.find(d => d.id === dayId)
    const linkMatches = (dayForLink?.scenes ?? []).filter(sc => String(sc.sceneNumber ?? '').trim() === String(row.scene ?? '').trim() && String(row.scene ?? '').trim())
    dbWrite(supabase.from('day_extras').insert({
      id: newId, day_id: dayId, category: 'extras', description: row.description,
      sort_order: sortOrder, scene: row.scene, sa_name: row.saName,
      total_number: row.totalNumber, link_key: row.linkKey, dood_id: row.doodId,
      scene_id: fields.sceneId ?? (linkMatches.length === 1 ? linkMatches[0].id : null),
    }))
    return newId
  }

  function deleteDayExtra(dayId, extraId) {
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id !== dayId) return d
        const newExtras = {}
        for (const [cat, items] of Object.entries(d.extras ?? {})) {
          const filtered = items.filter(e => e.id !== extraId)
          if (filtered.length > 0) newExtras[cat] = filtered
        }
        return { ...d, extras: newExtras }
      }),
    }))
    dbWrite(supabase.from('day_extras').delete().eq('id', extraId))
  }

  const EXTRA_FIELD_MAP = {
    description: 'description',
    scene:       'scene',
    saName:      'sa_name',
    totalNumber: 'total_number',
    linkKey:     'link_key',
    doodId:      'dood_id',
    sceneId:     'scene_id',
    source:      'source',
  }

  function updateDayExtra(dayId, extraId, field, value) {
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        if (d.id !== dayId) return d
        const newExtras = {}
        for (const [cat, items] of Object.entries(d.extras ?? {})) {
          newExtras[cat] = items.map(e => e.id === extraId ? { ...e, [field]: value } : e)
        }
        return { ...d, extras: newExtras }
      }),
    }))
    const col = EXTRA_FIELD_MAP[field] ?? field
    const patch = { [col]: value }
    // Editing the scene label re-resolves the real scene link (unique match
    // on this day; ambiguous or unknown numbers unlink).
    if (field === 'scene') {
      const d2 = store.shootDays.find(d => d.id === dayId)
      const matches = (d2?.scenes ?? []).filter(sc => String(sc.sceneNumber ?? '').trim() === String(value ?? '').trim() && String(value ?? '').trim())
      patch.scene_id = matches.length === 1 ? matches[0].id : null
    }
    dbWrite(supabase.from('day_extras').update(patch).eq('id', extraId))
  }

  // ── Cast members ───────────────────────────────────────────────────────────

  async function addCastMember() {
    const prodId = getCurrentProductionId()
    const newId = crypto.randomUUID()
    const sortOrder = Date.now()   // timestamp: collision-safe vs concurrent adds
    // Auto-assign the next available cast number
    const maxNum = store.castMembers.reduce((m, c) => {
      const n = parseInt(String(c.castNumber ?? ''), 10)
      return Number.isFinite(n) ? Math.max(m, n) : m
    }, 0)
    const castNumber = String(maxNum + 1)
    const newMember = { id: newId, name: '', role: '', notes: '', sortOrder, castNumber }
    optimistic(s => ({ ...s, castMembers: [...s.castMembers, newMember] }))
    dbWrite(supabase.from('cast_members').insert({
      id: newId, production_id: prodId, name: '', role: '', sort_order: sortOrder,
      cast_number: castNumber,
    }))
  }

  function deleteCastMember(id) {
    optimistic(s => ({ ...s, castMembers: s.castMembers.filter(c => c.id !== id) }))
    dbWrite(supabase.from('cast_members').delete().eq('id', id))
  }

  function updateCastMember(id, field, value) {
    optimistic(s => ({
      ...s,
      castMembers: s.castMembers.map(c => c.id === id ? { ...c, [field]: value } : c),
    }))
    const col = field === 'sortOrder'   ? 'sort_order'
              : field === 'castNumber'  ? 'cast_number'
              : field
    dbWrite(supabase.from('cast_members').update({ [col]: value }).eq('id', id))
  }

  async function reorderCastMembers(fromIdx, toIdx) {
    const members = [...store.castMembers]
    const [moved] = members.splice(fromIdx, 1)
    members.splice(toIdx, 0, moved)
    const updated = members.map((m, i) => ({ ...m, sortOrder: i }))
    optimistic(s => ({ ...s, castMembers: updated }))
    await Promise.all(
      updated.map(m =>
        supabase.from('cast_members').update({ sort_order: m.sortOrder }).eq('id', m.id)
      )
    )
  }

  async function importCastMembers(members) {
    const prodId = getCurrentProductionId()
    const maxSort = store.castMembers.length
    const rows = members.map((m, i) => ({
      id:            crypto.randomUUID(),
      production_id: prodId,
      name:          m.name,
      role:          m.role,
      notes:         m.notes ?? '',
      cast_number:   m.castNumber ?? null,
      sort_order:    maxSort + i,
    }))
    const mapped = rows.map(r => ({
      id: r.id, name: r.name, role: r.role, notes: r.notes,
      castNumber: r.cast_number, sortOrder: r.sort_order,
    }))
    optimistic(s => ({ ...s, castMembers: [...s.castMembers, ...mapped] }))
    await supabase.from('cast_members').insert(rows)
    return rows.length
  }

  // ── Generate weekday shoot days ────────────────────────────────────────────

  async function generateShootDays(startDate, endDate) {
    if (!startDate || !endDate) return { count: 0 }
    const prodId = getCurrentProductionId()

    // Hiatus days never become shooting days
    const hiatusDates = new Set()
    for (const h of store.production.hiatuses ?? []) {
      if (!h.startDate || !h.endDate || h.endDate < h.startDate) continue
      const he = new Date(h.endDate + 'T00:00:00')
      for (let d = new Date(h.startDate + 'T00:00:00'); d <= he; d.setDate(d.getDate() + 1)) {
        hiatusDates.add([d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-'))
      }
    }

    const weekdays = []
    const cur = new Date(startDate + 'T00:00:00')
    const end = new Date(endDate   + 'T00:00:00')
    while (cur <= end) {
      const dow = cur.getDay()
      const iso = [cur.getFullYear(), String(cur.getMonth()+1).padStart(2,'0'), String(cur.getDate()).padStart(2,'0')].join('-')
      if (dow !== 0 && dow !== 6 && !hiatusDates.has(iso)) {
        weekdays.push(iso)
      }
      cur.setDate(cur.getDate() + 1)
    }

    const existingDates = new Set(
      store.shootDays.filter(d => d.dayCategory === 'main').map(d => d.date)
    )
    const newDates = weekdays.filter(d => !existingDates.has(d))
    if (newDates.length === 0) return { count: 0 }

    const shootingOnly = store.shootDays.filter(d => !d.isNonShootDay && d.dayCategory === 'main')
    const maxDayNum = shootingOnly.length ? Math.max(...shootingOnly.map(d => d.dayNumber ?? 0)) : 0
    const maxSort   = store.shootDays.length ? Math.max(...store.shootDays.map(d => d.sortOrder ?? 0)) : -1

    const newDays = newDates.map((date, i) => ({
      id:            crypto.randomUUID(),
      dayNumber:     maxDayNum + i + 1,
      date,
      location:      '', locations: [''], unitBase: '', generalCall: '',
      isNonShootDay: false, description: '', notes: '',
      sortOrder:     maxSort + i + 1,
      dayCategory:   'main',
      scenes:        [],
      extras:        {},
    }))

    optimistic(s => ({ ...s, shootDays: [...s.shootDays, ...newDays] }))

    const results = await Promise.all(
      newDays.map(day =>
        supabase.from('shoot_days').insert({
          id: day.id, production_id: prodId,
          day_number: day.dayNumber, date: day.date,
          locations: [], location: null,
          is_non_shoot_day: false, sort_order: day.sortOrder,
          day_category: 'main',
        })
      )
    )
    if (results.some(r => r.error)) { loadAll(); return { count: 0 } }

    markIdsNotified(newDays.map(d => d.id))
    return { count: newDays.length }
  }

  // ── Schedule move (cascade) ────────────────────────────────────────────────
  // dayMoves: [{ dayId, oldDate, newDate, isShunt }]
  // logChanges: [{ dayId, dayNumber, dayLabel, dayCategory, oldDate, newDate }]
  // userId: string

  async function executeScheduleMove({ dayMoves, logChanges, userId }) {
    const prodId = getCurrentProductionId()

    // 1. Optimistic update: patch shoot day dates in state
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        const move = dayMoves.find(m => m.dayId === d.id)
        if (!move) return d
        return { ...d, date: move.newDate }
      }),
    }))

    // 2. DB writes for shoot_days
    await Promise.all(
      dayMoves.map(m =>
        supabase.from('shoot_days').update({ date: m.newDate }).eq('id', m.dayId)
      )
    )

    // 3. Write audit log entries
    if (logChanges && logChanges.length > 0) {
      const rows = logChanges.map(lc => ({
        production_id: prodId,
        changed_by:    userId ?? null,
        day_id:        lc.dayId,
        day_number:    lc.dayNumber ?? null,
        day_label:     lc.dayLabel  ?? null,
        day_category:  lc.dayCategory ?? 'main',
        old_date:      lc.oldDate,
        new_date:      lc.newDate,
        change_type:   'date_move',
      }))
      const { error: auditErr } = await supabase.from('schedule_changes').insert(rows)
      if (auditErr) console.warn('[store] audit log write failed (non-fatal):', auditErr)
    }

    return { dayMoves }
  }

  // Resequence main unit day numbers 1, 2, 3… in chronological date order
  async function resequenceDayNumbers() {
    const mainDays = store.shootDays
      .filter(d => d.dayCategory === 'main' && d.date)
      .sort((a, b) => a.date.localeCompare(b.date))

    // Optimistic update
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => {
        const idx = mainDays.findIndex(m => m.id === d.id)
        if (idx === -1) return d
        return { ...d, dayNumber: idx + 1 }
      }),
    }))

    // DB writes
    await Promise.all(
      mainDays.map((d, i) =>
        supabase.from('shoot_days').update({ day_number: i + 1 }).eq('id', d.id)
      )
    )
  }

  // ── AI Schedule import ──────────────────────────────────────────────────────
  // Commits a reconciliation plan (see src/lib/reconcileSchedule.js) to the DB
  // in batched writes, then reloads everything.
  async function applyScheduleImport(plan) {
    const prodId = getCurrentProductionId()
    const chk = (res, what) => { if (res.error) throw new Error(`${what}: ${res.error.message}`) }
    const chunks = (arr, n = 200) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n))
    try {
      // 1. New cast members
      if (plan.castToInsert?.length) {
        chk(await supabase.from('cast_members').insert(plan.castToInsert.map(c => ({
          id: c.id, production_id: prodId, name: c.name, role: c.role ?? '',
          notes: c.notes ?? '', cast_number: c.castNumber, sort_order: c.sortOrder,
        }))), 'cast')
      }
      // 1b. Update changed cast members (name/notes only — never role/sortOrder)
      for (const c of (plan.castToUpdate ?? [])) {
        chk(await supabase.from('cast_members').update({ name: c.name, notes: c.notes ?? '' }).eq('id', c.id), 'cast update')
      }
      // 2. Insert new days (before anything is moved onto them)
      if (plan.daysToInsert?.length) {
        chk(await supabase.from('shoot_days').insert(plan.daysToInsert.map(d => ({
          id: d.id, production_id: prodId, day_number: d.dayNumber, date: d.date || null,
          locations: d.location ? [d.location] : [], location: null,
          unit_base: d.unitBase ?? '', is_non_shoot_day: d.isNonShootDay, notes: d.notes ?? '',
          sort_order: d.sortOrder, day_category: d.dayCategory, day_label: d.dayLabel ?? '',
          general_call: d.generalCall || null, wrap_time: d.wrapTime || null,
        }))), 'new days')
      }
      // 3. Removed scenes → Deleted scenes (recoverable), with their items
      const labelById = {}
      for (const d of store.shootDays) for (const sc of d.scenes ?? []) labelById[sc.id] = dayLabelFor(d)
      if (plan.sceneIdsToDelete?.length) await archiveScenesInDb(plan.sceneIdsToDelete, labelById)

      // 5. Update changed days — only the fields the PDF actually changed
      const DAY_COLS = { dayNumber: 'day_number', date: 'date', locations: 'locations', notes: 'notes', generalCall: 'general_call', wrapTime: 'wrap_time' }
      for (const d of (plan.daysToUpdate ?? [])) {
        const patch = {}
        for (const [k, v] of Object.entries(d.patch ?? {})) if (DAY_COLS[k]) patch[DAY_COLS[k]] = v === '' ? null : v
        if (Object.keys(patch).length) chk(await supabase.from('shoot_days').update(patch).eq('id', d.id), 'day update')
      }
      // 6. Insert new scenes
      for (const part of chunks(plan.scenesToInsert ?? [])) {
        chk(await supabase.from('scenes').insert(part.map(s => ({
          id: s.id, day_id: s.dayId, scene_number: s.sceneNumber, int_ext: s.intExt,
          location: s.location, day_night: s.dayNight, description: s.description,
          pages: s.pages, story_day: s.storyDay ?? '', cast_member_ids: s.castMemberIds, sort_order: s.sortOrder,
        }))), 'new scenes')
      }
      // 7. Unlinked SA rows that name a moved scene travel with it (read
      // before the scenes move; rows linked by scene_id are handled in 9)
      for (const mv of (plan.saMoves ?? [])) {
        const { data: exRows } = await supabase
          .from('day_extras').select('id, scene')
          .eq('day_id', mv.fromDayId).eq('category', 'extras').is('scene_id', null)
        const ids = (exRows ?? []).filter(r => String(r.scene ?? '').trim() === mv.sceneNumber).map(r => r.id)
        if (ids.length) chk(await supabase.from('day_extras').update({ day_id: mv.toDayId }).in('id', ids), 'move SA rows')
      }
      // 8. Update changed / moved scenes
      for (const s of (plan.scenesToUpdate ?? [])) {
        chk(await supabase.from('scenes').update({
          ...(s.dayId ? { day_id: s.dayId } : {}),
          scene_number: s.sceneNumber, int_ext: s.intExt, location: s.location,
          day_night: s.dayNight, description: s.description, pages: s.pages,
          story_day: s.storyDay ?? '', cast_member_ids: s.castMemberIds,
          ...(s.sortOrder != null ? { sort_order: s.sortOrder } : {}),
        }).eq('id', s.id), 'scene update')
      }
      // 9. Insert the unnamed SA-count rows
      if (plan.extrasToInsert?.length) {
        chk(await supabase.from('day_extras').insert(plan.extrasToInsert.map(e => ({
          id: e.id, day_id: e.dayId, category: 'extras', scene_id: e.sceneId ?? null,
          scene: e.scene ?? '', sa_name: e.saName ?? '', total_number: e.totalNumber ?? null,
          description: '', sort_order: e.sortOrder ?? 0,
        }))), 'SA rows')
      }
      // 9a. Everything tied to a scene (breakdown items, SA groups, notes)
      // follows the scene to the day it is on now, and shows its new number.
      for (const s of [...(plan.scenesToUpdate ?? []), ...(plan.scenesToInsert ?? [])]) {
        if (!s.dayId) continue
        chk(await supabase.from('day_extras').update({ day_id: s.dayId }).eq('scene_id', s.id).neq('day_id', s.dayId), 'move scene items')
      }
      for (const s of (plan.scenesToUpdate ?? [])) {
        chk(await supabase.from('day_extras').update({ scene: s.sceneNumber }).eq('scene_id', s.id).eq('category', 'extras').neq('scene', s.sceneNumber), 'relabel SA rows')
      }
      // 9b. Update changed SA-count rows
      for (const e of (plan.extrasToUpdate ?? [])) {
        chk(await supabase.from('day_extras').update({ total_number: e.totalNumber }).eq('id', e.id), 'SA count')
      }
      // 10. Removed days — last, so scenes the PDF moved off them have already
      // left. What's still on them is kept in Deleted scenes; those scenes need
      // a day to hang off, so they're parked on Unscheduled first.
      if (plan.dayIdsToDelete?.length) {
        const { data: orphans, error: oErr } = await supabase.from('scenes').select('id, deleted_at').in('day_id', plan.dayIdsToDelete)
        if (oErr) throw new Error(`removed days: ${oErr.message}`)
        if (orphans?.length) {
          let parkId = store.shootDays.find(d => d.dayCategory === 'unscheduled' && !plan.dayIdsToDelete.includes(d.id))?.id
            ?? plan.daysToInsert?.find(d => d.dayCategory === 'unscheduled')?.id
          if (!parkId) {
            parkId = crypto.randomUUID()
            chk(await supabase.from('shoot_days').insert({
              id: parkId, production_id: prodId, day_number: null, date: null, locations: [], location: null,
              unit_base: '', is_non_shoot_day: true, notes: '', day_category: 'unscheduled', day_label: 'UNSCHEDULED',
              sort_order: Math.max(0, ...store.shootDays.map(d => d.sortOrder ?? 0)) + 1000,
            }), 'unscheduled day')
          }
          const ids = orphans.map(o => o.id)
          await archiveScenesInDb(orphans.filter(o => !o.deleted_at).map(o => o.id), labelById)
          for (const part of chunks(ids)) {
            chk(await supabase.from('day_extras').update({ day_id: parkId }).in('scene_id', part), 'park scene items')
            chk(await supabase.from('scenes').update({ day_id: parkId }).in('id', part), 'park scenes')
          }
        }
        chk(await supabase.from('shoot_days').delete().in('id', plan.dayIdsToDelete), 'remove days')
      }
      await loadAll()
      return { ok: true }
    } catch (err) {
      console.error('[applyScheduleImport]', err)
      await loadAll()
      return { ok: false, error: `${err.message} — the import stopped part-way; check the schedule and run it again.` }
    }
  }

  // ── Breakdown import (Scene Order view) ─────────────────────────────────────
  // Commits a plan from src/lib/breakdownImport.js. Breakdown-sourced Additional
  // Info rows carry source 'breakdown', so a re-import replaces exactly those
  // rows on the matched scenes and never touches hand-entered ones.
  async function applyBreakdownImport(plan) {
    const prodId = getCurrentProductionId()
    const chk = (res, what) => { if (res.error) throw new Error(`${what}: ${res.error.message}`) }
    const chunks = (arr, n = 500) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n))
    const created = { cast: [], day: null, scenes: [], extras: [] }
    try {
      if (plan.castToInsert?.length) {
        chk(await supabase.from('cast_members').insert(plan.castToInsert.map(c => ({
          id: c.id, production_id: prodId, name: c.name ?? '', role: '',
          notes: '', cast_number: c.castNumber, sort_order: c.sortOrder,
        }))), 'cast')
        created.cast = plan.castToInsert.map(c => c.id)
      }
      if (plan.dayToInsert) {
        const d = plan.dayToInsert
        chk(await supabase.from('shoot_days').insert({
          id: d.id, production_id: prodId, day_number: null, date: null,
          locations: [], location: null, unit_base: '', is_non_shoot_day: true, notes: '',
          sort_order: d.sortOrder, day_category: 'unscheduled', day_label: 'UNSCHEDULED',
        }), 'unscheduled day')
        created.day = d.id
      }
      for (const part of chunks(plan.scenesToInsert ?? [])) {
        chk(await supabase.from('scenes').insert(part.map(s => ({
          id: s.id, day_id: s.dayId, scene_number: s.sceneNumber, int_ext: s.intExt,
          location: s.location, day_night: s.dayNight, description: s.description,
          pages: s.pages, story_day: s.storyDay ?? '', cast_member_ids: s.castMemberIds, sort_order: s.sortOrder,
        }))), 'scenes')
        created.scenes.push(...part.map(s => s.id))
      }
      // New rows go in as 'breakdown:new' so the old upload's rows can be
      // cleared without touching them, then they're promoted.
      for (const part of chunks(plan.extrasToInsert ?? [])) {
        chk(await supabase.from('day_extras').insert(part.map(e => ({
          id: e.id, day_id: e.dayId, scene_id: e.sceneId, category: e.category,
          description: e.description ?? '', scene: e.scene ?? '', sa_name: e.saName ?? '',
          total_number: e.totalNumber ?? null, sort_order: e.sortOrder, source: 'breakdown:new',
          dood_id: e.doodId ?? null, link_key: e.linkKey ?? null,
        }))), 'additional info')
        created.extras.push(...part.map(e => e.id))
      }
      for (const part of chunks(plan.replaceSceneIds ?? [], 200)) {
        chk(await supabase.from('day_extras').delete().eq('source', 'breakdown').in('scene_id', part), 'clear previous breakdown')
      }
      for (const part of chunks(created.extras, 300)) {
        chk(await supabase.from('day_extras').update({ source: 'breakdown' }).in('id', part), 'finalise')
      }
      // Unnamed one-liner SA counts on these scenes → replaced by named groups
      for (const part of chunks(plan.saPlaceholdersToDelete ?? [], 300)) {
        chk(await supabase.from('day_extras').delete().in('id', part), 'replace unnamed SA counts')
      }
      for (const u of (plan.sceneUpdates ?? [])) {
        chk(await supabase.from('scenes').update(u.patch).eq('id', u.id), 'scene update')
      }
      // Strips the schedule had on a different day from the (shoot-order)
      // breakdown go to the breakdown's day, with everything tied to them.
      for (const mv of (plan.sceneMoves ?? [])) {
        chk(await supabase.from('scenes').update({ day_id: mv.dayId }).eq('id', mv.id), 'move scene')
        chk(await supabase.from('day_extras').update({ day_id: mv.dayId }).eq('scene_id', mv.id).neq('day_id', mv.dayId), 'move scene items')
      }
      await loadAll()
      return { ok: true }
    } catch (err) {
      console.error('[applyBreakdownImport]', err)
      // Roll back what this run created (fill-blank scene updates run last)
      for (const part of chunks(created.extras, 300)) await supabase.from('day_extras').delete().in('id', part)
      for (const part of chunks(created.scenes, 300)) await supabase.from('scenes').delete().in('id', part)
      if (created.day) await supabase.from('shoot_days').delete().eq('id', created.day)
      if (created.cast.length) await supabase.from('cast_members').delete().in('id', created.cast)
      await loadAll()
      return { ok: false, error: `${err.message} — nothing was changed.` }
    }
  }

  // Add an Additional Info row tied to one scene (Scene Order cell editor).
  function addSceneExtra(dayId, sceneId, category, fields = {}) {
    const newId = crypto.randomUUID()
    const sortOrder = Date.now()
    const scene = store.shootDays.find(d => d.id === dayId)?.scenes.find(sc => sc.id === sceneId)
    const row = {
      id: newId, description: fields.description ?? '', sortOrder,
      scene: category === 'extras' ? String(scene?.sceneNumber ?? '') : '',
      saName: fields.saName ?? '', totalNumber: fields.totalNumber ?? null,
      linkKey: fields.linkKey ?? null, doodId: fields.doodId ?? null, sceneId,
    }
    optimistic(s => ({
      ...s,
      shootDays: s.shootDays.map(d => d.id !== dayId ? d
        : { ...d, extras: { ...d.extras, [category]: [...(d.extras?.[category] ?? []), row] } }),
    }))
    dbWrite(supabase.from('day_extras').insert({
      id: newId, day_id: dayId, scene_id: sceneId, category, description: row.description,
      sort_order: sortOrder, scene: row.scene, sa_name: row.saName, total_number: row.totalNumber,
      dood_id: row.doodId, link_key: row.linkKey,
    }))
    return newId
  }

  // ── AI Cast-list import ──────────────────────────────────────────────────────
  // Commits a cast-list reconciliation plan (see src/lib/reconcileCastList.js)
  // to the DB, then reloads everything. `cast_number` is TEXT ("1", "1st").
  async function applyCastListImport(plan) {
    const prodId = getCurrentProductionId()
    try {
      if (plan.castToInsert?.length) {
        await supabase.from('cast_members').insert(plan.castToInsert.map(c => ({
          id: c.id, production_id: prodId, name: c.name, role: c.role ?? '',
          notes: c.notes ?? '', cast_number: c.castNumber, sort_order: c.sortOrder,
        })))
      }
      for (const c of (plan.castToUpdate ?? [])) {
        await supabase.from('cast_members').update({ name: c.name, role: c.role }).eq('id', c.id)
      }
      await loadAll()
      return { ok: true }
    } catch (err) {
      console.error('[applyCastListImport]', err)
      await loadAll()
      return { ok: false, error: err.message }
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  return {
    loading, error, store,
    productions, currentProductionId: getCurrentProductionId(),
    createProduction, deleteProduction, switchProduction,
    updateProduction,
    generateShootDays,
    addShootDay, deleteShootDay, deleteAllShootDays, updateShootDay,
    addPrepDay, addSplinterDay,
    moveDayUp, moveDayDown, reorderDays,
    executeScheduleMove, resequenceDayNumbers,
    addScene, deleteScene, restoreScene, purgeDeletedScenes, updateScene,
    moveSceneToDay, moveAllScenes, reorderScenes,
    updateSceneCast,
    addDayExtra, deleteDayExtra, updateDayExtra, addSaRow, addSceneExtra, applyBreakdownImport,
    addCastMember, deleteCastMember, updateCastMember, reorderCastMembers, importCastMembers,
    applyScheduleImport, applyCastListImport,
  }
}
