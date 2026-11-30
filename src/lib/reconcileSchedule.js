import { castNumCompare } from './castNum'
// ─── AI Schedule import reconciliation ───────────────────────────────────────
// Takes the parsed Gemini `result` and the current store snapshot, and produces
// a *plan*: both machine-applyable commit lists (consumed by the store's
// `applyScheduleImport`) and a human-readable preview (consumed by the modal).
//
// Guiding principles:
//   • Never auto-delete. Days/scenes the PDF doesn't mention are *flagged* for
//     the user to optionally remove (dayIdsToDelete / sceneIdsToDelete stay empty
//     by default — the UI fills them only when the user opts in).
//   • Match conservatively: main days by day number (then date), scenes by number.

// Map a parsed day `type` → store dayCategory / flags.
function dayTypeToCategory(type) {
  switch (type) {
    case 'prep':     return { dayCategory: 'prep',     isNonShootDay: true,  dayLabel: '' }
    case 'splinter': return { dayCategory: 'splinter', isNonShootDay: false, dayLabel: '' }
    case 'rest':     return { dayCategory: 'main',     isNonShootDay: true,  dayLabel: 'REST' }
    case 'unscheduled': return { dayCategory: 'unscheduled', isNonShootDay: true, dayLabel: 'UNSCHEDULED' }
    case 'main':
    default:         return { dayCategory: 'main',     isNonShootDay: false, dayLabel: '' }
  }
}

// Build the description for a scene, prepending the dance-sequence tag if present.
function buildSceneDescription(parsedScene) {
  const desc = parsedScene.description ?? ''
  const dance = (parsedScene.danceSequence ?? '').trim()
  return dance ? `(${dance}) ${desc}` : desc
}

// Resolve a parsed scene's castNumbers → store cast member UUIDs.
// `createMissing(numKey)` is called for numbers with no cast member yet; the
// reconciler passes a factory that creates a PLACEHOLDER cast member (number
// only, name blank) so cast numbers survive imports into a production whose
// cast list hasn't been set up — name them later in Project Setup.
function resolveCastIds(castNumbers, castNumberToId, createMissing) {
  return (castNumbers ?? [])
    .map(n => {
      const numKey = String(n).trim()
      if (!numKey) return null
      if (!castNumberToId[numKey] && createMissing) createMissing(numKey)
      return castNumberToId[numKey]
    })
    .filter(Boolean)
}

// Compare a parsed scene against an existing store scene; return the list of
// field names that differ (empty = unchanged).
function diffScene(parsed, existing, resolvedCastIds) {
  const changes = []
  const pIntExt = parsed.intExt ?? 'INT'
  const pLoc    = parsed.setName ?? ''
  const pDN     = parsed.dayNight ?? 'DAY'
  const pDesc   = buildSceneDescription(parsed)
  const pPages  = parsed.pages ?? ''
  const pStory  = parsed.storyDay ?? ''

  if (pIntExt !== (existing.intExt ?? 'INT'))       changes.push('intExt')
  if (pLoc !== (existing.location ?? ''))           changes.push('location')
  if (pDN !== (existing.dayNight ?? 'DAY'))         changes.push('dayNight')
  if (pDesc !== (existing.description ?? ''))       changes.push('description')
  if (pPages !== (existing.pages ?? ''))            changes.push('pages')
  if (pStory !== (existing.storyDay ?? ''))         changes.push('storyDay')

  const existingCast = [...(existing.castMemberIds ?? [])].sort()
  const newCast      = [...resolvedCastIds].sort()
  if (existingCast.length !== newCast.length ||
      existingCast.some((id, i) => id !== newCast[i])) {
    changes.push('cast')
  }
  return changes
}

// Strip any stray "End of Day ..." banner lines the parser may have dropped
// into notes, plus blank lines.
function cleanNotes(notes) {
  return String(notes ?? '')
    .split('\n')
    .filter(line => line.trim() && !/end\s+of\s+day/i.test(line))
    .join('\n')
}

