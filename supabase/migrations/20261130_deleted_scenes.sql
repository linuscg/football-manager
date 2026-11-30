-- Deleted scenes are kept, not destroyed: a scene removed from the schedule
-- (by hand or by a schedule import) gets deleted_at set and drops out of every
-- view, along with the Additional Info rows tied to it. The Schedule's
-- "Deleted scenes" section lists them and can restore or permanently remove.
-- deleted_from records where the scene sat ("Day 19 · 2027-01-25").
alter table scenes     add column if not exists deleted_at   timestamptz;
alter table scenes     add column if not exists deleted_from text;
alter table day_extras add column if not exists deleted_at   timestamptz;
create index if not exists scenes_deleted_idx on scenes (day_id) where deleted_at is not null;
notify pgrst, 'reload schema';
