// Full-time crew catering comes from the crew tracker sheet: a person is
// catered on a day only if their row has an X under it. The sync stores each
// person's X days on resources.sheet_catering ({ from, to, days }).
//
// Returns true / false when the sheet covers that date for that person, and
// null when it doesn't (not on the sheet, or the date is outside its day
// columns), so callers can fall back to counting them as before.
export function sheetCatered(resource, date) {
  const sc = resource?.sheetCatering
  if (!sc || !Array.isArray(sc.days) || !sc.from || !sc.to) return null
  if (date < sc.from || date > sc.to) return null
  return sc.days.includes(date)
}

// "Off Set" in the Crew Tracker details → never counted for catering.
export const isOffSet = resource => (resource?.setStatus ?? 'on') === 'off'

// "Catering Allowance" = working but not catered (an O on the sheet).
// true / false when the sheet covers that date, null when it doesn't.
export function sheetAllowance(resource, date) {
  const sc = resource?.sheetCatering
  if (!sc || !Array.isArray(sc.days) || !sc.from || !sc.to) return null
  if (date < sc.from || date > sc.to) return null
  return (sc.allowance ?? []).includes(date)
}

// ── Stunt doubles ───────────────────────────────────────────────────────────
// A stunt double can be in FM twice: as cast in the day's scenes ("JACK STUNT
// DOUBLE", #1st) and as a person on the crew tracker (role "JACK STUNT
// DOUBLE"). For catering they are counted once, as cast: on a day their
// character's stunt double is in a scheduled scene, the tracker row is not
// counted again as crew. On a day they're marked but in no scene, the tracker
// row still counts. The stunt coordinator is ordinary crew throughout.

// "NEIGHBOUR STUNT DOUBLE (for shoot)" / "NEIGHBOR STUNT DOUBLE" → "NEIGHBOR"
function stuntDoubleKey(text) {
  const m = String(text ?? '').match(/^(.*?)\s*stunt\s*double/i)
  if (!m) return null
  return m[1].toUpperCase().replace(/OUR/g, 'OR').replace(/[^A-Z0-9]/g, '') || null
}

// Characters whose stunt double is in this day's scenes
export function stuntDoubleCastKeys(day, castMembers) {
  const ids = new Set((day?.scenes ?? []).flatMap(s => s.castMemberIds ?? []))
  const keys = new Set()
  for (const c of castMembers) {
    if (!ids.has(c.id)) continue
    const k = stuntDoubleKey(c.name) ?? stuntDoubleKey(c.role)
    if (k) keys.add(k)
  }
  return keys
}

// True when this crew-tracker person is already counted as cast that day
export const isStuntDoubleCountedAsCast = (resource, castKeys) => {
  if (resource?.type !== 'crew') return false
  const k = stuntDoubleKey(resource.role)
  return Boolean(k && castKeys.has(k))
}