// Merge parsed days that share the same main dayNumber (the AI sometimes splits
// one shoot day into two with the same "Day N"). Scenes and notes are combined,
// preserving order. Only merges type 'main' days with a non-null dayNumber.
function mergeDuplicateDays(days) {
  const out = []
  const mainByNumber = new Map()  // dayNumber → index in out
  for (const d of (days ?? [])) {
    const key = d.type === 'main' && d.dayNumber != null ? d.dayNumber : null
    if (key != null && mainByNumber.has(key)) {
      const tgt = out[mainByNumber.get(key)]
      tgt.scenes = [...(tgt.scenes ?? []), ...(d.scenes ?? [])]
      tgt.notes  = [tgt.notes, d.notes].filter(Boolean).join('\n')
      if (!tgt.date && d.date) tgt.date = d.date
      if (!tgt.location && d.location) tgt.location = d.location
    } else {
      const copy = { ...d, scenes: [...(d.scenes ?? [])] }
      if (key != null) mainByNumber.set(key, out.length)
      out.push(copy)
    }
  }
  return out
}

// ── Scene matching helpers ───────────────────────────────────────────────────
// "12 pt 1 of 2", "88 pt1", "27/28pt", "49 cont" → base "12" / "88" / "27/28" / "49"
export const baseSceneNum = n => String(n ?? '').trim().replace(/\s*(pt|cont)\b.*$|\s*pt\d.*$/i, '').trim().toUpperCase()
const normText = s => String(s ?? '').toUpperCase().replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
// 0–100: how alike two set names are
function setScore(a, b) {
  const A = normText(a), B = normText(b)
  if (!A || !B) return 0
  if (A === B) return 100
  if (A.includes(B) || B.includes(A)) return 60
  const ta = new Set(A.split(' ')), tb = B.split(' ')
  return Math.min(50, tb.filter(t => ta.has(t)).length * 10)
}
const hhmm = t => { const m = String(t ?? '').match(/(\d{1,2})[:.](\d{2})/); return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '' }

