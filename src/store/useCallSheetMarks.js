import { useState, useEffect, useRef } from 'react'
import { supabase } from '../lib/supabase'
import { getCurrentProductionId, onProductionChange } from '../lib/productionContext'

// Shared "copied" marks for the Call Sheet Info page: per day and section, a
// snapshot of the rows that were there when someone last copied / exported.
// marks[dayId][sectionKey] = { at, items: { rowKey: { s: signature, n: label } } }
export function useCallSheetMarks() {
  const [marks, setMarks] = useState({})
  const [error, setError] = useState(null)
  const loadGenRef = useRef(0)

  async function loadAll() {
    const prodId = getCurrentProductionId()
    if (!prodId) return
    const gen = ++loadGenRef.current
    const rows = []
    for (let from = 0; ; from += 1000) {   // paged: reads cap at 1,000 rows
      const { data, error: err } = await supabase.from('call_sheet_info_marks')
        .select('day_id, section_key, copied_at, items')
        .eq('production_id', prodId).order('day_id').order('section_key').range(from, from + 999)
      if (gen !== loadGenRef.current) return
      if (err) { setError(err.message); return }
      rows.push(...data)
      if (data.length < 1000) break
    }
    const next = {}
    for (const r of rows) (next[r.day_id] ??= {})[r.section_key] = { at: r.copied_at, items: r.items ?? {} }
    setError(null)
    setMarks(next)
  }

  useEffect(() => {
    loadAll()
    const unsub = onProductionChange(() => { setMarks({}); loadAll() })
    const ch = supabase
      .channel(`cs_info_marks_${crypto.randomUUID()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'call_sheet_info_marks' }, loadAll)
      .subscribe()
    return () => { unsub(); supabase.removeChannel(ch) }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // sections: [{ key, items }]
  async function markSections(dayId, sections) {
    const prodId = getCurrentProductionId()
    if (!prodId || !dayId || !sections.length) return
    const at = new Date().toISOString()
    setMarks(m => ({ ...m, [dayId]: { ...(m[dayId] ?? {}), ...Object.fromEntries(sections.map(s => [s.key, { at, items: s.items }])) } }))
    const { error: err } = await supabase.from('call_sheet_info_marks').upsert(
      sections.map(s => ({ production_id: prodId, day_id: dayId, section_key: s.key, copied_at: at, items: s.items })),
      { onConflict: 'production_id,day_id,section_key' })
    if (err) { setError(err.message); loadAll() }
  }

  async function clearDay(dayId) {
    const prodId = getCurrentProductionId()
    if (!prodId || !dayId) return
    setMarks(m => { const n = { ...m }; delete n[dayId]; return n })
    const { error: err } = await supabase.from('call_sheet_info_marks').delete().eq('production_id', prodId).eq('day_id', dayId)
    if (err) { setError(err.message); loadAll() }
  }

  return { marks, error, markSections, clearDay }
}
