-- Call Sheet Info: shared "copied" marks. One row per production / day / section
-- (crew department or equipment category) holding a snapshot of what was in the
-- section when someone last copied it or downloaded the Excel. The page greys
-- rows matching the snapshot and greens rows added or changed since.
create table if not exists public.call_sheet_info_marks (
  production_id uuid not null references public.production(id) on delete cascade,
  day_id        uuid not null references public.shoot_days(id) on delete cascade,
  section_key   text not null,
  copied_at     timestamptz not null default now(),
  copied_by     uuid default auth.uid(),
  items         jsonb not null default '{}'::jsonb,
  primary key (production_id, day_id, section_key)
);

alter table public.call_sheet_info_marks enable row level security;

drop policy if exists "call_sheet_info_marks_member_all" on public.call_sheet_info_marks;
create policy "call_sheet_info_marks_member_all" on public.call_sheet_info_marks
  for all using (production_id in (select get_my_production_ids()))
  with check (production_id in (select get_my_production_ids()));

drop policy if exists "deny_module_cs_info_marks" on public.call_sheet_info_marks;
create policy "deny_module_cs_info_marks" on public.call_sheet_info_marks
  as restrictive using (member_can_access(production_id, 'fm', 'cs-info'));

do $$ begin
  alter publication supabase_realtime add table public.call_sheet_info_marks;
exception when duplicate_object then null; end $$;

notify pgrst, 'reload schema';
