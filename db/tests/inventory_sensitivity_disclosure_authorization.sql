-- db/tests/inventory_sensitivity_disclosure_authorization.sql
--
-- THE AUTHORIZATION PROOF for migration 0071 — an asset's own sharing level decides whether it can
-- contribute to what a non-owner is told about "What the estate holds".
--
-- ★ WHAT WAS FOUND, 2026-12-01. `get_estate_discovery` grouped and summed EVERY non-archived asset for
--   any viewer holding an `estate_inventory` grant. `estate_assets.sensitivity` was stored, defaulted to
--   `sealed`, shown to the owner as the item's sharing level — and read by nothing. A Sealed item
--   therefore put its category, its count and its value into a beneficiary's summary.
--
-- ★ THE RULE. A non-owner's projection is built ONLY from assets `document_grantable(<their grant's
--   role>, <the asset's sensitivity>)` allows — the estate's one existing ceiling, the same one a
--   document meets. Sealed: nobody but the owner. Restricted: a professional delegate, never a
--   beneficiary. An ineligible asset contributes NO category, NO count and NO value. The owner's own
--   view is unchanged. No per-item grant exists or is introduced.
--
-- ★ THE AMOUNTS ARE CHOSEN SO A LEAK WOULD BE UNMISTAKABLE.
--     Estate S (the pilot's shape): a Low savings account and a Sealed collectible in DIFFERENT
--       categories — a leak shows as a second category.
--     Estate T: a Low savings account of $8,000 and a Sealed chequing account of $7,000 in the SAME
--       category. $8,000 is in the $0–10k bracket; the $15,000 sum is in $10k–50k. A leak shows as the
--       count going 1 → 2 AND as the bracket moving. T also holds a Restricted home in a third category.
--
-- ★ EVERY ABSENCE IS PAIRED WITH A PRESENCE. The harness first proves the sealed rows exist and that
--   the owner is told about them, then that reclassifying one makes it appear — so "absent" below can
--   only mean "withheld". Exit contract: raises on the first failure.

\set ON_ERROR_STOP on

create schema if not exists harness_is;

insert into auth.users (id) values
  ('15151515-0001-4001-8001-151515151501'),   -- OWN — owner of S, T and Z
  ('15151515-0002-4002-8002-151515151502'),   -- BEN — beneficiary of all three
  ('15151515-0003-4003-8003-151515151503')    -- PRO — professional delegate of T
on conflict do nothing;
insert into public.estates (id, owner_id) values
  ('15151515-5555-4555-8555-151515151555', '15151515-0001-4001-8001-151515151501'),  -- S
  ('15151515-7777-4777-8777-151515151577', '15151515-0001-4001-8001-151515151501'),  -- T
  ('15151515-2222-4222-8222-151515151522', '15151515-0001-4001-8001-151515151501')   -- Z (every asset sealed)
on conflict do nothing;
insert into public.estate_memberships (estate_id, user_id, role, status) values
  ('15151515-5555-4555-8555-151515151555', '15151515-0002-4002-8002-151515151502', 'beneficiary', 'approved'),
  ('15151515-7777-4777-8777-151515151577', '15151515-0002-4002-8002-151515151502', 'beneficiary', 'approved'),
  ('15151515-2222-4222-8222-151515151522', '15151515-0002-4002-8002-151515151502', 'beneficiary', 'approved'),
  ('15151515-7777-4777-8777-151515151577', '15151515-0003-4003-8003-151515151503', 'professional_delegate', 'approved')
on conflict do nothing;

-- Assets through the REAL door, as the owner, each with an explicit sharing level.
do $$
declare
  S uuid := '15151515-5555-4555-8555-151515151555';
  T uuid := '15151515-7777-4777-8777-151515151577';
  Z uuid := '15151515-2222-4222-8222-151515151522';
begin
  perform set_config('request.jwt.claim.sub', '15151515-0001-4001-8001-151515151501', true);
  perform public.create_estate_asset(S, 'savingsAccount',   'IS Shared Savings',   'low',        null, null, null, null, null, 123400);
  perform public.create_estate_asset(S, 'collectible',      'IS Private Coins',    'sealed',     null, null, null, null, null, 25700);
  perform public.create_estate_asset(T, 'savingsAccount',   'IS Open Savings',     'low',        null, null, null, null, null, 800000);
  perform public.create_estate_asset(T, 'chequingAccount',  'IS Sealed Chequing',  'sealed',     null, null, null, null, null, 700000);
  perform public.create_estate_asset(T, 'primaryResidence', 'IS Restricted Home',  'restricted', null, null, null, null, null, 74500000);
  perform public.create_estate_asset(Z, 'savingsAccount',   'IS Only Sealed',      'sealed',     null, null, null, null, null, 345600);
end $$;

create or replace function harness_is.disco(p_uid uuid, p_estate uuid) returns jsonb language plpgsql as $$
declare v jsonb;
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
  perform set_config('request.jwt.claims', '{}', true);
  set local role authenticated;
  select public.get_estate_discovery(p_estate) into v;
  reset role;
  return v;
end $$;

/** The rows the owner's own asset list reads: a plain select under RLS, as that user. */
create or replace function harness_is.visible_rows(p_uid uuid, p_estate uuid) returns int language plpgsql as $$
declare n int;
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
  set local role authenticated;
  select count(*) into n from public.estate_assets where estate_id = p_estate;
  reset role;
  return n;
end $$;

/** Grant "What the estate holds" through the REAL door, as the owner. Replaces a prior grant. */
create or replace function harness_is.grant(p_estate uuid, p_uid uuid, p_role text, p_tier text) returns text language plpgsql as $$
begin
  delete from public.access_grants where estate_id = p_estate and grantee_user_id = p_uid and category = 'estate_inventory';
  return harness.attempt('15151515-0001-4001-8001-151515151501',
    format('select public.create_asset_grant(%L::uuid, %L::uuid, %L, %L, %L, %L)',
           p_estate, p_uid, p_role, 'estate_inventory', p_tier, 'immediately'));
end $$;

create or replace function harness_is.cat(p_payload jsonb, p_category text) returns jsonb language sql as $$
  select x from jsonb_array_elements(coalesce(p_payload->'categories', '[]'::jsonb)) x where x->>'category' = p_category;
$$;

create or replace function harness_is.expect(p_label text, p_ok boolean, p_detail text default null) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'FAIL [%]%', p_label, coalesce(' — ' || p_detail, ''); end if;
  raise notice '  ok   %', p_label;
end $$;

-- =================================================================================================
-- 0 · the instrument can see what it will later assert is absent
-- =================================================================================================
do $$
declare
  OWN uuid := '15151515-0001-4001-8001-151515151501';
  BEN uuid := '15151515-0002-4002-8002-151515151502';
  S uuid := '15151515-5555-4555-8555-151515151555';
  T uuid := '15151515-7777-4777-8777-151515151577';
  d jsonb;
begin
  raise notice '0 · positive controls';
  perform harness_is.expect('the fixture holds the sharing levels it names (2 sealed + 1 restricted + 2 low across S and T)',
    (select count(*) from public.estate_assets where estate_id in (S, T) and sensitivity = 'sealed') = 2
    and (select count(*) from public.estate_assets where estate_id in (S, T) and sensitivity = 'restricted') = 1
    and (select count(*) from public.estate_assets where estate_id in (S, T) and sensitivity = 'low') = 2);
  perform harness_is.expect('S spans two categories; T puts the open and the sealed account in ONE',
    (select count(distinct category) from public.estate_assets where estate_id = S) = 2
    and (select count(*) from public.estate_assets where estate_id = T and category = 'bankAccount') = 2);
  perform harness_is.expect('including the sealed account WOULD move T''s bracket ($8,000 vs $15,000)',
    public.asset_bracket_low(800000) = 0 and public.asset_bracket_high(800000) = 1000000
    and public.asset_bracket_low(1500000) = 1000000 and public.asset_bracket_high(1500000) = 5000000,
    'bracket ladder changed — the fixture arithmetic no longer demonstrates anything');
  perform harness_is.expect('the ceiling this rule borrows is the deployed one',
    public.document_grantable('beneficiary', 'low') and not public.document_grantable('beneficiary', 'sealed')
    and not public.document_grantable('beneficiary', 'restricted')
    and public.document_grantable('professional_delegate', 'restricted')
    and not public.document_grantable('professional_delegate', 'sealed'));
  d := harness_is.disco(BEN, S);
  perform harness_is.expect('before any grant the beneficiary is told nothing about S''s inventory',
    d->>'inventory_tier' = 'hidden' and not (d ? 'categories'), d::text);
end $$;

-- =================================================================================================
-- 1 · the owner still sees every item, sealed or not
-- =================================================================================================
do $$
declare
  OWN uuid := '15151515-0001-4001-8001-151515151501';
  S uuid := '15151515-5555-4555-8555-151515151555';
  T uuid := '15151515-7777-4777-8777-151515151577';
  d jsonb;
begin
  raise notice '1 · owner';
  perform harness_is.expect('the owner''s own list reads both S rows and all three T rows',
    harness_is.visible_rows(OWN, S) = 2 and harness_is.visible_rows(OWN, T) = 3);
  d := harness_is.disco(OWN, S);
  perform harness_is.expect('owner discovery of S: two categories, two items, both labels, both exact values',
    jsonb_array_length(d->'categories') = 2 and jsonb_array_length(d->'items') = 2
    and d::text like '%IS Shared Savings%' and d::text like '%IS Private Coins%'
    and (select count(*) from jsonb_array_elements(d->'items') x where (x->>'value_cents')::bigint in (123400, 25700)) = 2, d::text);
  d := harness_is.disco(OWN, T);
  perform harness_is.expect('owner discovery of T: the bank category counts BOTH accounts and totals $15,000',
    (harness_is.cat(d, 'bankAccount')->>'item_count')::int = 2
    and (harness_is.cat(d, 'bankAccount')->>'total_cents')::bigint = 1500000
    and jsonb_array_length(d->'items') = 3, d::text);
end $$;

-- =================================================================================================
-- 2 · estate S — "Category totals": the savings category, and nothing of the sealed collectible
-- =================================================================================================
do $$
declare
  BEN uuid := '15151515-0002-4002-8002-151515151502';
  S uuid := '15151515-5555-4555-8555-151515151555';
  d jsonb; c jsonb; v text;
begin
  raise notice '2 · estate S — beneficiary, Category totals (category_summary)';
  v := harness_is.grant(S, BEN, 'beneficiary', 'category_summary');
  perform harness_is.expect('the real door grants Category totals on the inventory to the beneficiary', v = 'OK', v);
  d := harness_is.disco(BEN, S);
  raise notice '  TRACE S category_summary beneficiary: %', jsonb_build_object('inventory_tier', d->'inventory_tier', 'categories', d->'categories', 'items', d->'items');
  c := harness_is.cat(d, 'bankAccount');
  perform harness_is.expect('the eligible savings category is disclosed: one item, the $0–10k bracket, no exact total',
    d->>'inventory_tier' = 'category_summary' and (c->>'item_count')::int = 1
    and (c->>'range_low_cents')::bigint = 0 and (c->>'range_high_cents')::bigint = 1000000
    and c->'total_cents' = 'null'::jsonb, d::text);
  perform harness_is.expect('★ the Sealed collectible contributes NO category — exactly one category is returned',
    jsonb_array_length(d->'categories') = 1 and harness_is.cat(d, 'physicalValuable') is null, (d->'categories')::text);
  perform harness_is.expect('no item rows, no item names and no exact values anywhere in the payload',
    d->'items' = '[]'::jsonb and d::text not like '%IS Shared Savings%' and d::text not like '%IS Private Coins%'
    and d::text not like '%123400%' and d::text not like '%25700%', d::text);
  perform harness_is.expect('the beneficiary''s own table read returns no asset rows (owner-only policy unchanged)',
    harness_is.visible_rows(BEN, S) = 0);

  v := harness_is.grant(S, BEN, 'beneficiary', 'range_only');
  d := harness_is.disco(BEN, S);
  perform harness_is.expect('"Categories only" names the savings category alone, with no count and no bracket',
    v = 'OK' and jsonb_array_length(d->'categories') = 1 and harness_is.cat(d, 'bankAccount') is not null
    and harness_is.cat(d, 'bankAccount')->'item_count' = 'null'::jsonb
    and harness_is.cat(d, 'bankAccount')->'range_low_cents' = 'null'::jsonb, (d->'categories')::text);
end $$;

-- =================================================================================================
-- 3 · estate T — same category: the sealed account moves neither the count nor the bracket
-- =================================================================================================
do $$
declare
  OWN uuid := '15151515-0001-4001-8001-151515151501';
  BEN uuid := '15151515-0002-4002-8002-151515151502';
  T uuid := '15151515-7777-4777-8777-151515151577';
  d jsonb; c jsonb; v text; v_sealed uuid; v_open uuid; g0 jsonb; g1 jsonb;
begin
  raise notice '3 · estate T — beneficiary, Category totals, two accounts in one category';
  v := harness_is.grant(T, BEN, 'beneficiary', 'category_summary');
  perform harness_is.expect('the real door grants Category totals on T', v = 'OK', v);
  d := harness_is.disco(BEN, T);
  raise notice '  TRACE T category_summary beneficiary: %', jsonb_build_object('inventory_tier', d->'inventory_tier', 'categories', d->'categories', 'items', d->'items');
  c := harness_is.cat(d, 'bankAccount');
  perform harness_is.expect('★ the bank category counts ONE account, not two',
    (c->>'item_count')::int = 1, c::text);
  perform harness_is.expect('★ the bracket is the open account''s ($0–10k), not the bracket of the $15,000 sum ($10k–50k)',
    (c->>'range_low_cents')::bigint = 0 and (c->>'range_high_cents')::bigint = 1000000, c::text);
  perform harness_is.expect('★ the Restricted home contributes no category for a beneficiary',
    jsonb_array_length(d->'categories') = 1 and harness_is.cat(d, 'realEstate') is null, (d->'categories')::text);
  perform harness_is.expect('no item rows, names or exact values',
    d->'items' = '[]'::jsonb and d::text not like '%IS %' and d::text not like '%800000%'
    and d::text not like '%700000%' and d::text not like '%1500000%' and d::text not like '%74500000%', d::text);

  -- ★ THE FILTER IS WHAT WITHHOLDS IT: reclassify the sealed account and it appears; seal it again and it goes.
  select id into v_sealed from public.estate_assets where estate_id = T and label = 'IS Sealed Chequing';
  v := harness.attempt(OWN, format('select public.update_estate_asset(%L::uuid, p_sensitivity => %L)', v_sealed, 'low'));
  d := harness_is.disco(BEN, T);
  c := harness_is.cat(d, 'bankAccount');
  perform harness_is.expect('once the owner makes that account shareable it counts (2) and the bracket moves ($10k–50k)',
    v = 'OK' and (c->>'item_count')::int = 2
    and (c->>'range_low_cents')::bigint = 1000000 and (c->>'range_high_cents')::bigint = 5000000, c::text);
  v := harness.attempt(OWN, format('select public.update_estate_asset(%L::uuid, p_sensitivity => %L)', v_sealed, 'sealed'));
  d := harness_is.disco(BEN, T);
  c := harness_is.cat(d, 'bankAccount');
  perform harness_is.expect('sealing it again withdraws it at once (1, $0–10k) — no grant was touched',
    v = 'OK' and (c->>'item_count')::int = 1
    and (c->>'range_low_cents')::bigint = 0 and (c->>'range_high_cents')::bigint = 1000000, c::text);

  -- ★ THE NAMED CASE: an item the beneficiary CAN SEE is sealed by the owner. The whole grant row is
  --   compared before and after, so "removed" cannot be explained by anything done to the grant.
  select id into v_open from public.estate_assets where estate_id = T and label = 'IS Open Savings';
  select to_jsonb(g) into g0 from public.access_grants g
   where g.estate_id = T and g.grantee_user_id = BEN and g.category = 'estate_inventory' and g.status = 'active';
  perform harness_is.expect('precondition: the open account is what the beneficiary currently sees, under one active grant',
    g0 is not null and (harness_is.cat(harness_is.disco(BEN, T), 'bankAccount')->>'item_count')::int = 1);
  v := harness.attempt(OWN, format('select public.update_estate_asset(%L::uuid, p_sensitivity => %L)', v_open, 'sealed'));
  d := harness_is.disco(BEN, T);
  select to_jsonb(g) into g1 from public.access_grants g
   where g.estate_id = T and g.grantee_user_id = BEN and g.category = 'estate_inventory' and g.status = 'active';
  perform harness_is.expect('★ sealing a VISIBLE item removes it on the next read: no category, count or bracket is left',
    v = 'OK' and d->>'inventory_tier' = 'category_summary' and d->'categories' = '[]'::jsonb and d->'items' = '[]'::jsonb, d::text);
  perform harness_is.expect('★ the grant row is identical before and after — same id, tier, status and timestamps',
    g1 = g0, format('before %s after %s', g0, g1));
  v := harness.attempt(OWN, format('select public.update_estate_asset(%L::uuid, p_sensitivity => %L)', v_open, 'low'));
  perform harness_is.expect('the fixture is put back: the open account is visible again for the sections below',
    v = 'OK' and (harness_is.cat(harness_is.disco(BEN, T), 'bankAccount')->>'item_count')::int = 1);
end $$;

-- =================================================================================================
-- 4 · the same ceiling for a professional delegate: Restricted yes, Sealed never
-- =================================================================================================
do $$
declare
  PRO uuid := '15151515-0003-4003-8003-151515151503';
  T uuid := '15151515-7777-4777-8777-151515151577';
  d jsonb; c jsonb; v text;
begin
  raise notice '4 · estate T — professional delegate, full_detail';
  v := harness_is.grant(T, PRO, 'professional_delegate', 'full_detail');
  perform harness_is.expect('the real door grants full detail on the inventory to the professional', v = 'OK', v);
  d := harness_is.disco(PRO, T);
  c := harness_is.cat(d, 'bankAccount');
  perform harness_is.expect('the professional sees the open account exactly ($8,000, one item)',
    (c->>'item_count')::int = 1 and (c->>'total_cents')::bigint = 800000, c::text);
  perform harness_is.expect('the professional sees the Restricted home (the positive half of the ceiling)',
    harness_is.cat(d, 'realEstate') is not null and d::text like '%IS Restricted Home%', d::text);
  perform harness_is.expect('★ the Sealed account reaches the professional in no form — no row, no name, no value, no sum',
    jsonb_array_length(d->'items') = 2 and d::text not like '%IS Sealed Chequing%'
    and d::text not like '%700000%' and d::text not like '%1500000%', d::text);
end $$;

-- =================================================================================================
-- 5 · an estate whose every asset is sealed tells a granted beneficiary nothing
-- =================================================================================================
do $$
declare
  BEN uuid := '15151515-0002-4002-8002-151515151502';
  Z uuid := '15151515-2222-4222-8222-151515151522';
  d jsonb; v text;
begin
  raise notice '5 · estate Z — every asset sealed';
  v := harness_is.grant(Z, BEN, 'beneficiary', 'category_summary');
  d := harness_is.disco(BEN, Z);
  perform harness_is.expect('the grant resolves and the projection is empty: no category, no count, no bracket, no item',
    v = 'OK' and d->>'inventory_tier' = 'category_summary'
    and d->'categories' = '[]'::jsonb and d->'items' = '[]'::jsonb and d::text not like '%345600%', d::text);
end $$;

-- =================================================================================================
-- 6 · fixture integrity — everything this suite created is removed
-- =================================================================================================
do $$
declare n int;
begin
  raise notice '6 · fixture integrity';
  delete from public.access_grants where estate_id::text like '15151515-%';
  delete from public.estate_assets where estate_id::text like '15151515-%';
  delete from public.estate_memberships where estate_id::text like '15151515-%';
  delete from public.audit_logs where actor_id::text like '15151515-%' or estate_id::text like '15151515-%';
  delete from public.estates where id::text like '15151515-%';
  delete from auth.users where id::text like '15151515-%';
  select count(*) into n from public.estates where id::text like '15151515-%';
  if n <> 0 then raise exception 'FAIL: fixture rows remain'; end if;
  raise notice '  ok   every row this suite created has been removed';
  raise notice 'ALL INVENTORY SENSITIVITY ASSERTIONS PASSED';
end $$;

drop schema harness_is cascade;
