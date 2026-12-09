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