export function reconcileSchedule(parsed, existing) {
  const existingDays = existing.shootDays ?? []
  const existingCast = existing.castMembers ?? []

  // ── Pre-process the parsed days ─────────────────────────────────────────────
  let pDays = mergeDuplicateDays(parsed.days).map(d => ({ ...d, notes: cleanNotes(d.notes) }))
  // Weekend rest days mean nothing.
  pDays = pDays.filter(d => {
    if (d.type !== 'rest' || !d.date) return true
    const dow = new Date(d.date + 'T00:00:00').getDay()
    return dow !== 0 && dow !== 6
  })
  // A "main" day with no day number that either has no date or shares one with
  // a numbered day is the parser mis-filing the post-shoot section (photos,
  // content shoots, other units). Its scenes belong on Unscheduled; with no
  // scenes there is nothing to place, and it must never become a new day.
  const numberedDates = new Set(pDays.filter(d => d.type === 'main' && d.dayNumber != null && d.date).map(d => d.date))
  const droppedSections = []
  pDays = pDays.flatMap(d => {
    if (d.type !== 'main' || d.dayNumber != null) return [d]
    if (d.date && !numberedDates.has(d.date)) return [d]
    if (!(d.scenes ?? []).length) { if (d.notes) droppedSections.push(d.notes); return [] }
    return [{ ...d, type: 'unscheduled', date: '', location: '' }]
  })
  // Only ever one Unscheduled bucket.
  const unschedParsed = pDays.filter(d => d.type === 'unscheduled')
  if (unschedParsed.length > 1) {
    const first = unschedParsed[0]
    first.scenes = unschedParsed.flatMap(d => d.scenes ?? [])
    first.notes = unschedParsed.map(d => d.notes).filter(Boolean).join('\n')
    pDays = pDays.filter(d => d.type !== 'unscheduled' || d === first)
  }

  // Commit lists
  const castToInsert = [], castToUpdate = []
  const daysToInsert = [], daysToUpdate = []
  const scenesToInsert = [], scenesToUpdate = []
  const extrasToInsert = [], extrasToUpdate = []
  const saMoves = []
  const dayIdsToDelete = [], sceneIdsToDelete = []   // UI opts in
  const daysUnmatched = [], scenesUnmatched = [], preview = []

  // ── Cast ────────────────────────────────────────────────────────────────────
  const castNumberToId = {}
  for (const c of existingCast) if (c.castNumber != null) castNumberToId[String(c.castNumber)] = c.id
  let newCastCount = 0
  ;(parsed.cast ?? []).forEach(pc => {
    const numKey = String(pc.number ?? '').trim()
    if (!numKey) return
    const match = existingCast.find(c => String(c.castNumber ?? '') === numKey)
    // "SAM (Knock 2nd Cast)" → name "SAM", notes "Knock 2nd Cast"
    const rawName = (pc.character ?? '').trim()
    const m = rawName.match(/^(.*?)\s*\(([^)]*)\)\s*$/)
    const name = m ? m[1].trim() : rawName
    const notes = m ? m[2].trim() : ''
    if (match) {
      castNumberToId[numKey] = match.id
      if (name !== (match.name ?? '') || notes !== (match.notes ?? '')) {
        castToUpdate.push({ id: match.id, name, notes, castNumber: numKey })
      }
      return
    }
    const id = crypto.randomUUID()
    castToInsert.push({ id, name, role: '', notes, castNumber: numKey, sortOrder: existingCast.length + newCastCount })
    castNumberToId[numKey] = id
    newCastCount++
  })
  let placeholderCount = 0
  function createPlaceholderCast(numKey) {
    const id = crypto.randomUUID()
    castToInsert.push({ id, name: '', role: '', notes: '', castNumber: numKey, sortOrder: existingCast.length + newCastCount + placeholderCount })
    castNumberToId[numKey] = id
    placeholderCount++
  }

  // ── 1. Match days ───────────────────────────────────────────────────────────
  const existingMainDays = existingDays.filter(d => d.dayCategory === 'main')
  const matchedExistingIds = new Set()
  function findMainMatch(pDay) {
    if (pDay.dayNumber != null) {
      const byNum = existingMainDays.find(d => !matchedExistingIds.has(d.id) && d.dayNumber === pDay.dayNumber)
      if (byNum) return byNum
    }
    if (pDay.date) {
      const byDate = existingMainDays.find(d => !matchedExistingIds.has(d.id) && d.date === pDay.date)
      if (byDate) return byDate
    }
    return null
  }
  // Prep / splinter days carry no number: match by scene-number overlap.
  function findNonMainMatch(pDay, dayCategory) {
    const candidates = existingDays.filter(d => d.dayCategory === dayCategory && !matchedExistingIds.has(d.id))
    if (dayCategory === 'unscheduled') return candidates[0] ?? null   // one bucket
    const pNums = new Set((pDay.scenes ?? []).map(sc => String(sc.sceneNumber ?? '').trim()).filter(Boolean))
    if (!pNums.size) return null
    let best = null, bestScore = 0
    for (const d of candidates) {
      const eNums = new Set((d.scenes ?? []).map(sc => String(sc.sceneNumber ?? '').trim()).filter(Boolean))
      if (!eNums.size) continue
      let overlap = 0
      for (const n of pNums) if (eNums.has(n)) overlap++
      const score = overlap / new Set([...pNums, ...eNums]).size
      if (score > bestScore) { bestScore = score; best = d }
    }
    return bestScore >= 0.5 ? best : null
  }

  let nextSortOrder = existingDays.length ? Math.max(...existingDays.map(d => d.sortOrder ?? 0)) + 1 : 0
  const existingMainShooting = existingMainDays.filter(d => !d.isNonShootDay)
  let nextMainDayNumber = existingMainShooting.length ? Math.max(...existingMainShooting.map(d => d.dayNumber ?? 0)) + 1 : 1

  const slots = pDays.map(pDay => {
    const cat = dayTypeToCategory(pDay.type)
    const matched = cat.dayCategory === 'main' ? findMainMatch(pDay) : findNonMainMatch(pDay, cat.dayCategory)
    if (matched) matchedExistingIds.add(matched.id)
    return { pDay, ...cat, matched, dayId: matched ? matched.id : crypto.randomUUID() }
  })

  // ── 2. Match scenes across the WHOLE schedule ───────────────────────────────
  // A scene that changed day is a move, not "new here + left behind there".
  // Split scenes share a number ("36 pt" on five days), so same-number strips
  // are paired by where they sit and how alike their set / description are.
  // A strip that was renumbered ("18" → "18 pt", "89 pt" → "89 pt2") is paired
  // on its base number when the set clearly matches.
  const eAll = []
  for (const d of existingDays) for (const sc of d.scenes ?? []) eAll.push({ scene: sc, day: d })
  const pAll = []
  slots.forEach((slot, si) => (slot.pDay.scenes ?? []).forEach((ps, idx) => pAll.push({ ps, si, idx, num: String(ps.sceneNumber ?? '').trim() })))
  const pairScore = (p, e) =>
    setScore(e.scene.location, p.ps.setName)
    + (e.day.id === slots[p.si].dayId ? 40 : 0)
    + (normText(e.scene.description).replace(/^\([^)]*\)\s*/, '') === normText(p.ps.description) && normText(p.ps.description) ? 30 : 0)
    + ((e.scene.intExt ?? 'INT') === (p.ps.intExt ?? 'INT') ? 5 : 0)
    + (e.day.dayCategory === 'unscheduled' ? 0 : 1)
  const pairOf = new Map()   // pAll entry → eAll entry
  const usedE = new Set()
  function pairUp(pList, eList, minScore = -1) {
    const pairs = []
    for (const p of pList) for (const e of eList) { const sc = pairScore(p, e); if (sc >= minScore) pairs.push({ p, e, sc }) }
    pairs.sort((a, b) => b.sc - a.sc)
    for (const { p, e } of pairs) {
      if (pairOf.has(p) || usedE.has(e.scene.id)) continue
      pairOf.set(p, e); usedE.add(e.scene.id)
    }
  }
  // 2a. exact scene number
  const pByNum = new Map(), eByNum = new Map()
  for (const p of pAll) if (p.num) { if (!pByNum.has(p.num)) pByNum.set(p.num, []); pByNum.get(p.num).push(p) }
  for (const e of eAll) { const n = String(e.scene.sceneNumber ?? '').trim(); if (n) { if (!eByNum.has(n)) eByNum.set(n, []); eByNum.get(n).push(e) } }
  for (const [num, pList] of pByNum) if (eByNum.has(num)) pairUp(pList, eByNum.get(num))
  // 2b. renumbered: same base number + clearly the same set
  const pByBase = new Map()
  for (const p of pAll) {
    if (pairOf.has(p) || !p.num) continue
    const b = baseSceneNum(p.num)
    if (!b) continue
    if (!pByBase.has(b)) pByBase.set(b, [])
    pByBase.get(b).push(p)
  }
  for (const [b, pList] of pByBase) {
    const eList = eAll.filter(e => !usedE.has(e.scene.id) && baseSceneNum(e.scene.sceneNumber) === b)
    if (eList.length) pairUp(pList, eList, 60)
  }

  // ── Supporting-artist count rows ────────────────────────────────────────────
  // The importer owns only the unnamed "SAs ×N" row of a scene. It never
  // touches named groups, and never adds an unnamed count to a scene that
  // already has named groups or stand-ins (those come from the breakdown).
  let summaryNewSAs = 0, summaryChangedSAs = 0
  function saRowsOf(e) {
    const num = String(e.scene.sceneNumber ?? '').trim()
    const sameNumOnDay = (e.day.scenes ?? []).filter(sc => String(sc.sceneNumber ?? '').trim() === num).length
    const rows = []
    for (const cat of ['extras', 'standins']) {
      for (const r of e.day.extras?.[cat] ?? []) {
        if (r.sceneId === e.scene.id) rows.push({ ...r, cat })
        else if (!r.sceneId && num && sameNumOnDay === 1 && String(r.scene ?? '').trim() === num) rows.push({ ...r, cat })
      }
    }
    return rows
  }
  function reconcileSa(dayId, ps, e, sceneId) {
    const saNum = parseInt(ps.saCount, 10)
    if (isNaN(saNum) || saNum <= 0) return
    if (e) {
      const rows = saRowsOf(e)
      const managed = rows.find(r => r.cat === 'extras' && !String(r.saName ?? '').trim() && !String(r.description ?? '').trim() && !r.doodId)
      if (managed) {
        if (managed.totalNumber !== saNum) { extrasToUpdate.push({ id: managed.id, totalNumber: saNum }); summaryChangedSAs++ }
        return
      }
      if (rows.length) return
    }
    extrasToInsert.push({
      id: crypto.randomUUID(), dayId, sceneId, scene: ps.sceneNumber ?? '', saName: '', totalNumber: saNum,
      sortOrder: extrasToInsert.filter(x => x.dayId === dayId).length,
    })
    summaryNewSAs++
  }

  // ── 3. Build the plan, day by day ───────────────────────────────────────────
  let summaryNewDays = 0, summaryChangedDays = 0, summaryNewScenes = 0, summaryChangedScenes = 0
  const dayName = d => d.dayCategory === 'unscheduled' ? 'Unscheduled' : d.dayNumber != null ? `Day ${d.dayNumber}` : (d.dayLabel || d.dayCategory || 'Day')

  slots.forEach((slot, si) => {
    const { pDay, matched, dayId, dayCategory, isNonShootDay, dayLabel } = slot
    const pLocation = pDay.location ?? ''
    const pCall = hhmm(pDay.callTime), pWrap = hhmm(pDay.wrapTime)
    let dayNumber, dayChanges = []

    if (matched) {
      dayNumber = pDay.dayNumber != null ? pDay.dayNumber : matched.dayNumber
      const patch = {}
      if (dayNumber !== matched.dayNumber) { patch.dayNumber = dayNumber; dayChanges.push('number') }
      if (pDay.date && pDay.date !== matched.date) { patch.date = pDay.date; dayChanges.push('date') }
      if (pLocation && pLocation !== (matched.location ?? '')) {
        // Only the first location is the schedule's; extra ones typed in are kept
        patch.locations = [pLocation, ...(matched.locations ?? []).slice(1).filter(Boolean)]
        dayChanges.push('location')
      }
      // An empty PDF note never wipes a note that's already there
      if ((pDay.notes ?? '') && pDay.notes !== (matched.notes ?? '')) { patch.notes = pDay.notes; dayChanges.push('notes') }
      if (pCall && pCall !== hhmm(matched.generalCall)) { patch.generalCall = pCall; dayChanges.push('call') }
      if (pWrap && pWrap !== hhmm(matched.wrapTime)) { patch.wrapTime = pWrap; dayChanges.push('wrap') }
      if (dayChanges.length) daysToUpdate.push({ id: matched.id, patch, changes: dayChanges, _label: dayName(matched) })
    } else {
      dayNumber = pDay.dayNumber ?? null
      if (dayCategory === 'main' && !isNonShootDay && dayNumber == null) dayNumber = nextMainDayNumber++
      else if (dayCategory === 'main' && !isNonShootDay) nextMainDayNumber = Math.max(nextMainDayNumber, dayNumber + 1)
      else dayNumber = null
      daysToInsert.push({
        id: dayId, dayNumber, date: pDay.date ?? '', location: pLocation, unitBase: '', isNonShootDay,
        notes: pDay.notes ?? '', sortOrder: nextSortOrder++, dayCategory, dayLabel,
        generalCall: pCall, wrapTime: pWrap,
      })
      summaryNewDays++
    }

    const previewScenes = []
    pAll.filter(p => p.si === si).forEach(p => {
      const { ps, idx, num } = p
      const resolvedCast = resolveCastIds(ps.castNumbers, castNumberToId, createPlaceholderCast)
      const e = pairOf.get(p)
      const fields = {
        dayId, sceneNumber: num, intExt: ps.intExt ?? 'INT', location: ps.setName ?? '',
        dayNight: ps.dayNight ?? 'DAY', description: buildSceneDescription(ps),
        pages: ps.pages ?? '', storyDay: ps.storyDay ?? '', castMemberIds: resolvedCast,
      }
      const pv = {
        sceneNumber: num, intExt: fields.intExt, setName: ps.setName ?? '', dayNight: fields.dayNight,
        pages: fields.pages, storyDay: fields.storyDay, description: ps.description ?? '',
        danceSequence: ps.danceSequence ?? '', castNumbers: ps.castNumbers ?? [],
        sceneKey: crypto.randomUUID(), location: fields.location,
        commitDescription: fields.description, castMemberIds: resolvedCast,
      }
      if (e) {
        const changes = diffScene(ps, e.scene, resolvedCast)
        const oldNum = String(e.scene.sceneNumber ?? '').trim()
        if (oldNum !== num) changes.unshift(`was ${oldNum}`)
        const moved = e.day.id !== dayId
        if (moved) {
          // Unlinked SA rows that name this scene travel too (linked rows
          // follow their scene automatically when the plan is applied)
          const sameNumOnDay = (e.day.scenes ?? []).filter(sc => String(sc.sceneNumber ?? '').trim() === oldNum).length
          if (oldNum && sameNumOnDay === 1) saMoves.push({ sceneNumber: oldNum, fromDayId: e.day.id, toDayId: dayId })
        }
        if (moved || changes.length) { scenesToUpdate.push({ id: e.scene.id, ...fields }); summaryChangedScenes++ }
        reconcileSa(dayId, ps, e, e.scene.id)
        previewScenes.push({
          ...pv, status: moved ? 'moved' : changes.length ? 'changed' : 'unchanged',
          movedFrom: moved ? dayName(e.day) : undefined,
          changes: moved ? [`from ${dayName(e.day)}`, ...changes] : changes,
          commitKind: 'update', existingId: e.scene.id,
        })
      } else {
        const newSceneId = crypto.randomUUID()
        scenesToInsert.push({ id: newSceneId, ...fields, sortOrder: idx })
        reconcileSa(dayId, ps, null, newSceneId)
        summaryNewScenes++
        previewScenes.push({ ...pv, status: 'new', changes: [], commitKind: 'insert', existingId: newSceneId })
      }
    })

    const status = !matched ? 'new'
      : (dayChanges.length || previewScenes.some(sc => sc.status !== 'unchanged')) ? 'changed' : 'unchanged'
    if (matched && status === 'changed') summaryChangedDays++
    preview.push({
      status, dayKey: dayId, dayIsNew: !matched,
      dayNumber, date: pDay.date || matched?.date || '',
      location: pLocation || matched?.location || '',
      dayCategory, weekLabel: pDay.weekLabel ?? '', notes: pDay.notes || matched?.notes || '',
      callTime: pCall, wrapTime: pWrap, dayChanges,
      scenes: previewScenes,
    })
  })

  // ── 4. What the PDF no longer has ───────────────────────────────────────────
  // Scenes on days the PDF covers that weren't paired with anything. Flagged
  // only — the user ticks what to remove (and removed scenes are recoverable).
  for (const e of eAll) {
    if (usedE.has(e.scene.id) || !matchedExistingIds.has(e.day.id)) continue
    scenesUnmatched.push({
      id: e.scene.id, dayId: e.day.id, sceneNumber: e.scene.sceneNumber ?? '',
      setName: e.scene.location ?? '', dayLabel: dayName(e.day),
    })
  }
  for (const ed of existingMainDays) {
    if (matchedExistingIds.has(ed.id)) continue
    daysUnmatched.push({
      id: ed.id, dayNumber: ed.dayNumber ?? null, date: ed.date ?? '',
      sceneCount: (ed.scenes ?? []).length,
      label: `Day ${ed.dayNumber ?? '?'}${ed.date ? ` · ${ed.date}` : ''}`,
    })
  }

  const castById = new Map(existingCast.map(c => [c.id, c]))
  const castPreview = [
    ...castToInsert.map(c => ({ status: 'new', castNumber: c.castNumber, name: c.name, notes: c.notes })),
    ...castToUpdate.map(c => {
      const old = castById.get(c.id)
      return { status: 'changed', castNumber: c.castNumber, name: c.name, notes: c.notes, oldName: old?.name ?? '', oldNotes: old?.notes ?? '' }
    }),
  ].sort((a, b) => castNumCompare(a.castNumber, b.castNumber))

  return {
    castToInsert, castToUpdate, daysToInsert, daysToUpdate, scenesToInsert, scenesToUpdate,
    extrasToInsert, extrasToUpdate, saMoves,
    dayIdsToDelete, sceneIdsToDelete,
    summary: {
      newDays: summaryNewDays, changedDays: summaryChangedDays,
      newScenes: summaryNewScenes, changedScenes: summaryChangedScenes,
      movedScenes: preview.reduce((n, d) => n + d.scenes.filter(sc => sc.status === 'moved').length, 0),
      newCast: castToInsert.length, changedCast: castToUpdate.length,
      newSAs: summaryNewSAs, changedSAs: summaryChangedSAs,
      parsedScenes: pAll.length,
    },
    castPreview, droppedSections,
    daysUnmatched, scenesUnmatched, preview,
  }
}
