-- Catering days read from the crew tracker sheet for full-time crew.
-- { "from": "YYYY-MM-DD", "to": "YYYY-MM-DD", "days": ["YYYY-MM-DD", ...] }
-- from/to = the span of day columns on the sheet; days = the dates marked X.
-- Written by the crew-sheet-sync edge function; null = the sheet says nothing.
alter table resources add column if not exists sheet_catering jsonb;
notify pgrst, 'reload schema';
