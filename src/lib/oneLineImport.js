// ─── Movie Magic one-line schedule → exact parse ─────────────────────────────
// The "labelled cells" one-line schedule (each strip prints "Day:", "Scenes:",
// "SA's:", "Shots:", "Time:" labels; days open with "DAY 1  call 08:00 - wrap
// 18:30  MON 14 DEC" and close with "End of Shooting Day 1 -- Monday, 14
// December 2026 -- …") is read here from text positions — no AI, so the same
// PDF always gives the same result and a scene can't land on the wrong day.
// Returns the same shape as the parse-schedule-pdf edge function, or null when
// the PDF isn't this layout (the caller then falls back to the AI parser).
//
// A strip is two text lines:
//   Day: <story day>  Scenes:  INT  <SET NAME>  <venue>  <cast>   SA's: Shots: Time:
//   <pages> pgs  <scene no>  Night  <description>            <SA count>  <flags>

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const LABELS = new Set(['Day:', 'Scenes:', "SA's:", 'Shots:', 'Time:', 'pgs'])
const NOT_LOCATION = /\bMOVE\b|WEEK|BREAK|BACK TO|LOCATION (DAY|SHOOT)|STUDIO SHOOT|CAMERA|DAY OFF|\bTBC\b|^-+$/i

function mapDayNight(s) {
  const v = String(s ?? '').trim().toUpperCase()
  if (v === 'DFN' || v.startsWith('DAY FOR')) return 'DFN'
  if (v.startsWith('DAWN')) return 'DAWN'
  if (v.startsWith('MORN')) return 'MORNING'
  if (v.startsWith('DUSK')) return 'DUSK'
  if (v.startsWith('EVEN')) return 'EVENING'
  if (v.startsWith('NIGHT')) return 'NIGHT'
  return 'DAY'
}

// "Monday, 14 December 2026" → "2026-12-14"
function isoDate(text) {
  const m = String(text).match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/)
  if (!m) return ''
  const mon = MONTHS.indexOf(m[2].toLowerCase())
  return mon < 0 ? '' : `${m[3]}-${String(mon + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`
}

