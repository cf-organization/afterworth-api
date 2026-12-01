-- 0071_20261201_inventory_sharing_level_disclosure.sql
-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- INVENTORY SHARING LEVEL — an asset the owner marked Sealed is in nobody else's view of the estate.
--
-- ★ WHAT WAS FOUND, 2026-12-01 (nonprod pilot, synthetic data only; reproduced on a local database).
--
--   `get_estate_discovery` grouped and summed EVERY non-archived row of `estate_assets` for any viewer
--   holding an `estate_inventory` grant. `estate_assets.sensitivity` — chosen by the owner on the asset
--   form, defaulting to `sealed`, labelled as the item's sharing level — was read by no reader. A Sealed
--   item therefore put its category, its count and its value into a beneficiary's "Category totals".
--
--   No disclosure through the app is known: until this change the API route refused every
--   `estate_inventory` grant before the database was asked (the route's category list omitted it), so
--   no such grant could be created from a device. The route fix that ships beside this migration makes
--   the grant creatable. ★ APPLY THIS MIGRATION TO A DATABASE BEFORE THAT ROUTE SERVES IT — the route
--   without the migration is what turns the latent defect into a disclosure.
--
-- ★ THE RULE. A non-owner's inventory projection is built only from assets that
--   `document_grantable(<the role on their inventory grant>, <the asset's sensitivity>)` allows — the
--   estate's one existing ceiling (migration 0002), the one a document already meets:
--        sealed      → the owner only.
--        restricted  → a professional delegate; never a beneficiary.
--        low / medium / high → a beneficiary or a professional delegate.
--        anything else, or an unknown role → nobody.
--   An ineligible asset contributes NO category, NO count and NO value, at every tier. A category made
--   only of such assets is not returned. The filter runs before the grouping, so no aggregate can
--   republish what the row filter withheld.
--
-- ★ WHAT DOES NOT CHANGE. The owner's view (every non-archived asset, exactly as before). The tier
--   ladder and its ceilings. The grant model: one `estate_inventory` grant per person per estate — no
--   per-item grant exists and none is added. The bracket thresholds. Every connector (aggregator) path
--   in this function: `connected_categories`, `connected_institutions` and `connected_total` are 0066's,
--   untouched. The response shape, the signature and the grants.
--
-- ★ WHO SEES LESS. Any non-owner holding an inventory grant on an estate with Sealed assets (and a
--   beneficiary on one with Restricted assets). Because `sealed` is the default for a new asset, an
--   owner who never chose a sharing level has, after this migration, shared none of their manual items:
--   that is the meaning the form already gave the word, and it is a visible change for any existing
--   professional-delegate grant.
--
-- ★ MUTATION SURFACE. ONE FUNCTION BODY REPLACED (get_estate_discovery — 0066's body plus one role
--   lookup and one predicate in each of the two `estate_assets` reads). Two grant/revoke statements,
--   restated. No table, column, index, constraint, policy or DML.
--
-- ★ LANDS AFTER 0066. It re-creates 0066's body and calls 0066's helpers; the guard below refuses to
--   run without them. It does not depend on 0067–0070 and neither reads nor changes anything they touch.
-- ════════════════════════════════════════════════════════════════════════════════════════════════

do $guard$
declare v_missing text;
begin
  select string_agg(need.fn || ' (' || need.migration || ')', ', ' order by need.fn) into v_missing
    from (values ('effective_balance_tier',    '0066'),
                 ('connector_disclosure_tier', '0066'),
                 ('inventory_disclosure_tier', '0049'),
                 ('document_grantable',        '0002')) as need(fn, migration)
   where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                      where n.nspname = 'public' and p.proname = need.fn);
  if v_missing is not null then
    raise exception '0071_prerequisite_missing: % must exist before 0071. Nothing has been changed.', v_missing
      using errcode = 'P0001';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'estate_assets' and column_name = 'sensitivity') then
    raise exception '0071_prerequisite_missing: public.estate_assets.sensitivity (0048) must exist before 0071. Nothing has been changed.'
      using errcode = 'P0001';
  end if;
end
$guard$;

