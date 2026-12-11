// International display form for a phone number as typed on the crew tracker.
//   "07786 624833"      → "+44 7786 624 833"   (UK national → +44)
//   "001 323 555 1234"  → "+1 323 555 1234"    (00 prefix → +)
//   "+1 (323) 555-1234" → "+1 323 555 1234"
//   "+33 6 12 34 56 78" → unchanged (other countries keep their own spacing)
// Anything that isn't recognisably a number ("c/o Production", extensions,
// two numbers in one cell) is returned as typed. A number with no leading 0,
// 00 or + is only given a code when it is unambiguous (44… / 1… with the
// right length); otherwise it is left alone rather than guessed.
export function intlPhone(raw) {
  const typed = String(raw ?? '').replace(/[​-‏‪-‮⁦-⁩]/g, '').trim()
  if (!typed || /[a-z]/i.test(typed) || /[\/;,]/.test(typed)) return typed
  const plus = typed.startsWith('+')
  let d = typed.replace(/\D/g, '')
  if (d.length < 7) return typed

  let intl = null                      // digits including country code
  if (plus) intl = d
  else if (d.startsWith('00')) intl = d.slice(2)
  else if (d.startsWith('0')) intl = '44' + d.slice(1)              // UK national format
  else if (d.startsWith('44') && d.length === 12) intl = d
  else if (d.startsWith('1') && d.length === 11) intl = d
  if (!intl) return typed

  if (intl.startsWith('44')) {
    const n = intl.slice(2).replace(/^0/, '')                       // "+44 (0)7…" → drop the 0
    if (n.length === 10) return `+44 ${n.slice(0, 4)} ${n.slice(4, 7)} ${n.slice(7)}`
    return `+44 ${n}`
  }
  if (intl.startsWith('1') && intl.length === 11) {
    return `+1 ${intl.slice(1, 4)} ${intl.slice(4, 7)} ${intl.slice(7)}`
  }
  // Other countries: keep the typed spacing, just make the prefix a "+"
  if (plus) return typed.replace(/\s+/g, ' ')
  return '+' + typed.replace(/^\s*00\s*/, '').replace(/\s+/g, ' ')
}
