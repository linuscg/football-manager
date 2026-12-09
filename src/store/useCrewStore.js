import { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { getCurrentProductionId, onProductionChange } from '../lib/productionContext'
import { syncFulltimeBookings } from '../lib/fulltimeBookingSync'

// ─── Row mappers ──────────────────────────────────────────────────────────────

function mapResource(row) {
  // Money fields live in the RLS-guarded resource_rates table (embedded as a
  // one-to-one object by the loadAll select). For a member flagged
  // denyCrewRates the embed comes back null — rates render blank and the
  // database refuses rate reads/writes outright.
  const rates = row.resource_rates ?? {}
  return {
    id:            row.id,
    type:          row.type            ?? 'crew',
    name:          row.name            ?? '',
    department:    row.department      ?? '',
    role:          row.role            ?? '',
    category:      row.category        ?? '',
    notes:         row.notes           ?? '',
    sortOrder:     row.sort_order      ?? 0,
    costAmount:    rates.cost_amount   ?? '',
    costType:      rates.cost_type     ?? 'daily',
    weekType:      rates.week_type     ?? '5day',
    contactEmail:  row.contact_email   ?? '',
    contactPhone:  row.contact_phone   ?? '',
    isVendorCrew:  row.is_vendor_crew  ?? false,
    setStatus:     row.set_status      ?? 'on',
    vendor:        row.vendor          ?? '',
    poNumber:      row.po_number       ?? '',
    hireStartDate: row.hire_start_date ?? '',
    hireEndDate:   row.hire_end_date   ?? '',
    offhireReminderEmail: row.offhire_reminder_email ?? null,
    personId:      row.person_id       ?? null,
    costCode:      row.cost_code        ?? '',
    crewClass:     row.crew_class      ?? 'additional',
    equipClass:    row.equip_class     ?? 'ros',
    level:         row.level           ?? 5,
    isHod:         row.is_hod          ?? false,
    agent:          row.agent             ?? '',
    taxStatus:      row.tax_status        ?? '',
    boxPw:          rates.box_pw          ?? '',
    carAllowance:   rates.car_allowance   ?? '',
    otRate:         rates.ot_rate         ?? null,
    sixthDayRate:   rates.sixth_day_rate  ?? null,
    seventhDayRate: rates.seventh_day_rate ?? null,
    dealMemoEmailed: row.deal_memo_emailed ?? '',
    dealMemoDrafted: row.deal_memo_drafted ?? '',
    dealMemoSent:    row.deal_memo_sent    ?? '',
    payrollForwarded: row.payroll_forwarded ?? '',
    dealMemoExecuted: row.deal_memo_executed ?? '',
    teamEngine:      row.team_engine       ?? '',
    shootCrew:       row.shoot_crew        ?? '',
    rtwCheck:        row.rtw_check         ?? '',
    sheetSynced:     row.sheet_synced      ?? false,
    sheetCatering:   row.sheet_catering    ?? null,   // X days from the crew sheet (read-only)
    sheetPending:    row.sheet_pending     ?? false,
  }
}

// Fields stored in resource_rates rather than on resources
const RATE_FIELDS = new Set([
  'costAmount', 'costType', 'weekType',
  'otRate', 'sixthDayRate', 'seventhDayRate', 'boxPw', 'carAllowance',
])
const RATE_COLS = {
  costAmount:     'cost_amount',
  costType:       'cost_type',
  weekType:       'week_type',
  otRate:         'ot_rate',
  sixthDayRate:   'sixth_day_rate',
  seventhDayRate: 'seventh_day_rate',
  boxPw:          'box_pw',
  carAllowance:   'car_allowance',
}

function mapBooking(row) {
  return {
    id:         row.id,
    resourceId: row.resource_id,
    date:       row.booking_date,
    dayId:      row.day_id ?? null,
    status:     row.status ?? 'booked',
    // false = working but no catering ("O" in the crew sheet); null/true = catered
    catering:   row.catering !== false,
    source:     row.source ?? null,
  }
}

// ─── Store hook ───────────────────────────────────────────────────────────────

export function useCrewStore() {
  const [loading,   setLoading]   = useState(true)
  const [error,     setError]     = useState(null)
  const [resources, setResources] = useState([])
  const [bookings,  setBookings]  = useState([])

  // Guards against the production-switch race: a slow multi-page loadAll for
  // the previous production must never land its rows after a newer load began.
  const loadGenRef = useRef(0)
  // Resource ids of the loaded production — realtime booking events for other
  // productions (unfiltered channel) are dropped against this set.
  const resourceIdsRef = useRef(new Set())

  async function loadAll() {
    const prodId = getCurrentProductionId()
    if (!prodId) return   // wait for production context to be set
    const gen = ++loadGenRef.current

    try {
      const { data: recs, error: recErr } = await supabase
        .from('resources').select('*, resource_rates(*)')
        .eq('production_id', prodId)
        .order('sort_order', { ascending: true })
      if (recErr) throw recErr

      const ids = (recs ?? []).map(r => r.id)

      // Bookings can easily exceed Supabase's 1,000-row per-request cap
      // (fulltime crew × ~170 weekdays), so fetch in pages until exhausted.
      const bks = []
      if (ids.length) {
        const PAGE = 1000
        for (let from = 0; ; from += PAGE) {
          const { data, error: bkErr } = await supabase
            .from('resource_bookings')
            .select('*')
            .in('resource_id', ids)
            .order('id', { ascending: true })
            .range(from, from + PAGE - 1)
          if (bkErr) throw bkErr
          bks.push(...(data ?? []))
          if (!data || data.length < PAGE) break
        }
      }

      // A newer load (production switch) started while we were fetching —
      // discard this result instead of overwriting the newer production.
      if (gen !== loadGenRef.current) return

      resourceIdsRef.current = new Set(ids)
      setResources((recs ?? []).map(mapResource))
      setBookings((bks ?? []).map(mapBooking))
      setError(null)
    } catch (err) {
      if (gen !== loadGenRef.current) return
      console.error('[crew store] loadAll:', err)
      setError(err.message)
    } finally {
      if (gen === loadGenRef.current) setLoading(false)
    }
  }

  // ── Realtime handlers ────────────────────────────────────────────────────────

  // Debounce full reloads (resources change rarely; bursts collapse to one).
  const debounceRef = { current: null }
  function debouncedLoadAll() {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => { debounceRef.current = null; loadAll() }, 400)
  }

  // Apply a single resource_bookings change to state. Optimistic writes use
  // client-generated ids, so our own events reconcile by id with no visual
  // change; other users' edits stream in row by row.
  function applyBookingEvent(payload) {
    const { eventType } = payload
    if (eventType === 'DELETE') {
      const oldId = payload.old?.id
      if (oldId) setBookings(bs => bs.filter(b => b.id !== oldId))
      return
    }
    const row = payload.new
    if (!row?.id) return
    // Unfiltered channel: drop events for resources outside the loaded
    // production (e.g. a colleague painting in another production).
    if (row.resource_id && !resourceIdsRef.current.has(row.resource_id)) return
    const mapped = mapBooking(row)
    setBookings(bs => {
      const idx = bs.findIndex(b => b.id === mapped.id)
      if (idx === -1) return [...bs, mapped]
      const next = [...bs]
      next[idx] = mapped
      return next
    })
  }

  useEffect(() => {
    loadAll()
    const unsub = onProductionChange(() => {
      setLoading(true)
      setResources([])
      setBookings([])
      loadAll()
    })
    // Unique topic per hook instance — multiple components each mount this
    // hook, and two joins on the same fixed topic conflict in supabase-js
    // (one instance silently stops receiving events).
    const channel = supabase
      .channel(`crew_changes_${crypto.randomUUID()}`)
      // Resources change rarely — a debounced full reload is fine.
      .on('postgres_changes', { event: '*', schema: 'public', table: 'resources' }, debouncedLoadAll)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'resource_rates' }, debouncedLoadAll)
      // Bookings change in bursts while painting — apply each event
      // incrementally instead of re-fetching thousands of rows (which also
      // stomped optimistic paints and made cells flash).
      .on('postgres_changes', { event: '*', schema: 'public', table: 'resource_bookings' }, applyBookingEvent)
      .subscribe()
    return () => {
      unsub()
      supabase.removeChannel(channel)
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  function optR(fn) { setResources(rs => fn(rs)) }
  function optB(fn) { setBookings(bs => fn(bs)) }

  // ── Paint ops (gantt drag commit) ──────────────────────────────────────────
  // A whole drag commits here at once: the gantt paints cells via direct DOM
  // feedback (no React state per cell) and hands the accumulated ops over on
  // mouse-up. One optimistic state pass, then at most three bulk DB requests.
  // ops: [{ resourceId, date, dayId, status }] in paint order; status null = clear.
  async function applyPaintOps(ops) {
    if (!ops.length) return

    // Index current bookings once — O(ops) processing instead of O(ops × bookings)
    const byKey = new Map()     // `${resourceId}|${dayId ?? date}` → booking
    const byResDate = new Map() // `${resourceId}|${date}` → bookings on that date
    for (const b of bookings) {
      byKey.set(`${b.resourceId}|${b.dayId ?? b.date}`, b)
      const dk = `${b.resourceId}|${b.date}`
      if (!byResDate.has(dk)) byResDate.set(dk, [])
      byResDate.get(dk).push(b)
    }

    const inserts    = []        // DB rows to insert
    const newRows    = []        // mapped optimistic rows
    const deletes    = new Set() // booking ids to delete
    const statusById = new Map() // booking id → new status

    for (const { resourceId, date, dayId = null, status } of ops) {
      const key = `${resourceId}|${dayId ?? date}`
      const existing = byKey.get(key)

      // One person can only be in one place at a time — clear conflicting
      // bookings on the same date for a different unit (mirrors setBooking).
      if (status !== null) {
        for (const c of byResDate.get(`${resourceId}|${date}`) ?? []) {
          if (c.id !== existing?.id &&
              (dayId === null ? c.dayId !== null : c.dayId !== dayId)) {
            deletes.add(c.id)
            byKey.delete(`${c.resourceId}|${c.dayId ?? c.date}`)
          }
        }
      }

      if (status === null) {
        if (existing) { deletes.add(existing.id); byKey.delete(key) }
      } else if (existing) {
        if (existing.status !== status) statusById.set(existing.id, status)
      } else {
        const id = crypto.randomUUID()
        const row = { id, resourceId, date, dayId, status }
        newRows.push(row)
        byKey.set(key, row)
        inserts.push({ id, resource_id: resourceId, booking_date: date, day_id: dayId ?? null, status })
      }
    }

    // Single optimistic state pass (new rows share ids with the DB inserts, so
    // our own realtime echoes reconcile silently)
    optB(bs => [
      ...bs
        .filter(b => !deletes.has(b.id))
        .map(b => statusById.has(b.id) ? { ...b, status: statusById.get(b.id) } : b),
      ...newRows,
    ])

    try {
      if (inserts.length) {
        const { error } = await supabase.from('resource_bookings').insert(inserts)
        if (error) throw error
      }
      const byStatus = {}
      for (const [id, status] of statusById) (byStatus[status] ??= []).push(id)
      for (const [status, ids] of Object.entries(byStatus)) {
        const { error } = await supabase.from('resource_bookings').update({ status }).in('id', ids)
        if (error) throw error
      }
      if (deletes.size) {
        const { error } = await supabase.from('resource_bookings').delete().in('id', [...deletes])
        if (error) throw error
      }
    } catch (err) {
      console.error('[crew store] applyPaintOps:', err)
      loadAll()
    }
  }
  async function dbWrite(promise) {
    const { error: err } = await promise
    if (err) { console.error('[crew store] write:', err); loadAll() }
  }

  // ── Resources ──────────────────────────────────────────────────────────────

  function addResource(type = 'crew', options = {}) {
    const prodId    = getCurrentProductionId()
    const newId     = crypto.randomUUID()
    // Timestamp, not list length: two users adding at the same moment would
    // both compute the same positional index and collide. A millisecond value
    // still sorts after every existing row; drag-reorders rewrite 0..n anyway.
    const sortOrder = Date.now()
    const crewClass  = options.crewClass ?? 'additional'
    const equipClass = options.equipClass ?? 'ros'
    const newRes = {
      id: newId, type, equipClass,
      name: type === 'crew' ? 'New Person' : 'New Item',
      department: '', role: '', category: '', notes: '', sortOrder,
      costAmount: '', costType: 'daily', weekType: '5day',
      contactEmail: '', contactPhone: '', isVendorCrew: Boolean(options.isVendorCrew),
      vendor: '', poNumber: '', hireStartDate: '', hireEndDate: '',
      crewClass, level: 5, isHod: false,
      agent: '', taxStatus: '', boxPw: '', carAllowance: '',
      otRate: null, sixthDayRate: null, seventhDayRate: null,
      dealMemoEmailed: '', dealMemoDrafted: '', dealMemoSent: '',
    }
    optR(rs => [...rs, newRes])
    dbWrite(
      supabase.from('resources').insert({
        id: newId, production_id: prodId,
        type, name: newRes.name, sort_order: sortOrder,
        crew_class: crewClass, equip_class: equipClass,
        is_vendor_crew: Boolean(options.isVendorCrew),
      })
    )
    return newId
  }

  function deleteResource(id) {
    optR(rs => rs.filter(r => r.id !== id))
    optB(bs => bs.filter(b => b.resourceId !== id))
    dbWrite(supabase.from('resources').delete().eq('id', id))
  }

  const FIELD_MAP = {
    name:          'name',
    department:    'department',
    role:          'role',
    category:      'category',
    notes:         'notes',
    costAmount:    'cost_amount',
    costType:      'cost_type',
    weekType:      'week_type',
    contactEmail:  'contact_email',
    contactPhone:  'contact_phone',
    isVendorCrew:  'is_vendor_crew',
    setStatus:     'set_status',
    vendor:        'vendor',
    poNumber:      'po_number',
    hireStartDate: 'hire_start_date',
    hireEndDate:   'hire_end_date',
    personId:      'person_id',
    costCode:      'cost_code',
    crewClass:     'crew_class',
    equipClass:    'equip_class',
    level:         'level',
    isHod:         'is_hod',
    agent:           'agent',
    taxStatus:       'tax_status',
    boxPw:           'box_pw',
    carAllowance:    'car_allowance',
    otRate:          'ot_rate',
    sixthDayRate:    'sixth_day_rate',
    seventhDayRate:  'seventh_day_rate',
    dealMemoEmailed: 'deal_memo_emailed',
    dealMemoDrafted: 'deal_memo_drafted',
    dealMemoSent:    'deal_memo_sent',
    payrollForwarded: 'payroll_forwarded',
    dealMemoExecuted: 'deal_memo_executed',
    teamEngine:      'team_engine',
    shootCrew:       'shoot_crew',
    rtwCheck:        'rtw_check',
    sheetSynced:     'sheet_synced',
    sheetPending:    'sheet_pending',
  }

  // Numeric columns where an empty input must be written as NULL
  const NUMERIC_NULL_FIELDS = new Set([
    'boxPw', 'carAllowance', 'otRate', 'sixthDayRate', 'seventhDayRate',
  ])

  function updateResource(id, field, value) {
    const prev = resources.find(r => r.id === id)
    optR(rs => rs.map(r => r.id === id ? { ...r, [field]: value } : r))
    const dbValue = (field === 'hireStartDate' || field === 'hireEndDate' || field === 'personId')
      ? (value || null)
      : NUMERIC_NULL_FIELDS.has(field)
        ? (value === '' || value === undefined ? null : value)
        : value

    // Money fields live in resource_rates (RLS-guarded per-user) — upsert
    // there; the row may not exist yet for resources created pre-split.
    if (RATE_FIELDS.has(field)) {
      dbWrite(supabase.from('resource_rates').upsert({
        resource_id:   id,
        production_id: getCurrentProductionId(),
        [RATE_COLS[field]]: dbValue,
      }, { onConflict: 'resource_id' }))
      return
    }

    const col = FIELD_MAP[field] ?? field
    const write = dbWrite(supabase.from('resources').update({ [col]: dbValue }).eq('id', id))

    // Fulltime weekday auto-booking sync: when a fulltime crew member's hire
    // dates change, fill weekdays in range and clear bookings outside it.
    if (
      (field === 'hireStartDate' || field === 'hireEndDate') &&
      prev && prev.type === 'crew' && prev.crewClass === 'fulltime'
    ) {
      const start = field === 'hireStartDate' ? (value || null) : (prev.hireStartDate || null)
      const end   = field === 'hireEndDate'   ? (value || null) : (prev.hireEndDate   || null)
      // No `existing` snapshot: render-captured bookings can be stale (mid
      // paged load, pre-realtime echo) and a stale empty list makes the sync
      // re-insert every weekday as duplicates. The helper fetches fresh rows.
      write.then(() => syncFulltimeBookings(supabase, id, start, end))
      // realtime subscription on resource_bookings refreshes the store
    }
  }

  // ── Bulk import (CSV / crew tracker Excel) ─────────────────────────────────
  // rows: array of plain objects already mapped to camelCase resource fields.
  // Rows may optionally carry the full crew-detail field set (agent, taxStatus,
  // boxPw, carAllowance, rate overrides, deal memo statuses, hire dates) — those
  // columns are only written when present on the row, so existing CSV call
  // sites are unaffected.
  // Returns the inserted resources (mapped, with their generated ids), or []
  // on failure.

  async function importResources(type, rows, options = {}) {
    const prodId    = getCurrentProductionId()
    const sortStart = Date.now()   // timestamp base: collision-safe vs concurrent adds
    const crewClass  = options.crewClass ?? 'additional'
    const equipClass = options.equipClass ?? 'ros'

    // '' / undefined → NULL for numeric columns
    const numOrNull = v => (v === '' || v === undefined || v === null ? null : v)

    const inserts = []
    const rateInserts = []   // money fields live in resource_rates
    rows.forEach((row, i) => {
      const id = crypto.randomUUID()
      const rec = {
        id,
        production_id: prodId,
        type,
        crew_class:    crewClass,
        equip_class:   equipClass,
        sort_order:    sortStart + i,
        name:          row.name          || '',
        role:          row.role          || '',
        department:    row.department    || '',
        category:      row.category      || '',
        contact_email: row.contactEmail  || '',
        contact_phone: row.contactPhone  || '',
        is_vendor_crew: Boolean(row.isVendorCrew),
        vendor:        row.vendor        || '',
        po_number:     row.poNumber      || '',
        notes:         row.notes         || '',
      }
      // Extended crew-detail fields — only written when the row provides them
      if (row.agent           !== undefined) rec.agent             = row.agent || ''
      if (row.taxStatus       !== undefined) rec.tax_status        = row.taxStatus || ''
      if (row.dealMemoEmailed !== undefined) rec.deal_memo_emailed = row.dealMemoEmailed || ''
      if (row.dealMemoDrafted !== undefined) rec.deal_memo_drafted = row.dealMemoDrafted || ''
      if (row.dealMemoSent    !== undefined) rec.deal_memo_sent    = row.dealMemoSent || ''
      if (row.dealMemoExecuted !== undefined) rec.deal_memo_executed = row.dealMemoExecuted || ''
      if (row.payrollForwarded !== undefined) rec.payroll_forwarded  = row.payrollForwarded || ''
      if (row.teamEngine      !== undefined) rec.team_engine       = row.teamEngine || ''
      if (row.shootCrew       !== undefined) rec.shoot_crew        = row.shootCrew || ''
      if (row.rtwCheck        !== undefined) rec.rtw_check         = row.rtwCheck || ''
      if (row.sheetSynced     !== undefined) rec.sheet_synced      = Boolean(row.sheetSynced)
      if (row.hireStartDate   !== undefined) rec.hire_start_date   = row.hireStartDate || null
      if (row.hireEndDate     !== undefined) rec.hire_end_date     = row.hireEndDate || null
      if (row.level           !== undefined) rec.level             = row.level ?? 5
      inserts.push(rec)

      const rates = {
        resource_id:   id,
        production_id: prodId,
        cost_amount:   numOrNull(row.costAmount),
        cost_type:     row.costType || 'daily',
        week_type:     row.weekType || '5day',
      }
      if (row.otRate         !== undefined) rates.ot_rate          = numOrNull(row.otRate)
      if (row.sixthDayRate   !== undefined) rates.sixth_day_rate   = numOrNull(row.sixthDayRate)
      if (row.seventhDayRate !== undefined) rates.seventh_day_rate = numOrNull(row.seventhDayRate)
      if (row.boxPw          !== undefined) rates.box_pw           = numOrNull(row.boxPw)
      if (row.carAllowance   !== undefined) rates.car_allowance    = numOrNull(row.carAllowance)
      rateInserts.push(rates)

      rec.resource_rates = rates   // so the optimistic mapResource sees them
    })

    const mapped = inserts.map(r => mapResource(r))

    // Optimistic update
    optR(rs => [...rs, ...mapped])

    const { error: err } = await supabase.from('resources')
      .insert(inserts.map(({ resource_rates: _ignored, ...rec }) => rec))
    if (err) {
      console.error('[crew store] importResources:', err)
      loadAll()
      return []
    }
    const { error: rateErr } = await supabase.from('resource_rates').insert(rateInserts)
    if (rateErr) {
      // Rates are refused (e.g. importer flagged denyCrewRates) — the people
      // still imported; report and reload so state matches the DB.
      console.error('[crew store] importResources rates:', rateErr)
      loadAll()
    }
    return mapped
  }

  // ── Bookings ───────────────────────────────────────────────────────────────

  const CYCLE = ['booked', 'hold', 'unavailable', 'cancelled', 'to_reconfirm']

  async function toggleBooking(resourceId, dateStr) {
    const existing = bookings.find(b => b.resourceId === resourceId && b.date === dateStr)

    if (!existing) {
      const newId = crypto.randomUUID()
      optB(bs => [...bs, { id: newId, resourceId, date: dateStr, status: 'booked' }])
      const { error: err } = await supabase.from('resource_bookings').insert({
        id: newId, resource_id: resourceId, booking_date: dateStr, status: 'booked',
      })
      if (err) { console.error('[crew store] booking insert:', err); loadAll() }
    } else {
      const idx = CYCLE.indexOf(existing.status)
      if (idx === CYCLE.length - 1) {
        optB(bs => bs.filter(b => b.id !== existing.id))
        const { error: err } = await supabase.from('resource_bookings').delete().eq('id', existing.id)
        if (err) { console.error('[crew store] booking delete:', err); loadAll() }
      } else {
        const next = CYCLE[idx + 1]
        optB(bs => bs.map(b => b.id === existing.id ? { ...b, status: next } : b))
        const { error: err } = await supabase.from('resource_bookings').update({ status: next }).eq('id', existing.id)
        if (err) { console.error('[crew store] booking update:', err); loadAll() }
      }
    }
  }

  // skipConflicts: when true, skip the "one person per unit" conflict cleanup.
  // Used by the backpage sync so main (✗) and sub (✓) can coexist simultaneously.
  function setBooking(resourceId, dateStr, status, dayId = null, skipConflicts = false) {
    // Sub-unit bookings keyed by dayId; main bookings by (resourceId, date, no dayId)
    const existing = dayId
      ? bookings.find(b => b.resourceId === resourceId && b.dayId === dayId)
      : bookings.find(b => b.resourceId === resourceId && b.date === dateStr && !b.dayId)

    // One person can only be in one place at a time — when setting a booking,
    // clear any conflicting bookings on the same date for a different unit.
    // (Skip this when backpage is syncing both columns deliberately.)
    if (status !== null && !skipConflicts) {
      const conflicts = bookings.filter(b =>
        b.resourceId === resourceId &&
        b.date === dateStr &&
        b.id !== existing?.id &&
        (dayId === null ? b.dayId !== null : b.dayId !== dayId)
      )
      if (conflicts.length) {
        optB(bs => bs.filter(b => !conflicts.some(c => c.id === b.id)))
        conflicts.forEach(c => {
          supabase.from('resource_bookings').delete().eq('id', c.id)
            .then(({ error: err }) => { if (err) loadAll() })
        })
      }
    }

    if (status === null) {
      if (!existing) return
      optB(bs => bs.filter(b => b.id !== existing.id))
      supabase.from('resource_bookings').delete().eq('id', existing.id)
        .then(({ error: err }) => { if (err) loadAll() })
    } else if (existing) {
      if (existing.status === status) return
      optB(bs => bs.map(b => b.id === existing.id ? { ...b, status } : b))
      supabase.from('resource_bookings').update({ status }).eq('id', existing.id)
        .then(({ error: err }) => { if (err) loadAll() })
    } else {
      const newId = crypto.randomUUID()
      optB(bs => [...bs, { id: newId, resourceId, date: dateStr, dayId, status }])
      supabase.from('resource_bookings').insert({
        id: newId, resource_id: resourceId, booking_date: dateStr,
        day_id: dayId ?? null, status,
      }).then(({ error: err }) => { if (err) loadAll() })
    }
  }

  // ── Move bookings (schedule date move) ───────────────────────────────────
  // dateMoves: [{ oldDate, newDate, oldDayId?, newDayId? }]
  // Returns undoPayload: [{ bookingId, oldDate, oldDayId, oldStatus }]

  async function moveBookings(dateMoves) {
    const undoPayload = []

    for (const { oldDate, newDate, oldDayId, newDayId } of dateMoves) {
      // Find all bookings on the old date matching the unit type
      const affected = bookings.filter(b => {
        if (oldDayId) return b.dayId === oldDayId
        return b.date === oldDate && !b.dayId
      })

      for (const booking of affected) {
        const resource = resources.find(r => r.id === booking.resourceId)
        // Determine new status: keep as-is if new date falls within hire range
        let newStatus = 'to_reconfirm'
        if (resource && resource.hireStartDate && resource.hireEndDate) {
          if (newDate >= resource.hireStartDate && newDate <= resource.hireEndDate) {
            newStatus = booking.status
          }
        }

        undoPayload.push({
          bookingId: booking.id,
          oldDate:   booking.date,
          oldDayId:  booking.dayId,
          oldStatus: booking.status,
        })

        // Optimistic update
        optB(bs => bs.map(b =>
          b.id === booking.id
            ? { ...b, date: newDate, dayId: newDayId ?? b.dayId, status: newStatus }
            : b
        ))

        // DB write
        const patch = {
          booking_date: newDate,
          status: newStatus,
        }
        if (newDayId !== undefined) patch.day_id = newDayId ?? null
        supabase.from('resource_bookings').update(patch).eq('id', booking.id)
          .then(({ error: err }) => { if (err) { console.error('[crew store] moveBookings:', err); loadAll() } })
      }
    }

    return undoPayload
  }

  // ── Reorder ────────────────────────────────────────────────────────────────

  async function _reorder(list) {
    const updated = list.map((r, i) => ({ ...r, sortOrder: i }))
    optR(() => updated)
    const results = await Promise.all(
      updated.map(r =>
        supabase.from('resources').update({ sort_order: r.sortOrder }).eq('id', r.id)
      )
    )
    // Partial failure would leave duplicate/holey sort_order — resync.
    if (results.some(r => r.error)) {
      console.error('[crew store] _reorder: partial failure, reloading')
      loadAll()
    }
  }

  function moveResourceUp(id) {
    _moveWithinGroup(id, -1)
  }

  function moveResourceDown(id) {
    _moveWithinGroup(id, +1)
  }

  // Swap with the adjacent VISIBLE neighbour: same type, same class and same
  // department/category group — the gantt renders filtered + grouped rows, so
  // swapping in the raw list could silently reorder hidden rows from another
  // tab and appear to do nothing.
  function _moveWithinGroup(id, dir) {
    const me = resources.find(r => r.id === id)
    if (!me) return
    const groupKey = me.type === 'crew' ? 'department' : 'category'
    const classOf  = r => me.type === 'crew' ? (r.crewClass ?? 'additional') : (r.equipClass ?? 'ros')
    const peers = resources.filter(r =>
      r.type === me.type &&
      classOf(r) === classOf(me) &&
      (r[groupKey] ?? '').trim() === (me[groupKey] ?? '').trim()
    )
    const idx = peers.findIndex(r => r.id === id)
    const other = peers[idx + dir]
    if (idx < 0 || !other) return

    // Swap the two rows' sort_order values — in-between rows of other groups
    // are unaffected, and within-group display order flips as intended.
    let mySort = me.sortOrder, otherSort = other.sortOrder
    if (mySort === otherSort) otherSort = mySort + dir   // break legacy ties so the swap is visible
    optR(rs => rs
      .map(r => r.id === me.id ? { ...r, sortOrder: otherSort }
              : r.id === other.id ? { ...r, sortOrder: mySort } : r)
      .sort((a, b) => a.sortOrder - b.sortOrder))
    dbWrite(supabase.from('resources').update({ sort_order: otherSort }).eq('id', me.id))
    dbWrite(supabase.from('resources').update({ sort_order: mySort }).eq('id', other.id))
  }

  return {
    loading, error,
    resources, bookings,
    addResource, deleteResource, updateResource,
    applyPaintOps,
    importResources,
    toggleBooking, setBooking,
    moveBookings,
    moveResourceUp, moveResourceDown,
  }
}