-- ─────────────────────────────────────────────────────────────────────────────────────────────────
-- get_estate_discovery(p_estate) -> jsonb — THE PROJECTION (0066's body + the sharing-level filter)
-- ─────────────────────────────────────────────────────────────────────────────────────────────────
create or replace function public.get_estate_discovery(p_estate uuid)
 returns jsonb
 language plpgsql
 stable
 security definer
 set search_path to 'public'
as $function$
declare
  v_uid        uuid := auth.uid();
  v_tier       text;
  v_inv_role   text;
  v_is_owner   boolean;
  v_member     boolean;
  v_categories jsonb;
  v_items      jsonb;
  v_docs       int;
  v_bal        text;
  v_inst       text;
  v_det        text;
  v_tot_gate   text;
  v_aal2       boolean;
  v_exact      boolean;
  v_det_shows  boolean;
  v_groups     jsonb := null;
  v_conn       jsonb := null;
  v_total      jsonb := null;
begin
  if v_uid is null then
    return jsonb_build_object('authorized', false);
  end if;

  v_is_owner := public.is_estate_owner(p_estate);
  v_member   := public.is_estate_member(p_estate);
  v_tier     := public.inventory_disclosure_tier(p_estate, v_uid);

  -- ★ THE ROLE THE INVENTORY WAS GRANTED UNDER (0071) — what each asset's sharing level is weighed
  --   against. Read only once `inventory_disclosure_tier` has already resolved this viewer's active,
  --   released, within-ceiling grant; the unique index allows one active grant per (estate, grantee,
  --   category), so this is that same row. It stays NULL for the owner and for a viewer with no tier,
  --   and `document_grantable(NULL, …)` is never true: an unknown role sees no asset.
  if not v_is_owner and v_tier <> 'hidden' then
    select g.grantee_role into v_inv_role
      from public.access_grants g
     where g.estate_id = p_estate
       and g.grantee_user_id = v_uid
       and g.category = 'estate_inventory'
       and g.status = 'active'
     limit 1;
  end if;

  -- ── connector tiers, resolved for THIS estate only ─────────────────────────────────────────────
  if v_is_owner then
    v_bal := 'full_detail'; v_inst := 'full_detail'; v_det := 'full_detail'; v_tot_gate := 'full_detail';
  else
    -- ★ THE SAME EFFECTIVE TIER THE TOTAL READER USES (exact degrades to the bracket without aal2).
    v_bal      := public.effective_balance_tier(p_estate, v_uid);
    v_inst     := public.connector_disclosure_tier(p_estate, v_uid, 'institution_names');
    v_det      := public.connector_disclosure_tier(p_estate, v_uid, 'linked_account_details');
    v_tot_gate := public.connector_disclosure_tier(p_estate, v_uid, 'total_asset_value');  -- gate only
  end if;
  -- ★ ACCOUNT DETAILS DISCLOSE AT limited_detail / full_detail ONLY — the threshold list_estate_assets uses.
  v_det_shows := v_det in ('limited_detail', 'full_detail');

  -- ★ aal2 satisfies an authentication requirement; it never creates a grant. The owner's exact view
  --   degrades to the category bracket without a current aal2 session — it never raises.
  v_aal2 := public.aal2_is_current();
  if v_is_owner and not v_aal2 then
    v_bal := 'category_summary';
  end if;
  v_exact := v_bal in ('limited_detail', 'full_detail');

  -- ★ THE GATE: a grant on THIS estate alone is sufficient; nothing elsewhere is.
  if not v_is_owner and not v_member and v_tier = 'hidden'
     and v_bal = 'hidden' and v_inst = 'hidden' and not v_det_shows and v_tot_gate = 'hidden' then
    return jsonb_build_object('authorized', false);
  end if;

  -- ── connected categories (the ONLY place a non-owner sees a connector amount) ───────────────────
  if v_bal <> 'hidden' then
    select coalesce(jsonb_agg(jsonb_build_object(
             'asset_group',      g.asset_group,
             'total_cents',      case when v_exact then g.sum_cents end,
             'range_low_cents',  case when v_bal = 'category_summary'
                                      then public.asset_bracket_low(g.sum_cents) end,
             'range_high_cents', case when v_bal = 'category_summary'
                                      then public.asset_bracket_high(g.sum_cents) end
           ) order by g.asset_group), '[]'::jsonb) into v_groups
      from (select n.asset_group, coalesce(sum(n.balance_cents), 0)::bigint as sum_cents
              from public.normalized_assets n
             where n.estate_id = p_estate
             group by n.asset_group) g;
  end if;

  -- ── connected institutions (rows exist only because a descriptive grant or an exact tier says so)
  if v_exact or v_inst <> 'hidden' or v_det_shows then
    select coalesce(jsonb_agg(jsonb_build_object(
             'id',                n.id,
             'asset_group',       n.asset_group,
             'currency',          n.currency,
             'last_sync_status',  n.last_sync_status,
             'institution',       case when v_inst <> 'hidden' then n.institution_name end,
             'masked_identifier', case when v_det_shows then n.masked_identifier end,
             'balance_cents',     case when v_exact then n.balance_cents end,
             -- ★ COMPATIBILITY KEYS, ALWAYS NULL. The pilot client installed before this migration
             --   REQUIRES these two keys on a row (its decoder refuses the whole payload without them)
             --   and renders nothing for a null. They carry no figure and will be dropped once that
             --   client is retired.
             'range_low_cents',   null,
             'range_high_cents',  null
           ) order by n.institution_name nulls last, n.id), '[]'::jsonb) into v_conn
      from public.normalized_assets n
     where n.estate_id = p_estate;
  end if;

  -- ── estate total — the reader's row, verbatim; its suppression rule is its own ─────────────────
  begin
    select jsonb_build_object(
             'total_cents',             w.total_cents,
             'range_low_cents',         w.range_low_cents,
             'range_high_cents',        w.range_high_cents,
             'resolved_tier',           w.resolved_tier,
             'currency',                w.currency,
             'suppressed_by_breakdown', w.suppressed_by_breakdown
           ) into v_total
      from public.get_estate_net_worth(p_estate) w
     limit 1;
  exception
    when insufficient_privilege then   -- the reader's aal2 refusal, and ONLY that
      v_total := null;
  end;

  select count(*) into v_docs
    from public.documents d
   where d.estate_id = p_estate
     and (v_is_owner or public.can_access_document(d.id));

  if v_tier = 'hidden' then
    -- ★ ABSENT, NOT NULL, for an undisclosed connector key — appended conditionally, never by
    --   stripping nulls globally, which would also erase the nested nulls the client relies on.
    return jsonb_build_object(
      'authorized', true,
      'is_owner', v_is_owner,
      'inventory_tier', 'hidden',
      'release_state', public.estate_release_state(p_estate),
      'document_count', v_docs,
      'connected_total', v_total
    )
    || case when v_groups is null then '{}'::jsonb else jsonb_build_object('connected_categories', v_groups) end
    || case when v_conn   is null then '{}'::jsonb else jsonb_build_object('connected_institutions', v_conn) end;
  end if;

  -- ── inventory categories ───────────────────────────────────────────────────────────────────────
  -- ★ THE SHARING-LEVEL FILTER RUNS BEFORE THE GROUPING (0071), so an ineligible asset is in no count
  --   and no sum, and a category made only of such assets produces no group.
  select coalesce(jsonb_agg(x order by x->>'sort_order'), '[]'::jsonb) into v_categories
  from (
    select jsonb_build_object(
             'category',     a.category,
             'display_name', c.display_name,
             'sort_order',   lpad(c.sort_order::text, 4, '0'),
             'item_count',   case when v_tier = 'range_only' then null else count(*) end,
             'total_cents',  case when v_tier = 'full_detail'
                                  then coalesce(sum(a.approximate_value_cents), 0) else null end,
             'range_low_cents',  case when v_tier in ('category_summary','limited_detail')
                                      then public.asset_bracket_low(coalesce(sum(a.approximate_value_cents), 0)::bigint) end,
             'range_high_cents', case when v_tier in ('category_summary','limited_detail')
                                      then public.asset_bracket_high(coalesce(sum(a.approximate_value_cents), 0)::bigint) end
           ) as x
      from public.estate_assets a
      join public.estate_asset_category c on c.value = a.category
     where a.estate_id = p_estate
       and (v_is_owner or coalesce(public.document_grantable(v_inv_role, a.sensitivity), false))
       and a.archived_at is null
     group by a.category, c.display_name, c.sort_order
  ) s;

  -- ── inventory items — the same sharing-level filter as the categories above (0071) ─────────────
  if v_tier in ('limited_detail','full_detail') then
    select coalesce(jsonb_agg(jsonb_build_object(
             'id',            a.id,
             'category',      a.category,
             'subtype',       a.subtype,
             'label',         a.label,
             'institution',   a.institution_name,
             'jurisdiction',  case when v_tier = 'full_detail' then a.jurisdiction end,
             'country_code',  case when v_tier = 'full_detail' then a.country_code end,
             'reference_hint', case when v_tier = 'full_detail' then a.reference_hint end,
             'value_cents',   case when v_tier = 'full_detail' then a.approximate_value_cents end,
             'currency',      a.currency,
             'verification_status', a.verification_status,
             'document_count', (select count(*) from public.estate_asset_documents l where l.asset_id = a.id)
           ) order by a.created_at desc), '[]'::jsonb) into v_items
      from public.estate_assets a
     where a.estate_id = p_estate
       and (v_is_owner or coalesce(public.document_grantable(v_inv_role, a.sensitivity), false))
       and a.archived_at is null;
  else
    v_items := '[]'::jsonb;
  end if;

  -- ★ ABSENT, NOT NULL, for an undisclosed connector key — appended conditionally, never by
  --   stripping nulls globally, which would also erase the nested nulls the client relies on.
  return jsonb_build_object(
    'authorized', true,
    'is_owner', v_is_owner,
    'inventory_tier', v_tier,
    'release_state', public.estate_release_state(p_estate),
    'document_count', v_docs,
    'categories', v_categories,
    'items', v_items,
    'connected_total', v_total
  )
  || case when v_groups is null then '{}'::jsonb else jsonb_build_object('connected_categories', v_groups) end
  || case when v_conn   is null then '{}'::jsonb else jsonb_build_object('connected_institutions', v_conn) end;
end;
$function$;
revoke execute on function public.get_estate_discovery(uuid) from public, anon;
grant  execute on function public.get_estate_discovery(uuid) to authenticated;
