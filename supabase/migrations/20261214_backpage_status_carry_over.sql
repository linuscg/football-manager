-- Backpage: Status and Exclude carry forward from the previous day unless set.
-- NULL now means "not set on this day → follow the day before".

-- 1. Keep every day that already has Backpage data exactly as it looks today:
--    where someone is off-work / excluded on one such day and has no row on the
--    next one, pin that next day to Work / not excluded.
with touched as (
  select distinct o.production_id, coalesce(d.day_category, 'main') cat, d.id day_id, d.date, d.sort_order
  from backpage_member_overrides o join shoot_days d on d.id = o.day_id
  where d.date is not null
), nxt as (
  select t.*, lead(day_id) over (partition by production_id, cat order by date, sort_order) next_day
  from touched t
)
insert into backpage_member_overrides (production_id, day_id, member_id, status, exclude)
select o.production_id, n.next_day, o.member_id, 'work', false
from backpage_member_overrides o
join nxt n on n.day_id = o.day_id
where n.next_day is not null
  and (o.status <> 'work' or o.exclude)
  and not exists (select 1 from backpage_member_overrides x
                  where x.day_id = n.next_day and x.member_id = o.member_id);

-- 2. Allow "not set".
alter table backpage_member_overrides alter column status  drop not null, alter column status  drop default;
alter table backpage_member_overrides alter column exclude drop not null, alter column exclude drop default;

notify pgrst, 'reload schema';
