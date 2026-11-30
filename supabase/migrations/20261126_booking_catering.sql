-- Crew sheet day marks: "X" = working + catering, "O" = working, no catering.
-- The sync stores the difference here; Catering / Catering Numbers skip
-- bookings with catering = false. App-painted days default to catered.
-- One transaction, so the pause column never exists with Next Stop unpaused.
begin;
alter table resource_bookings add column if not exists catering boolean not null default true;

-- Pause switch for the crew-sheet auto-sync (pg_cron sweep). Turned off while
-- a new sync behaviour is reviewed with a dry run, then switched back on.
alter table production add column if not exists crew_sheet_autosync boolean not null default true;
update production set crew_sheet_autosync = false where name = 'Next Stop' and crew_sheet_url is not null;
commit;
notify pgrst, 'reload schema';