export function parseOneLineItems(items) {
  // Visual lines (same page, |dy| ≤ 2), in reading order
  const sorted = [...items].sort((a, b) => a.page - b.page || a.y - b.y || a.x - b.x)
  const lines = []
  for (const it of sorted) {
    const last = lines[lines.length - 1]
    if (last && last.page === it.page && Math.abs(last.y - it.y) <= 2) last.runs.push(it)
    else lines.push({ page: it.page, y: it.y, runs: [it] })
  }
  for (const l of lines) l.runs.sort((a, b) => a.x - b.x)
  const has = (l, s) => l.runs.some(r => r.str === s)
  const text = l => l.runs.map(r => r.str).join(' ').trim()
  const at = (l, lo, hi) => l.runs.filter(r => r.x >= lo && r.x < hi && !LABELS.has(r.str)).map(r => r.str).join(' ').trim()

  const stripCount = lines.filter(l => has(l, 'Scenes:')).length
  const endBanners = lines.filter(l => /End of Shooting Day\s+\d+/i.test(text(l))).length
  if (!stripCount || !endBanners) return null   // not this layout

  // ── Cast legend ("CAST MEMBERS" page: "1." "JACK" pairs in columns)
  const cast = []
  const castPages = new Set(lines.filter(l => /^CAST MEMBERS$/i.test(text(l))).map(l => l.page))
  for (const l of lines) {
    if (!castPages.has(l.page) || /^CAST MEMBERS$/i.test(text(l))) continue
    for (let i = 0; i < l.runs.length; i++) {
      const m = l.runs[i].str.match(/^(\d+[a-z]*)\.\s*(.*)$/i)
      if (!m) continue
      const name = m[2] || (l.runs[i + 1] && !/^\d+[a-z]*\./i.test(l.runs[i + 1].str) ? l.runs[++i].str : '')
      if (name) cast.push({ number: m[1], character: name.trim() })
    }
  }

  // ── Days and strips
  const days = []
  let cur = null          // the open day
  let pending = []        // text between days → the next day's notes
  let started = false     // seen the first DAY heading
  let afterShoot = false  // past the last shoot day (photos, pre-shoots, other units)
  let strip = null        // first line of a strip, waiting for its second
  const problems = []

  const openUnscheduled = () => {
    cur = { type: 'unscheduled', dayNumber: null, date: '', location: '', notes: [], callTime: '', wrapTime: '', scenes: [] }
    days.push(cur)
  }
  const finishStrip = l2 => {
    const s = strip
    strip = null
    if (!cur) { if (started) openUnscheduled(); else return }
    cur.scenes.push({
      sceneNumber: l2 ? at(l2, 55, 92) : '',
      intExt: /EXT/i.test(s.intExt) ? 'EXT' : 'INT',
      setName: s.setName,
      description: l2 ? at(l2, 125, 462) : '',
      dayNight: mapDayNight(l2 ? at(l2, 92, 125) : ''),
      storyDay: s.storyDay === '-' ? '' : s.storyDay,
      pages: l2 ? at(l2, 0, 41) : '',
      castNumbers: s.cast ? s.cast.split(',').map(x => x.trim()).filter(Boolean) : [],
      saCount: l2 ? (at(l2, 462, 490).match(/\d+/)?.[0] ?? '') : '',
      danceSequence: '',
    })
  }

  for (const l of lines) {
    if (castPages.has(l.page)) continue
    const t = text(l)

    if (has(l, 'Scenes:')) {
      if (strip) finishStrip(null)
      strip = { storyDay: at(l, 35, 58), intExt: at(l, 92, 125), setName: at(l, 125, 300), venue: at(l, 300, 385), cast: at(l, 385, 462) }
      continue
    }
    if (strip) {
      if (has(l, 'pgs') || l.runs.some(r => r.x >= 55 && r.x < 92)) { finishStrip(l); continue }
      finishStrip(null)
    }

    const heading = l.runs[0].x < 60 && l.runs[0].str.match(/^DAY\s+(\d+)$/i)
    if (heading) {
      started = true
      const times = t.match(/call\s+(\d{1,2}[:.]\d{2})\s*-\s*wrap\s+(\d{1,2}[:.]\d{2})/i)
      cur = {
        type: 'main', dayNumber: parseInt(heading[1], 10), date: '', location: '',
        notes: pending, callTime: times ? times[1].replace('.', ':').padStart(5, '0') : '',
        wrapTime: times ? times[2].replace('.', ':').padStart(5, '0') : '', scenes: [],
      }
      pending = []
      days.push(cur)
      continue
    }
    const end = t.match(/End of Shooting Day\s+(\d+)\s*--\s*([^-]+?)\s*--/i)
    if (end) {
      const n = parseInt(end[1], 10)
      if (cur?.type === 'main') {
        if (cur.dayNumber !== n) problems.push(`Day ${cur.dayNumber} is closed by an "End of Shooting Day ${n}" banner`)
        cur.date = isoDate(end[2])
      } else problems.push(`"End of Shooting Day ${n}" has no day heading before it`)
      cur = null
      continue
    }
    if (!started) continue                                   // title / preamble
    if (/END OF PRINCIPAL PHOTOGRAPHY/i.test(t)) { afterShoot = true; if (!cur) openUnscheduled(); continue }
    if (/\bDAY OFF\b/i.test(t)) continue

    if (!cur) { if (afterShoot) openUnscheduled(); else { pending.push(t); continue } }
    const bold = l.runs[0].bold
    const isLocation = !bold && l.runs[0].x < 60 && cur.type === 'main' && !cur.location
      && !/^SUN rise/i.test(t)
      // "SET // VENUE // STAGE" is always a location (even "SCHOOL // TBC");
      // a bare capitals line ("YORK WAY") is one unless it's a banner
      && (t.includes('//') || (!NOT_LOCATION.test(t) && !/[a-z]/.test(t) && t.split(/\s+/).length <= 5))
    if (isLocation) { cur.location = t; continue }
    if (bold) continue                                       // stage headings ("STAGE 6")
    cur.notes.push(t)
  }
  if (strip) finishStrip(null)

  const sceneTotal = days.reduce((n, d) => n + d.scenes.length, 0)
  if (sceneTotal !== stripCount) problems.push(`${stripCount} scene strips in the PDF but ${sceneTotal} were read`)
  if (days.some(d => d.type === 'main' && !d.date)) problems.push('a shoot day has no "End of Shooting Day" banner')
  if (problems.length) return null                           // don't guess — let the AI parser try

  return {
    cast,
    days: days.map(d => ({ ...d, notes: d.notes.join('\n') })),
    exact: true,
    stripCount,
  }
}
