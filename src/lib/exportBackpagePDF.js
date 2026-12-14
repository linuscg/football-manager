/**
 * exportBackpagePDF — generates a PDF-ready HTML page (departments flowing
 * down three columns, fixed-height rows) and triggers the browser
 * print dialog. The user selects "Save as PDF" from the print dialog.
 *
 * Accepts the exact same arguments as exportBackpageXLSX so the caller
 * can share its data-building logic.
 *
 * @param {object} opts
 *   production  – { name }
 *   day         – { date, dayNumber, dayCategory, generalCall, locations, unitBase }
 *   depts       – [{ name, members: [{ name, role, callTime, wrapTime, excluded, status }] }]
 *   addDepts    – same shape, rendered as "Additional Crew" section
 */
export function exportBackpagePDF({ production, day, depts, addDepts = [], includeOut = true }) {

  // ── Helpers ────────────────────────────────────────────────────────────────

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  // "08:00:00" → "08:00" (anything that isn't a clock time is left as typed)
  function hhmm(t) {
    const m = String(t ?? '').trim().match(/^(\d{1,2}:\d{2}):\d{2}$/)
    return m ? m[1] : String(t ?? '')
  }

  // Dept sort — Producers → Directors → Production → A-Z (same as XLSX)
  function deptPriority(name) {
    const base = name.replace(/ - Additional$/i, '').trim().toLowerCase()
    if (/^producers?$/.test(base)) return 0
    if (/^directors?$/.test(base)) return 1
    if (base === 'production')     return 2
    return 3
  }

  function sortDeptArray(arr) {
    return [...arr].sort((a, b) => {
      const pa = deptPriority(a.name), pb = deptPriority(b.name)
      if (pa !== pb) return pa - pb
      return a.name.localeCompare(b.name)
    })
  }

  // ── HTML builders ──────────────────────────────────────────────────────────
  // Each department is a block of fixed-height rows. The blocks flow down three
  // newspaper-style columns (CSS multi-column), so the browser paginates them
  // itself; a department title is tied to its first row and can never be left
  // alone at the bottom of a column or page.

  // "Executive Producer" is always written "EP" on the back page
  const shortRole = role => role.replace(/executive\s+producer/gi, 'EP')

  function crewRow(m) {
    const status = m.status ?? 'work'
    const ownCall = status === 'O/C'
    const off    = (m.excluded ?? false) || (status !== 'work' && !ownCall)   // N/A, other unit, excluded
    const cls    = ['row', ownCall ? 'row--oc' : '', off ? 'row--dim' : '', status === 'N/A' ? 'row--strike' : ''].filter(Boolean).join(' ')
    const call   = ownCall || off ? esc(status === 'work' ? '' : status) : esc(hhmm(m.callTime || ''))
    const wrap   = ownCall || off ? '' : esc(hhmm(m.wrapTime || ''))
    return `<div class="${cls}">
      <div class="c-name"><span class="fit">${esc(m.name || '')}</span></div>
      <div class="c-role"><span class="fit">${esc(shortRole(m.role || '')).replace(/\//g, '/<wbr>')}</span></div>
      <div class="c-time">${call}</div>
      ${includeOut ? `<div class="c-time">${wrap}</div>` : ''}
    </div>`
  }

  function deptBlock(dept, isAdditional) {
    // The section is already headed "Additional Crew"
    const title = isAdditional ? dept.name.replace(/\s*-\s*Additional$/i, '') : dept.name
    const head = `<div class="dept-head${isAdditional ? ' dept-head--add' : ''}">
      <div class="dept-name">${esc(title.toUpperCase())}</div><div class="dept-io">IN</div>${includeOut ? '<div class="dept-io">OUT</div>' : ''}
    </div>`
    const [first, ...rest] = dept.members
    // Small and medium departments stay in one piece; only a very long one may
    // run over into the next column.
    return `<div class="dept${dept.members.length <= 14 ? ' dept--whole' : ''}"><div class="keep">${head}${crewRow(first)}</div>${rest.map(crewRow).join('')}</div>`
  }

  function renderSection(deptArray, isAdditional) {
    const blocks = sortDeptArray(deptArray).filter(d => d.members.length).map(d => deptBlock(d, isAdditional))
    return blocks.length ? `<div class="cols">${blocks.join('')}</div>` : ''
  }

  // ── Date / day strings ─────────────────────────────────────────────────────

  const dateStr = day.date
    ? new Date(day.date + 'T00:00:00').toLocaleDateString('en-GB', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      })
    : ''

  const sdLabel = day.dayCategory === 'main'
    ? `Shoot Day ${day.dayNumber ?? '—'} · MAIN UNIT`
    : (day.dayCategory || 'Day').toUpperCase()

  const locText  = day.locations?.[0] || day.unitBase || ''
  const callText = day.generalCall ? `General Call: ${hhmm(day.generalCall)}` : ''

  const dlDate = day.date
    ? new Date(day.date + 'T00:00:00')
        .toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })
        .replace(' ', '')
    : 'Day'
  const dlDay  = day.dayCategory === 'main' && day.dayNumber ? `D${day.dayNumber}-` : ''
  const dlCat  = day.dayCategory !== 'main' ? `${day.dayCategory ?? 'day'}-` : ''
  const filename = `Backpage-${dlDay}${dlCat}${dlDate}.pdf`

  // ── Section HTML ───────────────────────────────────────────────────────────

  const ftGrid  = renderSection(depts, false)
  const addGrid = renderSection(addDepts, true)
  // Kept in one piece: if it won't fit under the main crew it starts a new page
  const addSection = addGrid ? `<div class="add-section">
    <div class="section-label section-label--add">ADDITIONAL CREW</div>
    ${addGrid}
  </div>` : ''

  // ── Full HTML document ─────────────────────────────────────────────────────

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${esc(filename)}</title>
<style>
  /* ── Reset ── */
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  /* ── Page setup ── */
  @page {
    size: A4 portrait;
    margin: 12mm 10mm;
  }
  body {
    font-family: 'Calibri', 'Arial', sans-serif;
    font-size: 8.5pt;
    color: #111827;
    background: #fff;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }

  /* ── Document header ── */
  .doc-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    padding-bottom: 6pt;
    border-bottom: 2px solid #1A2741;
    margin-bottom: 6pt;
  }
  .doc-title {
    font-size: 20pt;
    font-weight: 700;
    color: #1A2741;
    letter-spacing: -0.02em;
    line-height: 1;
  }
  .doc-right {
    text-align: right;
  }
  .doc-prod {
    font-size: 10pt;
    font-weight: 700;
    color: #1A2741;
    text-transform: uppercase;
  }
  .doc-date {
    font-size: 8pt;
    color: #6B7280;
    margin-top: 2pt;
  }
  .doc-day {
    font-size: 9pt;
    font-weight: 700;
    color: #1A2741;
    margin-top: 1pt;
  }
  .doc-call {
    font-size: 11pt;
    font-weight: 700;
    color: #2563EB;
    margin-top: 2pt;
  }
  .doc-loc {
    font-size: 8pt;
    color: #6B7280;
    margin-top: 1pt;
  }

  /* ── Section label ── */
  .section-label {
    font-size: 6.5pt;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: #9CA3AF;
    margin: 8pt 0 3pt;
  }
  .section-label--add {
    color: #7C3AED;
    margin-top: 10pt;
    padding-top: 8pt;
    border-top: 1px solid #DDD6FE;
  }

  /* ── Three newspaper columns; the browser breaks them across pages ── */
  .cols { column-count: 3; column-gap: 7pt; }
  .add-section { break-inside: avoid; page-break-inside: avoid; }
  .dept { margin-bottom: 4pt; }
  .keep, .row, .dept-head, .dept--whole { break-inside: avoid; page-break-inside: avoid; }

  /* One grid for the title bar and every row, so IN / OUT line up */
  .dept-head, .row {
    display: grid;
    grid-template-columns: ${includeOut
      ? 'minmax(0, 35fr) minmax(0, 41fr) minmax(0, 12fr) minmax(0, 12fr)'
      : 'minmax(0, 38fr) minmax(0, 49fr) minmax(0, 13fr)'};
    align-items: center;
  }

  /* ── Department title bar ── */
  .dept-head {
    background: #1A2741;
    color: #ffffff;
    font-size: 6pt;
    font-weight: 700;
    letter-spacing: 0.05em;
    min-height: 10.5pt;
    padding: 1.5pt 0;
  }
  .dept-head--add { background: #4C1D95; }
  .dept-name { grid-column: 1 / 3; padding: 0 3pt; line-height: 1.1; }
  .dept-io   { text-align: center; font-size: 5pt; opacity: 0.85; }

  /* ── Crew rows: one size of text, one height of row, light gridlines ──
     A row is always two lines tall, so a long name or position wraps inside
     it and every row stays the same height. Only text that still doesn't fit
     on two lines is shrunk (by the script below) — never cut with "…". */
  .row { height: 15pt; font-size: 6pt; line-height: 1.1; border-left: 0.5pt solid #C5CAD3; }
  .row > div { display: flex; align-items: center; height: 100%; padding: 0 3pt; min-width: 0; overflow: hidden;
    border-right: 0.5pt solid #C5CAD3; border-bottom: 0.5pt solid #C5CAD3; }
  .fit { display: block; min-width: 0; }   /* words are never split: too-wide text shrinks instead */
  .c-name { color: #111827; }
  .c-role { color: #4B5563; }
  .row > .c-time { justify-content: center; padding: 0 1pt; font-weight: 700; color: #111827; white-space: nowrap; overflow: visible; }

  .row--oc   > div { font-style: italic; }                       /* own call: italic, not greyed */
  .row--dim  > div { color: #AAAAAA; font-style: italic; }
  .row--strike > div { text-decoration: line-through; }

  /* ── Screen-only: print button bar ── */
  @media screen {
    body { padding: 16px; background: #f3f4f6; }
    .print-bar {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 16px;
    }
    .print-btn {
      padding: 7px 18px;
      background: #2563EB;
      color: #fff;
      font-size: 13px;
      font-weight: 600;
      border: none;
      border-radius: 6px;
      cursor: pointer;
    }
    .print-btn:hover { background: #1d4ed8; }
    .print-hint {
      font-size: 12px;
      color: #6B7280;
    }
    /* Exactly the printable width (A4 minus the 10mm side margins) so text
       fitted on screen fits identically on paper. */
    .page { background: #fff; padding: 0 1.5mm; width: 190mm; margin: 0 auto; outline: 20px solid #fff; box-shadow: 0 2px 12px 20px rgba(0,0,0,.12); }
  }
  @media print {
    .print-bar { display: none; }
    body { padding: 0; background: #fff; }
    /* A little air inside the printable area so nothing sits on the paper's edge */
    .page { box-shadow: none; outline: none; padding: 0 1.5mm; width: auto; }
  }
</style>
</head>
<body>

<div class="print-bar">
  <button class="print-btn" onclick="window.print()">🖨 Save as PDF / Print</button>
  <span class="print-hint">Choose "Save as PDF" in the print dialog · Layout: A4 Portrait</span>
</div>

<div class="page">

  <!-- Header -->
  <div class="doc-header">
    <div class="doc-title">BACK PAGE</div>
    <div class="doc-right">
      <div class="doc-prod">${esc(production.name || '')}</div>
      <div class="doc-date">${esc(dateStr)}</div>
      <div class="doc-day">${esc(sdLabel)}</div>
      ${callText ? `<div class="doc-call">${esc(callText)}</div>` : ''}
      ${locText  ? `<div class="doc-loc">${esc(locText)}</div>`  : ''}
    </div>
  </div>

  <!-- Crew -->
  ${ftGrid ? `<div class="section-label">CREW</div>${ftGrid}` : ''}

  <!-- Additional Crew -->
  ${addSection}

</div>

<script>
  // Auto-trigger print on load so clicking "Export PDF" in the app
  // immediately opens the save dialog without an extra click.
  // Shrink only the names / positions that don't fit their cell on two lines.
  function fitText() {
    var MIN = 5, STEP = 0.25
    document.querySelectorAll('.fit').forEach(function (el) {
      var cell = el.parentElement
      var cs = getComputedStyle(cell)
      var roomW = cell.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
      var roomH = cell.clientHeight
      el.style.fontSize = ''
      var size = parseFloat(getComputedStyle(el).fontSize) * 0.75   // px → pt
      while ((el.offsetHeight > roomH + 0.5 || el.scrollWidth > roomW + 0.5) && size > MIN) {
        size -= STEP
        el.style.fontSize = size + 'pt'
        el.setAttribute('data-shrunk', size)
      }
    })
  }
  window.addEventListener('load', function () {
    var go = function () { fitText(); window.print() }
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(go); else go()
  })
</script>
</body>
</html>`

  // ── Open in new window and print ──────────────────────────────────────────

  const win = window.open('', '_blank', 'width=1100,height=800')
  if (!win) {
    alert('Pop-up blocked — please allow pop-ups for this site and try again.')
    return
  }
  win.document.write(html)
  win.document.close()
}
