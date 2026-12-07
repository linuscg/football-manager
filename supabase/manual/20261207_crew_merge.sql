-- Next Stop crew tidy-up, 7 Dec 2026 (one-off, runs as a single transaction).
--  1. Merge duplicate people: bookings move to the kept row, then the copy goes.
--  2. Remove the "CAST" heading that was read as a person.
--  3. Cast → Cast tab.   4. Finished crew → Finished tab.
do $$
declare
  pairs text[][] := array[
    -- keep, remove
    ['0ce410af-374c-4674-8915-2d7aa172b455','85b4919d-d8eb-4191-834c-b97e2cc99d65'],  -- Alex Mosley      <- Alex Mosely
    ['0ce410af-374c-4674-8915-2d7aa172b455','ebf033eb-3d17-46e2-9c30-78efb348f89d'],  -- Alex Mosley      <- Alex M???
    ['1b74d1c7-088d-4a41-8813-46662a714036','22503ef4-d507-4412-bb03-16d153281ae7'],  -- Alexandra McKeown Mann <- Alexandra
    ['d6212ed9-380a-4689-ac91-87f9301ca77f','297d7cda-7d0d-453d-9951-9daf61cee247'],  -- Alfie Sankey Green <- Alfie Sankey
    ['9f27b19c-b29f-4cae-8a0a-d58031fc071a','9b694e81-81bb-43a0-81bd-724c2f1fc0ff'],  -- André Layne      <- Andre Layne
    ['9f27b19c-b29f-4cae-8a0a-d58031fc071a','6ce7f3cb-c3d4-4887-ab7f-4f48ced8b13f'],  -- André Layne      <- Andre
    ['28c99908-2244-4fb6-a74f-ef2d8baed180','828020a2-0cdd-480d-9fdc-55914698b44a'],  -- Emmanuel Neagu   <- Emmanuel
    ['142be0ff-7a9c-4151-b031-72083437ce91','9df2712c-f8ba-47f9-b5e9-6402ffa2fcf6'],  -- Flora Batterham  <- Flora Batterman
    ['b003759d-20e0-44e9-9e62-b6e6b3653e47','32903b3f-d13d-49ab-a626-ac142d81cf09'],  -- Toby Robson      <- Toby Robinson
    -- Hav / Lotty: the older row holds the history, so it is kept and renamed
    ['77d5e1e9-2cf6-4e5b-b31c-ca4b31d2fb9d','9dcc3f5b-a643-438a-8ec5-12db8c989ebe'],  -- Hav Buckles      <- Havva Buckles
    ['c2b96836-1b4a-4a90-8fac-0e3e146391bf','6b8c04a5-2859-4767-9e5f-c4f6cd71ab98']   -- Lotty Sana       <- Lotty Sanna
  ];
  i int; k uuid; x uuid;
begin
  for i in 1..array_length(pairs, 1) loop
    k := pairs[i][1]::uuid; x := pairs[i][2]::uuid;
    update resource_bookings b set resource_id = k
      where b.resource_id = x
        and not exists (select 1 from resource_bookings o where o.resource_id = k and o.booking_date = b.booking_date);
    delete from resources where id = x and production_id = '29e3d909-e559-4249-b266-90271a89d972';
  end loop;
  update resources set name = 'Havva Buckles', sheet_synced = true where id = '77d5e1e9-2cf6-4e5b-b31c-ca4b31d2fb9d';
  update resources set name = 'Lotty Sanna', department = 'SET DEC', sheet_synced = true where id = 'c2b96836-1b4a-4a90-8fac-0e3e146391bf';

  -- the CAST heading that was read as a person
  delete from resources where id = '78f60d83-490d-4c48-9235-57e8c2d7eb5f';

  -- cast → Cast tab
  update resources set crew_class = 'cast', is_vendor_crew = false, department = 'CAST' where id in (
    'f39688da-03e7-4e2b-8dd1-7a7eb683c1f5','6eb42697-6a1a-47f7-bf59-505f715920b7','4c3c742d-3ec8-4294-9a2d-181226a84940',
    '3df9538d-33a9-4b7e-ac63-5cc15aba6650','d2aecbbc-668f-4a06-be2d-671b2d0cb13f','d14762a0-2672-434e-8bc2-da4530ed29d6',
    'f05b6964-6986-4d97-ae46-df617ad7a28b','f90f5d92-b1f2-4a0f-9f18-386d122d5a72');

  -- finished crew → Finished tab
  update resources set crew_class = 'finished', is_vendor_crew = false where id in (
    '6def1827-5ee1-4688-b7fb-81ea4cc88c19','aef4bceb-cfb5-498b-9d9b-c5d9ad888bf8','29237622-c295-4f6d-a98b-28de4088d89c');
end $$;
