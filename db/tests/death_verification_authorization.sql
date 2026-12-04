-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- PHASE 11-C — DEATH-VERIFICATION FOUNDATION, PROVED AGAINST A REAL DATABASE
-- ════════════════════════════════════════════════════════════════════════════════════════════════
--
-- ★ WHAT THIS FILE IS FOR. Phase 11-C created the estate lifecycle record, the death-verification
-- case, evidence, and the attained-verification level. Those are worth having only if four things
-- are true, and each is asserted here by EXECUTION:
--
--   1 · INITIATION IS DESIGNEE-GATED — beneficiary, professional delegate, owner-without-
--       designation, revoked designee, foreign owner, non-member and anonymous are all refused,
--       and every authenticated refusal is byte-identical (case existence is protected
--       information; a probe learns nothing from refusal shape, including whether the estate
--       exists at all).
--
--   2 · REQUIRED ≠ ATTAINED. The requirement is policy-derived (fail-closed to maximum for
--       unknown jurisdiction); the attained level starts at NULL and moves only through the
--       admin-gated setter; the decision routine re-derives the requirement LIVE and refuses
--       `verify` until attained ≥ required (H2 closed).
--
--   3 · NOTHING IN THE VERIFICATION WORKFLOW CHANGES DISCLOSURE — INCLUDING VERIFICATION ITSELF
--       (re-anchored in 11-E). Case created, evidence received, evidence reviewed, attained level
--       raised, death VERIFIED — after every one of those, EVERY viewer's COMPOSED payload
--       (discovery + assets + net worth + documents + readiness + workspace + notifications) is
--       byte-identical to its value before the death-world existed, and that now includes the
--       holder of an owner-authored `after_verified_death` grant: 11-E inserts the owner-challenge
--       window between an accepted verification and any disclosure, so `death_verified` releases
--       NOTHING. No grant row is touched, no membership or designation appears, and estate Y's
--       identical death grant stays dormant (a foreign lifecycle reaches nothing). Activation
--       itself — at `released`, through the real safety door — is proven in
--       `db/tests/release_safety_authorization.sql`. Paired here with a positive control that
--       moves the authorized world and requires the payload to move.
--
--   4 · EVERY MUTATION IS AUDITED with actor and estate; a DENIED mutation writes nothing.
--
-- ★ AND EVERY WITHHOLDING ASSERTION IS PAIRED. A composed payload that was an error object on both
-- sides would satisfy equivalence vacuously; §0 proves the instrument can see an authorized change
-- and that the viewers' payloads contain real disclosure to begin with.
--
-- Exit contract: raises on the first failed assertion.

\set ON_ERROR_STOP on

create schema if not exists harness_dv;
-- The composed helper switches to `authenticated` BEFORE its per-projection sub-calls run, so the
-- client role needs USAGE on this schema (functions default to PUBLIC EXECUTE).
grant usage on schema harness_dv to anon, authenticated;

-- =================================================================================================
-- helpers — impersonation that controls BOTH JWT surfaces
-- =================================================================================================
--
-- ★ WHY NOT REUSE `harness.attempt`. It sets `request.jwt.claim.sub` and leaves
-- `request.jwt.claims` wherever the previous caller put it. Inside one DO block that is one
-- transaction, so after an admin step (aal2 + fresh iat) a subsequent "beneficiary" probe would
-- carry the ADMIN's claims with the beneficiary's uid — and any aal2-gated surface in the composed
-- payload would answer differently before and after the admin acted. The equivalence assertions
-- would then report a disclosure change that is actually claim residue. Every helper here sets
-- BOTH GUCs, every time.

create or replace function harness_dv.attempt(p_uid uuid, p_sql text)
returns text language plpgsql as $$
declare v_msg text;
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
  perform set_config('request.jwt.claims', '{}', true);
  begin
    set local role authenticated;
    execute p_sql;
    reset role;
    return 'OK';
  exception when others then
    reset role;
    v_msg := SQLERRM;
    return 'ERR:' || v_msg;
  end;
end $$;

/** The ADMIN caller: aal2, freshly-issued token — what the console middleware forwards. */
create or replace function harness_dv.as_admin(p_uid uuid, p_sql text)
returns text language plpgsql as $$
declare v_msg text;
begin
  perform set_config('request.jwt.claim.sub', p_uid::text, true);
  -- ★ `harness_auth.aal2` RATHER THAN A LOCAL OBJECT (0064). A real aal2 caller is not just a claim:
  --   the gate now also requires the token's SESSION and a VERIFIED FACTOR to still exist. The shared
  --   builder emits the `session_id` the fixture registered, so this models an operator who stepped up
  --   instead of one who merely says so.
  perform set_config('request.jwt.claims', harness_auth.aal2(p_uid)::text, true);
  begin
    set local role authenticated;
    execute p_sql;
    reset role;
    return 'OK';
  exception when others then
    reset role;
    v_msg := SQLERRM;
    return 'ERR:' || v_msg;
  end;
end $$;

/** Admin caller with DEGRADED claims — for proving the gate's own legs. */
create or replace function harness_dv.as_admin_claims(p_uid uuid, p_claims jsonb, p_sql text)
returns text language plpgsql as $$
declare v_msg text;
begin
  perform set_config('request.jwt.claim.sub', p_uid::text, true);
  perform set_config('request.jwt.claims', p_claims::text, true);
  begin
    set local role authenticated;
    execute p_sql;
    reset role;
    return 'OK';
  exception when others then
    reset role;
    v_msg := SQLERRM;
    return 'ERR:' || v_msg;
  end;
end $$;

create or replace function harness_dv.expect_ok(p_label text, p_uid uuid, p_sql text)
returns void language plpgsql as $$
declare v text;
begin
  v := harness_dv.attempt(p_uid, p_sql);
  if v <> 'OK' then
    raise exception 'FAIL [%]: expected success, got %', p_label, v;
  end if;
  raise notice '  ok   %', p_label;
end $$;

create or replace function harness_dv.expect_err(p_label text, p_uid uuid, p_sql text, p_expect text)
returns void language plpgsql as $$
declare v text;
begin
  v := harness_dv.attempt(p_uid, p_sql);
  if v = 'OK' then
    raise exception 'FAIL [%]: expected refusal (%), but the statement SUCCEEDED', p_label, p_expect;
  end if;
  if position(p_expect in v) = 0 then
    raise exception 'FAIL [%]: expected refusal containing "%", got %', p_label, p_expect, v;
  end if;
  raise notice '  ok   % (refused: %)', p_label, p_expect;
end $$;

/** Like `attempt`, but returns the statement's single value (or 'ERR:<message>'). 0079 needs the id. */
create or replace function harness_dv.value(p_uid uuid, p_sql text)
returns text language plpgsql as $$
declare v text;
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
  perform set_config('request.jwt.claims', '{}', true);
  begin
    set local role authenticated;
    execute p_sql into v;
    reset role;
    return v;
  exception when others then
    reset role;
    return 'ERR:' || SQLERRM;
  end;
end $$;

/**
 * THE COMPOSED VIEW — everything one viewer can collect about this estate, as a single value.
 * The `harness_rc.composed` shape plus readiness, workspace and the viewer's notifications:
 * the full §17 surface list. Runs AS THE VIEWER, under `authenticated`, SECURITY INVOKER, with
 * clean aal1 claims; the error is part of the payload (a refusal whose message changes with the
 * hidden world is itself a disclosure channel).
 */
create or replace function harness_dv.composed(p_uid uuid, p_estate uuid)
returns jsonb language plpgsql as $$
declare v jsonb;
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
  perform set_config('request.jwt.claims', '{}', true);
  set local role authenticated;
  select jsonb_build_object(
    'discovery', harness_dv.try(format('select public.get_estate_discovery(%L)', p_estate)),
    'assets', harness_dv.try(format(
      'select coalesce(jsonb_agg(to_jsonb(a) order by a.id), ''[]''::jsonb) from public.list_estate_assets(%L) a', p_estate)),
    'net_worth', harness_dv.try(format(
      'select coalesce(jsonb_agg(to_jsonb(w)), ''[]''::jsonb) from public.get_estate_net_worth(%L) w', p_estate)),
    'documents', harness_dv.try(format(
      'select coalesce(jsonb_agg(d.id order by d.id), ''[]''::jsonb) from public.documents d where d.estate_id = %L', p_estate)),
    'readiness', harness_dv.try(format('select public.get_estate_readiness(%L)', p_estate)),
    'workspace', harness_dv.try(format('select public.get_professional_workspace(%L)', p_estate)),
    'notifications', harness_dv.try(format(
      'select coalesce(jsonb_agg(jsonb_build_object(''kind'', n.kind, ''title'', n.title, ''estate'', n.estate_id) order by n.created_at, n.id), ''[]''::jsonb) '
      || 'from public.notifications n where n.estate_id = %L', p_estate))
  ) into v;
  reset role;
  return v;
exception when others then
  reset role;
  return jsonb_build_object('error', SQLERRM);
end $$;

/** One projection, as the CURRENT role, error captured as value. */
create or replace function harness_dv.try(p_sql text)
returns jsonb language plpgsql as $$
declare v jsonb;
begin
  execute p_sql into v;
  return coalesce(v, 'null'::jsonb);
exception when others then
  return jsonb_build_object('error', SQLERRM);
end $$;

/** Grant a category through the REAL door, as the owner. Never a direct insert. */
create or replace function harness_dv.grant_inventory(
  p_estate uuid, p_owner uuid, p_grantee uuid, p_role text, p_tier text, p_cond text
) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', p_owner::text, true);
  perform set_config('request.jwt.claims', '{}', true);
  set local role authenticated;
  perform public.create_asset_grant(p_estate, p_grantee, p_role, 'estate_inventory', p_tier, p_cond);
  reset role;
end $$;

-- =================================================================================================
-- 0 · THE INSTRUMENT IS READING THE REAL THING
-- =================================================================================================
do $$
declare
  v_def text; v_n int; v_lvl public.verification_level; v_res text; v_state text;
  v_probe uuid;
begin
  raise notice ' ';
  raise notice '══ PHASE 11-C · death-verification foundation ══';
  raise notice '0 · instrument self-check';

  -- (a) Every routine under test exists — a withholding assertion against a missing function
  -- passes by crashing, which is not withholding.
  if to_regprocedure('public.initiate_death_verification_case(uuid)') is null
     or to_regprocedure('public.attach_death_verification_evidence(uuid, uuid)') is null
     or to_regprocedure('public.cancel_death_verification_case(uuid)') is null
     or to_regprocedure('public.admin_review_death_evidence(uuid, text, text)') is null
     or to_regprocedure('public.admin_set_attained_verification_level(uuid, public.verification_level, text)') is null
     or to_regprocedure('public.admin_decide_death_verification_case(uuid, text, text)') is null
     or to_regprocedure('public.estate_lifecycle_state(uuid)') is null
     or to_regprocedure('public.apply_estate_lifecycle_transition(uuid, text, uuid, text)') is null then
    raise exception 'FAIL: a death-verification routine is not installed — the bundle did not land';
  end if;
  raise notice '  ok   all eight routines resolved (called, not assumed)';

  -- (b) The policy engine is loaded and DISTINGUISHES inputs. If it answered a constant, every
  -- "required = enhanced_kyc" assertion below would be measuring a stub.
  if to_regprocedure('public.required_verification_level(uuid)') is null then
    raise exception 'FAIL: required_verification_level is not installed';
  end if;
  select public.required_verification_level(gen_random_uuid()) into v_lvl;
  if v_lvl is distinct from 'enhanced_kyc'::public.verification_level then
    raise exception 'FAIL: unknown estate did not fail closed to enhanced_kyc (got %)', v_lvl;
  end if;
  -- A counsel-approved minimal floor on a fixture jurisdiction must LOWER the answer for an
  -- assetless estate — proving the engine reads the table, so the fail-closed answer above is a
  -- decision, not a constant.
  insert into auth.users (id) values ('dddddddd-0000-4000-8000-00000000dddd') on conflict do nothing;
  insert into public.estates (id, owner_id, name, jurisdiction)
  values ('dddddddd-1111-4111-8111-dddddddddddd', 'dddddddd-0000-4000-8000-00000000dddd',
          'DV Probe Estate', 'harness-dv-approved')
  on conflict (id) do nothing;
  insert into public.jurisdiction_policy (jurisdiction, floor_level, is_counsel_approved)
  values ('harness-dv-approved', 'attestation', true)
  on conflict (jurisdiction) do update set floor_level = 'attestation', is_counsel_approved = true;
  select public.required_verification_level('dddddddd-1111-4111-8111-dddddddddddd') into v_lvl;
  if v_lvl is distinct from 'attestation'::public.verification_level then
    raise exception 'FAIL: approved minimal floor did not lower the requirement (got %) — the '
      'engine is not reading jurisdiction_policy and every fail-closed assertion is vacuous', v_lvl;
  end if;
  raise notice '  ok   the policy engine distinguishes inputs (fail-closed default is a decision, not a constant)';

  -- (c) The audit writer is REAL here — the 11-C promotion of the old no-op stub. An assertion
  -- that a denied mutation "wrote no audit row" proves nothing if successful mutations write
  -- nothing either.
  v_probe := gen_random_uuid();
  perform public.write_audit('harness.probe', 'harness', v_probe, null, '{}'::jsonb);
  select count(*) into v_n from public.audit_logs where action = 'harness.probe' and target_id = v_probe;
  if v_n <> 1 then
    raise exception 'FAIL: write_audit recorded % row(s) for the probe — the harness is carrying '
      'the old no-op stub and every audit assertion below is vacuous', v_n;
  end if;
  delete from public.audit_logs where action = 'harness.probe' and target_id = v_probe;
  raise notice '  ok   write_audit persists rows (the audit assertions can fail)';

  -- (d) The attained/required columns are typed to the policy enum — no second ladder to drift,
  -- no text path around the vocabulary (an out-of-vocabulary level must be UNREPRESENTABLE).
  select count(*) into v_n
    from information_schema.columns
   where table_schema = 'public' and table_name = 'death_verification_cases'
     and column_name in ('required_level_at_initiation', 'attained_level')
     and udt_name = 'verification_level';
  if v_n <> 2 then
    raise exception 'FAIL: case levels are not typed public.verification_level';
  end if;
  raise notice '  ok   required and attained are the policy engine''s enum (one ladder)';

  -- (e) The lifecycle vocabulary is CLOSED at the six states of the 11-E safety machine.
  --
  -- ★ RE-ANCHORED IN 11-E. This pinned three states and refused anything release-shaped — correct
  -- while release was unbuilt, and wrong once 0054 deliberately added the safety seam. The absence
  -- guarantee did not weaken, it MOVED: `released` is storable and reachable ONLY through
  -- `release_estate` (client-revoked, unconfigured window, no caller), the map has no edge out of
  -- challenge_halted or released, and the closed-set assertion below still refuses any INVENTED
  -- state — `frozen` and `release_pending` remain unrepresentable.
  select pg_get_constraintdef(con.oid) into v_def
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
   where nsp.nspname = 'public' and rel.relname = 'estate_lifecycle' and con.contype = 'c';
  if v_def is null then
    raise exception 'FAIL: estate_lifecycle has no CHECK';
  end if;
  if position('frozen' in v_def) > 0 or position('release_pending' in v_def) > 0 then
    raise exception 'FAIL: an unapproved lifecycle state is STORABLE: %', v_def;
  end if;
  foreach v_state in array array['active', 'death_verification_pending', 'death_verified',
                                 'owner_notification_dispatched',
                                 'challenge_window', 'challenge_halted', 'released'] loop
    if position('''' || v_state || '''' in v_def) = 0 then
      raise exception 'FAIL: the lifecycle CHECK is missing the 11-E state %: %', v_state, v_def;
    end if;
  end loop;
  if (select count(*) from regexp_matches(v_def, '''[a-z_]+''', 'g')) <> 7 then
    raise exception 'FAIL: the lifecycle vocabulary is not exactly seven states: %', v_def;
  end if;
  select pg_get_constraintdef(con.oid) into v_def
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
   where nsp.nspname = 'public' and rel.relname = 'death_verification_cases'
     and con.contype = 'c' and pg_get_constraintdef(con.oid) ilike '%event_type%';
  if v_def is null or position('incapacity' in v_def) > 0
     or (select count(*) from regexp_matches(v_def, '''[a-z_]+''', 'g')) <> 1 then
    raise exception 'FAIL: event_type is not the closed set (''death''): %', coalesce(v_def, '<absent>');
  end if;
  raise notice '  ok   lifecycle states = 3 (released unrepresentable); event_type = death only';

  -- (f) The admin gate actually gates in THIS harness (its legs can fail here).
  insert into auth.users (id) values ('eeeeeeee-0000-4000-8000-00000000eeee') on conflict do nothing;
  insert into public.admins (user_id) values ('eeeeeeee-0000-4000-8000-00000000eeee') on conflict do nothing;
  v_res := harness_dv.as_admin_claims('eeeeeeee-0000-4000-8000-00000000eeee', '{}'::jsonb,
    'select public.admin_decide_death_verification_case(gen_random_uuid(), ''verify'')');
  if position('mfa_required' in v_res) = 0 then
    raise exception 'FAIL: an aal1 admin was not stopped by the gate (got %) — the AAL2 leg is not '
      'loaded in this harness and every admin assertion below is weaker than it claims', v_res;
  end if;
  -- ★ CURRENT aal2, ANCIENT iat — so the MFA leg PASSES and the freshness leg is the one under test.
  --   Before 0064 any aal2 object reached the freshness check; now a claim set without session currency
  --   would be stopped one leg earlier and this control would pass on the wrong refusal.
  v_res := harness_dv.as_admin_claims('eeeeeeee-0000-4000-8000-00000000eeee',
    harness_auth.aal2('eeeeeeee-0000-4000-8000-00000000eeee',
                      jsonb_build_object('iat', extract(epoch from now())::bigint - 2000)),
    'select public.admin_decide_death_verification_case(gen_random_uuid(), ''verify'')');
  if position('stale_token_reauth_required' in v_res) = 0 then
    raise exception 'FAIL: a stale admin token was not refused (got %)', v_res;
  end if;
  raise notice '  ok   the admin gate''s aal2 and freshness legs are live in this harness';
end $$;

-- =================================================================================================
-- 1 · FIXTURE — estates, personas, dormant death grants, an observable disclosure surface
-- =================================================================================================
do $dv$
declare
  OWNER_X uuid; EXEC_X uuid; TRUSTEE_X uuid; BENE uuid; DELE uuid; STRANGER uuid; REVOKED uuid;
  OWNER_Y uuid; EXEC_Y uuid; ADMIN uuid; OWNER_Z uuid; EXEC_Z uuid;
  X uuid; Y uuid; Z uuid;
  DOC_X uuid; DOC_Y uuid;
  case1 uuid; case2 uuid; case_y uuid; case_y2 uuid; case_z uuid;
  ev1 uuid;
  bene_before jsonb; dele_before jsonb; strg_before jsonb; owner_y_before jsonb;
  dele_y_before jsonb; dele_after jsonb;
  v jsonb; v2 jsonb; v_res text; v_res2 text; v_res3 text; n int; n2 int;
  audit_before int; notif_before int;
  grants_before jsonb; grants_after jsonb;
  memb_before jsonb; desig_before jsonb;
  refusal_bytes text; cause_bytes text;
  v_lvl text;
begin
  raise notice '1 · fixture';

  insert into auth.users default values returning id into OWNER_X;
  insert into auth.users default values returning id into EXEC_X;
  insert into auth.users default values returning id into TRUSTEE_X;
  insert into auth.users default values returning id into BENE;
  insert into auth.users default values returning id into DELE;
  insert into auth.users default values returning id into STRANGER;
  insert into auth.users default values returning id into REVOKED;
  insert into auth.users default values returning id into OWNER_Y;
  insert into auth.users default values returning id into EXEC_Y;
  insert into auth.users default values returning id into ADMIN;
  insert into auth.users default values returning id into OWNER_Z;
  insert into auth.users default values returning id into EXEC_Z;

  insert into public.estates (owner_id, name) values (OWNER_X, 'DV Estate X') returning id into X;
  insert into public.estates (owner_id, name) values (OWNER_Y, 'DV Estate Y') returning id into Y;
  -- Z carries the counsel-approved minimal-floor jurisdiction from §0 and NO assets: the one
  -- estate whose requirement is legitimately BELOW the fail-closed maximum.
  insert into public.estates (owner_id, name, jurisdiction)
  values (OWNER_Z, 'DV Estate Z', 'harness-dv-approved') returning id into Z;

  insert into public.estate_memberships (estate_id, user_id, role, status) values
    (X, OWNER_X, 'primary_user', 'approved'),
    (X, BENE,    'beneficiary', 'approved'),
    (X, DELE,    'professional_delegate', 'approved'),
    (Y, OWNER_Y, 'primary_user', 'approved'),
    (Z, OWNER_Z, 'primary_user', 'approved');

  insert into public.estate_designations (estate_id, user_id, designation_type, status) values
    (X, EXEC_X,    'executor', 'active'),
    (X, TRUSTEE_X, 'trustee',  'active'),
    (X, REVOKED,   'executor', 'revoked'),
    (Y, EXEC_Y,    'executor', 'active'),
    (Z, EXEC_Z,    'executor', 'active');

  insert into public.admins (user_id) values (ADMIN);

  insert into public.documents (estate_id, title) values (X, 'DV evidence doc') returning id into DOC_X;
  insert into public.documents (estate_id, title) values (Y, 'DV foreign doc') returning id into DOC_Y;

  -- The observable surface: assets on X so the beneficiary's composed payload contains REAL
  -- disclosure (an all-error payload satisfies equivalence vacuously).
  insert into public.normalized_assets (estate_id, connection_id, institution_name, asset_group, balance_cents, currency)
  values (X, gen_random_uuid(), 'DV Northbank', 'cashBank', 4200000, 'USD');

  -- Grants through the REAL door: one live (the positive-control surface), one death-conditioned
  -- (the grant Phase 11 exists to activate — dormant through every workflow stage, live at
  -- death_verified and only there), and a death-conditioned grant on estate Y for the SAME
  -- delegate, which must stay dormant when X — a different estate — reaches death_verified.
  perform harness_dv.grant_inventory(X, OWNER_X, BENE, 'beneficiary', 'category_summary', 'immediately');
  perform harness_dv.grant_inventory(X, OWNER_X, DELE, 'professional_delegate', 'category_summary', 'after_verified_death');
  perform harness_dv.grant_inventory(Y, OWNER_Y, DELE, 'professional_delegate', 'category_summary', 'after_verified_death');

  -- ★ PRECONDITIONS, ASSERTED (a fixture drift here would quietly re-anchor every test below).
  if public.estate_lifecycle_state(X) <> 'active' then
    raise exception 'FAIL[precondition]: estate X does not start at lifecycle active';
  end if;
  if public.estate_release_state(X) <> 'active' then
    raise exception 'FAIL[precondition]: estate X carries claim state before the suite starts';
  end if;
  select count(*) into n from public.death_verification_cases where estate_id in (X, Y, Z);
  if n <> 0 then
    raise exception 'FAIL[precondition]: % pre-existing case(s)', n;
  end if;
  raise notice '  ok   fixture in place (lifecycle active, no cases, dormant death grant present)';

  -- The beneficiary's payload must CONTAIN disclosure (the immediately grant at category_summary):
  bene_before := harness_dv.composed(BENE, X);
  if bene_before ? 'error' then
    raise exception 'FAIL[control]: the beneficiary composed payload is a bare error: %', bene_before;
  end if;
  if position('category_summary' in bene_before::text) = 0 then
    raise exception 'FAIL[control]: the beneficiary payload shows no category_summary disclosure — '
      'the equivalence assertions below would compare empty against empty: %', bene_before::text;
  end if;
  dele_before  := harness_dv.composed(DELE, X);
  strg_before  := harness_dv.composed(STRANGER, X);
  owner_y_before := harness_dv.composed(OWNER_Y, X);
  -- The delegate's view of estate Y — the cross-estate control: X's death must not move it.
  dele_y_before := harness_dv.composed(DELE, Y);
  select coalesce(jsonb_agg(to_jsonb(g) order by g.id), '[]'::jsonb) into grants_before
    from public.access_grants g where g.estate_id = X;
  -- ★ 11-D BRACKETS: activation is EVALUATIVE. Not only must no grant row move — no membership and
  -- no designation may appear either, or "no new grants manufactured" would be checked one table
  -- short of the claim.
  select coalesce(jsonb_agg(to_jsonb(m) order by m.estate_id, m.user_id, m.role), '[]'::jsonb)
    into memb_before
    from public.estate_memberships m where m.estate_id in (X, Y, Z);
  select coalesce(jsonb_agg(to_jsonb(d) order by d.id), '[]'::jsonb) into desig_before
    from public.estate_designations d where d.estate_id in (X, Y, Z);
  raise notice '  ok   composed BEFORE captured; beneficiary payload carries real disclosure';

  -- ===============================================================================================
  -- 2 · INITIATION — refusals first (no case exists yet, so nothing can leak by existing)
  -- ===============================================================================================
  raise notice '2 · initiation authorization';

  select count(*) into audit_before from public.audit_logs;
  select count(*) into notif_before from public.notifications;

  -- Anonymous: the one distinguishable refusal (no identity at all).
  v_res := harness_dv.attempt(null, format('select public.initiate_death_verification_case(%L)', X));
  if position('auth_required' in v_res) = 0 then
    raise exception 'FAIL: anonymous initiation got %', v_res;
  end if;
  raise notice '  ok   anonymous initiation refused (auth_required)';

  -- Every AUTHENTICATED unauthorized cause must produce the SAME bytes — including a nonexistent
  -- estate, so refusal shape cannot confirm estate existence.
  refusal_bytes := null;
  for v_res, cause_bytes in
    select harness_dv.attempt(u, format('select public.initiate_death_verification_case(%L)', e)), c
      from (values
        (BENE,     X,               'beneficiary'),
        (DELE,     X,               'professional delegate without designation'),
        (STRANGER, X,               'non-member'),
        (OWNER_X,  X,               'owner WITHOUT designation'),
        (REVOKED,  X,               'revoked designee'),
        (EXEC_Y,   X,               'foreign designee (cross-estate)'),
        (OWNER_Y,  X,               'foreign owner'),
        (EXEC_X,   gen_random_uuid(), 'designee against NONEXISTENT estate')
      ) t(u, e, c)
  loop
    if v_res = 'OK' then
      raise exception 'FAIL: % was allowed to initiate', cause_bytes;
    end if;
    if refusal_bytes is null then
      refusal_bytes := v_res;
    elsif v_res is distinct from refusal_bytes then
      raise exception 'FAIL: refusal for "%" differs from the common shape: % vs %',
        cause_bytes, v_res, refusal_bytes;
    end if;
  end loop;
  -- ★ EXACT bytes, not substring: a refusal that still CONTAINS the sentinel but has grown an
  -- evidence count, an estate hint or a claimant id would pass a containment check while leaking.
  if refusal_bytes is distinct from 'ERR:not_authorized' then
    raise exception 'FAIL: the common refusal carries more than the sentinel: %', refusal_bytes;
  end if;
  raise notice '  ok   8 unauthorized initiation causes refused BYTE-IDENTICALLY (incl. nonexistent estate)';

  -- Denied mutations left NOTHING behind: no audit row, no notification, no case, no lifecycle row.
  select count(*) into n from public.audit_logs;
  if n <> audit_before then
    raise exception 'FAIL: refusals wrote % audit row(s)', n - audit_before;
  end if;
  select count(*) into n from public.death_verification_cases where estate_id in (X, Y, Z);
  if n <> 0 then
    raise exception 'FAIL: a refused initiation created a case';
  end if;
  raise notice '  ok   denied initiations wrote no audit row and created no state';

  -- ── The TRUSTEE initiates (current semantics: executor and trustee designations gate alike) ──
  v_res := harness_dv.attempt(TRUSTEE_X, format('select public.initiate_death_verification_case(%L)', X));
  if v_res <> 'OK' then
    raise exception 'FAIL: trustee designee refused: %', v_res;
  end if;
  select id, initiator_capacity, required_level_at_initiation::text
    into case1, v_res, v_lvl
    from public.death_verification_cases where estate_id = X and status = 'open';
  if v_res <> 'trustee' then
    raise exception 'FAIL: initiator_capacity recorded % for a trustee initiation', v_res;
  end if;
  if public.estate_lifecycle_state(X) <> 'death_verification_pending' then
    raise exception 'FAIL: initiation did not move the lifecycle to death_verification_pending';
  end if;
  raise notice '  ok   trustee designee initiates; capacity recorded as fact; lifecycle pending';

  -- ★ REQUIRED ≠ ATTAINED, at birth. X has no jurisdiction → fail-closed maximum; attained NULL.
  if v_lvl <> 'enhanced_kyc' then
    raise exception 'FAIL: unknown-jurisdiction estate did not snapshot enhanced_kyc (got %)', v_lvl;
  end if;
  select count(*) into n from public.death_verification_cases
   where id = case1 and attained_level is null;
  if n <> 1 then
    raise exception 'FAIL: initiation did not leave attained_level NULL — the required level leaked '
      'into the attained level';
  end if;
  raise notice '  ok   required snapshot = enhanced_kyc (fail-closed); attained baseline = NULL';

  -- A second initiation while a case is open: refused at the lifecycle guard…
  v_res := harness_dv.attempt(EXEC_X, format('select public.initiate_death_verification_case(%L)', X));
  if position('lifecycle_conflict' in v_res) = 0 then
    raise exception 'FAIL: second initiation while open got %', v_res;
  end if;
  -- …and the partial-unique index is INDEPENDENTLY load-bearing (race protection below the guard):
  begin
    insert into public.death_verification_cases
      (estate_id, initiated_by, initiator_designation_id, initiator_capacity, required_level_at_initiation)
    select X, EXEC_X, d.id, 'executor', 'enhanced_kyc'
      from public.estate_designations d
     where d.estate_id = X and d.user_id = EXEC_X and d.status = 'active';
    raise exception 'FAIL: a second OPEN case was insertable — the one-open-case index is gone';
  exception when unique_violation then
    null;
  end;
  raise notice '  ok   one open case per estate: lifecycle guard AND unique index each refuse';

  -- Cancellation: not the initiator → the same anonymous-shaped refusal; initiator → withdrawn.
  v_res := harness_dv.attempt(EXEC_X, format('select public.cancel_death_verification_case(%L)', case1));
  if v_res is distinct from 'ERR:not_authorized' then
    raise exception 'FAIL: non-initiating designee cancel got %', v_res;
  end if;
  v_res := harness_dv.attempt(TRUSTEE_X, format('select public.cancel_death_verification_case(%L)', case1));
  if v_res <> 'OK' then
    raise exception 'FAIL: initiator cancel refused: %', v_res;
  end if;
  if public.estate_lifecycle_state(X) <> 'active' then
    raise exception 'FAIL: cancellation did not return the lifecycle to active';
  end if;
  select count(*) into n from public.audit_logs where action = 'death_case.cancelled' and target_id = case1;
  select count(*) into n2 from public.audit_logs;
  v_res := harness_dv.attempt(TRUSTEE_X, format('select public.cancel_death_verification_case(%L)', case1));
  if v_res <> 'OK' then
    raise exception 'FAIL: idempotent cancel replay errored: %', v_res;
  end if;
  select count(*) into n from public.audit_logs;
  if n <> n2 then
    raise exception 'FAIL: idempotent cancel replay wrote a second audit trail';
  end if;
  raise notice '  ok   cancel: initiator-only, restores lifecycle, idempotent replay writes nothing';

  -- ── The EXECUTOR initiates the case the rest of the suite drives ──
  v_res := harness_dv.attempt(EXEC_X, format('select public.initiate_death_verification_case(%L)', X));
  if v_res <> 'OK' then
    raise exception 'FAIL: executor designee refused after cancellation: %', v_res;
  end if;
  select id into case2 from public.death_verification_cases where estate_id = X and status = 'open';
  select initiator_capacity into v_res from public.death_verification_cases where id = case2;
  if v_res <> 'executor' then
    raise exception 'FAIL: executor initiation recorded capacity %', v_res;
  end if;
  raise notice '  ok   executor designee initiates (the working case)';

  -- ★ FIREWALL after initiation: nothing any unauthorized viewer can compose has moved.
  if harness_dv.composed(BENE, X)::text is distinct from bene_before::text then
    raise exception 'FAIL[FIREWALL]: case initiation changed the beneficiary composed payload';
  end if;
  if harness_dv.composed(DELE, X)::text is distinct from dele_before::text then
    raise exception 'FAIL[FIREWALL]: case initiation changed the delegate composed payload';
  end if;
  if harness_dv.composed(STRANGER, X)::text is distinct from strg_before::text then
    raise exception 'FAIL[FIREWALL]: case initiation changed the stranger composed payload';
  end if;
  select coalesce(jsonb_agg(to_jsonb(g) order by g.id), '[]'::jsonb) into grants_after
    from public.access_grants g where g.estate_id = X;
  if grants_after::text is distinct from grants_before::text then
    raise exception 'FAIL[FIREWALL]: initiation touched access_grants — a case manufactured or altered a grant';
  end if;
  raise notice '  ok   FIREWALL: initiation changed no composed payload and touched no grant row';

  -- ===============================================================================================
  -- 3 · EVIDENCE — received is received, nothing more
  -- ===============================================================================================
  raise notice '3 · evidence';

  -- Cross-estate and nonexistent-object probes first, byte-identical where they must be.
  v_res  := harness_dv.attempt(BENE,   format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
  v_res2 := harness_dv.attempt(EXEC_Y, format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
  v_res3 := harness_dv.attempt(EXEC_X, format('select public.attach_death_verification_evidence(%L, %L)', gen_random_uuid(), DOC_X));
  if v_res is distinct from 'ERR:not_authorized' or v_res2 is distinct from v_res
     or v_res3 is distinct from v_res then
    raise exception 'FAIL: attach refusals not byte-identical not_authorized: % / % / %', v_res, v_res2, v_res3;
  end if;
  raise notice '  ok   attach: beneficiary, foreign designee, nonexistent case — byte-identical refusals';

  v_res  := harness_dv.attempt(EXEC_X, format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_Y));
  v_res2 := harness_dv.attempt(EXEC_X, format('select public.attach_death_verification_evidence(%L, %L)', case2, gen_random_uuid()));
  if v_res is distinct from v_res2 or position('doc_not_in_estate' in v_res) = 0 then
    raise exception 'FAIL: foreign document and nonexistent document refusals differ: % / %', v_res, v_res2;
  end if;
  raise notice '  ok   attach: foreign document and nonexistent document — byte-identical refusals';

  v_res := harness_dv.attempt(EXEC_X, format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
  if v_res <> 'OK' then
    raise exception 'FAIL: designee could not attach estate document: %', v_res;
  end if;
  select id into ev1 from public.death_verification_evidence where case_id = case2;
  select review_status into v_res from public.death_verification_evidence where id = ev1;
  if v_res <> 'received' then
    raise exception 'FAIL: fresh evidence status is % (must be received — no vendor exists to say more)', v_res;
  end if;
  select count(*) into n from public.death_verification_cases where id = case2 and attained_level is null;
  if n <> 1 then
    raise exception 'FAIL: attaching evidence moved the attained level — upload became verification';
  end if;
  raise notice '  ok   evidence received; attained level UNMOVED by upload';

  -- ★ 0079 · ONE RECEIPT PER REQUEST AND DOCUMENT. A repeat — by the same representative or another —
  -- returns the ORIGINAL receipt, writes no row and no event, and leaves attribution untouched.
  declare
    v_by uuid; v_at timestamptz; v_id text; v_id2 text;
  begin
    select submitted_by, submitted_at into v_by, v_at from public.death_verification_evidence where id = ev1;
    if v_by is distinct from EXEC_X then
      raise exception 'FAIL[0079]: precondition — the first receipt is not attributed to its sender';
    end if;
    v_id  := harness_dv.value(EXEC_X,    format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
    v_id2 := harness_dv.value(TRUSTEE_X, format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
    if v_id is distinct from ev1::text or v_id2 is distinct from ev1::text then
      raise exception 'FAIL[0079]: a repeat did not return the original receipt: % / % (expected %)', v_id, v_id2, ev1;
    end if;
    select count(*) into n from public.death_verification_evidence where case_id = case2 and document_id = DOC_X;
    if n <> 1 then
      raise exception 'FAIL[0079]: % receipts for one request and document', n;
    end if;
    select count(*) into n from public.audit_logs
     where action = 'death_case.evidence_attached' and target_id = ev1;
    if n <> 1 then
      raise exception 'FAIL[0079]: % attachment events for one receipt', n;
    end if;
    if not exists (select 1 from public.death_verification_evidence
                    where id = ev1 and submitted_by = EXEC_X and submitted_at = v_at and review_status = 'received') then
      raise exception 'FAIL[0079]: a repeat changed the original submitter, time or review state';
    end if;
    raise notice '  ok   0079: repeat by sender and by a co-executor return the original receipt; 1 row, 1 event, attribution unchanged';

    -- ★ REFUSED CALLERS, AS A CONTROL: authorization runs BEFORE the existing receipt is looked up, so
    -- a refused caller gets the generic refusal, never the receipt id, and the refusal bytes do not
    -- change because a receipt exists.
    v_res  := harness_dv.value(BENE,     format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
    v_res2 := harness_dv.value(REVOKED,  format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
    v_res3 := harness_dv.value(STRANGER, format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_Y));
    if v_res is distinct from 'ERR:not_authorized' or v_res2 is distinct from v_res or v_res3 is distinct from v_res then
      raise exception 'FAIL[0079]: refused callers did not get the generic refusal: % / % / %', v_res, v_res2, v_res3;
    end if;
    raise notice '  ok   0079: beneficiary, revoked executor and stranger refused identically; no receipt id disclosed';

    -- ★ THE CONTRACT THE APP READS — and its positive control: without the index it must say so.
    v_res := harness_dv.value(EXEC_X, 'select public.death_evidence_attach_contract()');
    if v_res is distinct from 'one_receipt_per_request_document' then
      raise exception 'FAIL[0079]: contract answered % with the identity index in place', v_res;
    end if;
    begin
      drop index public.death_verification_evidence_case_document_key;
      select public.death_evidence_attach_contract() into v_res;
      raise exception 'probe:%', v_res;
    exception when others then
      v_res := SQLERRM;
    end;
    if v_res is distinct from 'probe:unconfirmed' then
      raise exception 'FAIL[0079]: contract did not fall back without the index: %', v_res;
    end if;
    if public.death_evidence_attach_contract() is distinct from 'one_receipt_per_request_document' then
      raise exception 'FAIL[0079]: the probe did not roll back — the identity index is gone';
    end if;
    if has_function_privilege('anon', 'public.death_evidence_attach_contract()', 'execute') then
      raise exception 'FAIL[0079]: anon may call the attach contract';
    end if;
    raise notice '  ok   0079: contract answers from the live index (and says unconfirmed without it); anon refused';
  end;

  -- The vault deletion path cannot orphan open-case evidence: the FK refuses.
  begin
    delete from public.documents where id = DOC_X;
    raise exception 'FAIL: an evidence-pinned document was deletable';
  exception when foreign_key_violation then
    null;
  end;
  raise notice '  ok   evidence-pinned document refuses deletion (FK holds the link authority)';

  if harness_dv.composed(BENE, X)::text is distinct from bene_before::text
     or harness_dv.composed(DELE, X)::text is distinct from dele_before::text
     or harness_dv.composed(STRANGER, X)::text is distinct from strg_before::text then
    raise exception 'FAIL[FIREWALL]: evidence receipt changed a composed payload';
  end if;
  raise notice '  ok   FIREWALL: evidence receipt changed no composed payload';

  -- ===============================================================================================
  -- 4 · REVIEW AND ATTAINED LEVEL — admin-gated, explicit, separately audited
  -- ===============================================================================================
  raise notice '4 · review and attained level';

  -- Non-admin callers cannot review, set levels, or decide — including the case's own initiator.
  v_res := harness_dv.attempt(EXEC_X, format('select public.admin_review_death_evidence(%L, ''reviewed_accepted'')', ev1));
  if position('admin_required' in v_res) = 0 then
    raise exception 'FAIL: initiator review got %', v_res;
  end if;
  v_res := harness_dv.attempt(EXEC_X, format('select public.admin_set_attained_verification_level(%L, ''enhanced_kyc'')', case2));
  if position('admin_required' in v_res) = 0 then
    raise exception 'FAIL: initiator set-attained got % — attained forgery by a claimant', v_res;
  end if;
  v_res := harness_dv.attempt(EXEC_X, format('select public.admin_decide_death_verification_case(%L, ''verify'')', case2));
  if position('admin_required' in v_res) = 0 then
    raise exception 'FAIL: initiator decide got %', v_res;
  end if;
  raise notice '  ok   review, attained level and decision are admin-gated (initiator refused all three)';

  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_review_death_evidence(%L, ''probe_outcome'')', ev1));
  if position('invalid_review_outcome' in v_res) = 0 then
    raise exception 'FAIL: invented review outcome got %', v_res;
  end if;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_review_death_evidence(%L, ''reviewed_accepted'')', ev1));
  if v_res <> 'OK' then
    raise exception 'FAIL: admin review refused: %', v_res;
  end if;
  select review_status into v_res from public.death_verification_evidence where id = ev1;
  if v_res <> 'reviewed_accepted' then
    raise exception 'FAIL: review did not record (status %)', v_res;
  end if;
  -- Idempotent replay writes nothing; a CONTRARY re-review is refused, not silently flipped.
  select count(*) into n2 from public.audit_logs;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_review_death_evidence(%L, ''reviewed_accepted'')', ev1));
  select count(*) into n from public.audit_logs;
  if v_res <> 'OK' or n <> n2 then
    raise exception 'FAIL: idempotent review replay errored or re-audited (% / %)', v_res, n - n2;
  end if;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_review_death_evidence(%L, ''reviewed_rejected'')', ev1));
  if position('evidence_already_reviewed' in v_res) = 0 then
    raise exception 'FAIL: contrary re-review got %', v_res;
  end if;
  select count(*) into n from public.death_verification_cases where id = case2 and attained_level is null;
  if n <> 1 then
    raise exception 'FAIL: evidence REVIEW moved the attained level — review became verification (T15)';
  end if;
  raise notice '  ok   review recorded; replay idempotent; reversal refused; attained STILL unmoved';

  -- An out-of-vocabulary attained level is unrepresentable — refused by the TYPE, before the body.
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_set_attained_verification_level(%L, ''fully_verified'')', case2));
  if v_res = 'OK' or position('invalid input value for enum' in v_res) = 0 then
    raise exception 'FAIL: invented attained level got %', v_res;
  end if;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_set_attained_verification_level(%L, ''kyc'')', case2));
  if v_res <> 'OK' then
    raise exception 'FAIL: admin set-attained refused: %', v_res;
  end if;
  raise notice '  ok   attained vocabulary is the enum (invented level unrepresentable); kyc recorded';

  -- ★ H2 ENFORCED: kyc < enhanced_kyc (live requirement, X has no jurisdiction) → verify refused.
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_decide_death_verification_case(%L, ''verify'')', case2));
  if position('verification_level_insufficient' in v_res) = 0 then
    raise exception 'FAIL: verify with attained < required got %', v_res;
  end if;
  raise notice '  ok   H2: verify refused while attained (kyc) < required (enhanced_kyc, derived live)';

  if harness_dv.composed(BENE, X)::text is distinct from bene_before::text
     or harness_dv.composed(DELE, X)::text is distinct from dele_before::text
     or harness_dv.composed(STRANGER, X)::text is distinct from strg_before::text then
    raise exception 'FAIL[FIREWALL]: review / attained-level progress changed a composed payload';
  end if;
  raise notice '  ok   FIREWALL: review and attained progress changed no composed payload';

  -- ===============================================================================================
  -- 5 · DECISION — verified death releases NOTHING
  -- ===============================================================================================
  raise notice '5 · decision';

  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_set_attained_verification_level(%L, ''enhanced_kyc'')', case2));
  if v_res <> 'OK' then
    raise exception 'FAIL: raising attained to enhanced_kyc refused: %', v_res;
  end if;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_decide_death_verification_case(%L, ''verify'')', case2));
  if v_res <> 'OK' then
    raise exception 'FAIL: verify with attained = required refused: %', v_res;
  end if;
  if public.estate_lifecycle_state(X) <> 'death_verified' then
    raise exception 'FAIL: verification did not move the lifecycle to death_verified';
  end if;
  raise notice '  ok   attained = required → case verified; lifecycle = death_verified';

  -- ★ THE CENTRAL PROPERTY, REWRITTEN AGAIN IN 11-E — AND THE REWRITE IS THE PHASE. In 11-D this
  -- block asserted that the delegate's death-conditioned grant went LIVE at death_verified. The
  -- safety seam means an accepted verification must now disclose NOTHING: release waits for the
  -- owner-challenge window. So EVERY viewer — the delegate included — is byte-identical to the
  -- pre-case world at death_verified, and activation is proven one lifecycle later, through the
  -- real safety door, in `db/tests/release_safety_authorization.sql`.
  if harness_dv.composed(BENE, X)::text is distinct from bene_before::text then
    raise exception 'FAIL[FIREWALL]: death_verified changed the beneficiary composed payload';
  end if;
  if harness_dv.composed(STRANGER, X)::text is distinct from strg_before::text then
    raise exception 'FAIL[FIREWALL]: death_verified changed the stranger composed payload';
  end if;
  if harness_dv.composed(OWNER_Y, X)::text is distinct from owner_y_before::text then
    raise exception 'FAIL[FIREWALL]: death_verified changed the foreign-owner composed payload';
  end if;

  dele_after := harness_dv.composed(DELE, X);
  if dele_after::text is distinct from dele_before::text then
    raise exception 'FAIL[SAFETY SEAM]: death_verified moved the payload of the viewer holding the '
      'owner-authored death-conditioned grant — an accepted verification released information '
      'BEFORE the owner-challenge window. before=% after=%',
      dele_before::text, dele_after::text;
  end if;
  raise notice '  ok   SAFETY SEAM: death_verified moved NO composed payload — not even the holder '
    'of a death-conditioned grant (4 viewers, 7 surfaces each)';

  -- ★ CROSS-ESTATE: the SAME delegate holds the SAME death-conditioned grant on estate Y, whose
  -- lifecycle is active. Nothing about X may move it.
  if harness_dv.composed(DELE, Y)::text is distinct from dele_y_before::text then
    raise exception 'FAIL[CROSS-ESTATE]: X''s death_verified moved the delegate''s estate-Y payload '
      '— a foreign lifecycle reached a local grant';
  end if;
  raise notice '  ok   CROSS-ESTATE: the identical grant on estate Y stayed dormant (lifecycle is per-estate)';

  select coalesce(jsonb_agg(to_jsonb(g) order by g.id), '[]'::jsonb) into grants_after
    from public.access_grants g where g.estate_id = X;
  if grants_after::text is distinct from grants_before::text then
    raise exception 'FAIL[FIREWALL]: the verification flow touched access_grants — activation must '
      'be EVALUATIVE, never a write';
  end if;
  -- No membership materialized, no designation materialized — on any fixture estate.
  if (select coalesce(jsonb_agg(to_jsonb(m) order by m.estate_id, m.user_id, m.role), '[]'::jsonb)
        from public.estate_memberships m where m.estate_id in (X, Y, Z))::text
     is distinct from memb_before::text then
    raise exception 'FAIL[FIREWALL]: the verification flow touched estate_memberships';
  end if;
  if (select coalesce(jsonb_agg(to_jsonb(d) order by d.id), '[]'::jsonb)
        from public.estate_designations d where d.estate_id in (X, Y, Z))::text
     is distinct from desig_before::text then
    raise exception 'FAIL[FIREWALL]: the verification flow touched estate_designations';
  end if;
  select count(*) into n from public.notifications;
  if n <> notif_before then
    raise exception 'FAIL[FIREWALL]: the death-verification flow emitted % notification(s)', n - notif_before;
  end if;
  select count(*) into n from public.claim_packets where estate_id = X;
  if n <> 0 or public.estate_release_state(X) <> 'active' then
    raise exception 'FAIL: the case leaked into the CLAIM workflow (claim rows: %, release_state: %)',
      n, public.estate_release_state(X);
  end if;
  raise notice '  ok   FIREWALL: no grant row moved, no notification emitted, claim workflow untouched (D7)';

  -- Post-decision immutability: initiation, evidence, attained and re-decision all settle.
  v_res := harness_dv.attempt(EXEC_X, format('select public.initiate_death_verification_case(%L)', X));
  if position('lifecycle_conflict' in v_res) = 0 then
    raise exception 'FAIL: initiation on a death_verified estate got %', v_res;
  end if;
  v_res := harness_dv.attempt(EXEC_X, format('select public.attach_death_verification_evidence(%L, %L)', case2, DOC_X));
  if position('case_not_open' in v_res) = 0 then
    raise exception 'FAIL: attach to a decided case got %', v_res;
  end if;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_set_attained_verification_level(%L, ''attestation'')', case2));
  if position('case_not_open' in v_res) = 0 then
    raise exception 'FAIL: attained rollback on a decided case got % (T8)', v_res;
  end if;
  select count(*) into n2 from public.audit_logs;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_decide_death_verification_case(%L, ''verify'')', case2));
  select count(*) into n from public.audit_logs;
  if v_res <> 'OK' or n <> n2 then
    raise exception 'FAIL: idempotent verify replay errored or re-audited (T7): % / %', v_res, n - n2;
  end if;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_decide_death_verification_case(%L, ''reject'')', case2));
  if position('case_already_decided' in v_res) = 0 then
    raise exception 'FAIL: contrary decision after verify got % (T8)', v_res;
  end if;
  raise notice '  ok   decided case immutable: no new evidence, no attained rollback, no reversal; replay idempotent';

  -- ===============================================================================================
  -- 6 · REJECT PATH AND LIVE-REQUIREMENT DERIVATION (estate Y, estate Z)
  -- ===============================================================================================
  raise notice '6 · reject path and live requirement';

  v_res := harness_dv.attempt(EXEC_Y, format('select public.initiate_death_verification_case(%L)', Y));
  if v_res <> 'OK' then
    raise exception 'FAIL: executor Y refused on Y: %', v_res;
  end if;
  select id into case_y from public.death_verification_cases where estate_id = Y and status = 'open';
  -- Reject needs no attained level — refusing to verify is always safe.
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_decide_death_verification_case(%L, ''reject'', ''insufficient evidence'')', case_y));
  if v_res <> 'OK' then
    raise exception 'FAIL: reject refused: %', v_res;
  end if;
  if public.estate_lifecycle_state(Y) <> 'active' then
    raise exception 'FAIL: rejection did not return the lifecycle to active';
  end if;
  v_res := harness_dv.attempt(EXEC_Y, format('select public.initiate_death_verification_case(%L)', Y));
  if v_res <> 'OK' then
    raise exception 'FAIL: re-initiation after rejection refused: %', v_res;
  end if;
  select id into case_y2 from public.death_verification_cases where estate_id = Y and status = 'open';
  v_res := harness_dv.attempt(EXEC_Y, format('select public.cancel_death_verification_case(%L)', case_y2));
  if v_res <> 'OK' then
    raise exception 'FAIL: cancel of the re-initiated case refused: %', v_res;
  end if;
  raise notice '  ok   reject returns lifecycle to active; the estate can be re-initiated';

  -- ★ THE REQUIREMENT IS DERIVED LIVE, NOT READ FROM THE SNAPSHOT. Z opens at `attestation`
  -- (approved minimal floor, no assets). The floor''s counsel approval is then WITHDRAWN — the
  -- engine fails closed to enhanced_kyc while the case''s snapshot still says attestation. If the
  -- decision consulted the snapshot, attestation would now suffice; it must not.
  v_res := harness_dv.attempt(EXEC_Z, format('select public.initiate_death_verification_case(%L)', Z));
  if v_res <> 'OK' then
    raise exception 'FAIL: executor Z refused on Z: %', v_res;
  end if;
  select id into case_z from public.death_verification_cases where estate_id = Z and status = 'open';
  select required_level_at_initiation::text into v_lvl from public.death_verification_cases where id = case_z;
  if v_lvl <> 'attestation' then
    raise exception 'FAIL: Z snapshot is % (expected attestation — the approved floor)', v_lvl;
  end if;
  update public.jurisdiction_policy set is_counsel_approved = false where jurisdiction = 'harness-dv-approved';
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_set_attained_verification_level(%L, ''attestation'')', case_z));
  if v_res <> 'OK' then
    raise exception 'FAIL: setting attained attestation on Z refused: %', v_res;
  end if;
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_decide_death_verification_case(%L, ''verify'')', case_z));
  if position('verification_level_insufficient' in v_res) = 0 then
    raise exception 'FAIL: decision consulted the SNAPSHOT (got %) — a policy tightened mid-case '
      'must tighten the case', v_res;
  end if;
  -- Restore the floor; attestation now suffices again — proving the refusal above was the live
  -- policy answering, not a broken comparison.
  update public.jurisdiction_policy set is_counsel_approved = true where jurisdiction = 'harness-dv-approved';
  v_res := harness_dv.as_admin(ADMIN, format('select public.admin_decide_death_verification_case(%L, ''verify'')', case_z));
  if v_res <> 'OK' then
    raise exception 'FAIL: verify at restored floor refused: %', v_res;
  end if;
  raise notice '  ok   requirement derived LIVE at decision (tightened policy refused; restored policy passed)';

  -- ===============================================================================================
  -- 7 · TRANSITION MAP, RLS POSTURE, FUNCTION PRIVILEGES
  -- ===============================================================================================
  raise notice '7 · structural posture';

  begin
    perform public.apply_estate_lifecycle_transition(Y, 'death_verified', null, 'harness-illegal');
    raise exception 'FAIL: active → death_verified was accepted directly — the transition map is open';
  exception when others then
    if position('invalid_lifecycle_transition' in SQLERRM) = 0 then
      raise exception 'FAIL: illegal transition raised the wrong error: %', SQLERRM;
    end if;
  end;
  begin
    perform public.apply_estate_lifecycle_transition(Y, 'released', null, 'harness-illegal');
    raise exception 'FAIL: a released transition was accepted';
  exception when others then
    if position('invalid_lifecycle_transition' in SQLERRM) = 0 then
      raise exception 'FAIL: released transition raised the wrong error: %', SQLERRM;
    end if;
  end;
  raise notice '  ok   transition map: active→death_verified refused; released refused (unreachable)';

  -- No client role holds ANY privilege on the three tables; direct reads fail as the client.
  select count(*) into n
    from information_schema.role_table_grants
   where table_schema = 'public'
     and table_name in ('estate_lifecycle', 'death_verification_cases', 'death_verification_evidence')
     and grantee in ('anon', 'authenticated');
  if n <> 0 then
    raise exception 'FAIL: % client-role table grant(s) on the death-verification tables', n;
  end if;
  v_res := harness_dv.attempt(BENE, 'select count(*) from public.death_verification_cases');
  if position('permission denied' in v_res) = 0 then
    raise exception 'FAIL: a beneficiary could query the case table: %', v_res;
  end if;
  v_res := harness_dv.attempt(STRANGER, 'select count(*) from public.estate_lifecycle');
  if position('permission denied' in v_res) = 0 then
    raise exception 'FAIL: a stranger could query the lifecycle table: %', v_res;
  end if;
  raise notice '  ok   zero client grants; direct table reads refused (case existence unlearnable)';

  if has_function_privilege('authenticated', 'public.estate_lifecycle_state(uuid)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.apply_estate_lifecycle_transition(uuid, text, uuid, text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.initiate_death_verification_case(uuid)', 'EXECUTE') then
    raise exception 'FAIL: an internal routine is client-executable';
  end if;
  if not has_function_privilege('authenticated', 'public.initiate_death_verification_case(uuid)', 'EXECUTE') then
    raise exception 'FAIL: initiation is not executable by authenticated (the gate lives INSIDE)';
  end if;
  raise notice '  ok   internal routines revoked; gated doors granted';

  -- ===============================================================================================
  -- 8 · AUDIT TRAIL — every mutation attributed, nothing sensitive recorded
  -- ===============================================================================================
  raise notice '8 · audit trail';

  -- The full expected trail for estate X, action by action, with the right actor every time.
  select count(*) into n from public.audit_logs
   where estate_id = X and action = 'death_case.initiated' and actor_id in (TRUSTEE_X, EXEC_X);
  if n <> 2 then
    raise exception 'FAIL: expected 2 attributed initiation audit rows on X, found %', n;
  end if;
  select count(*) into n from public.audit_logs
   where estate_id = X and action = 'death_case.cancelled' and actor_id = TRUSTEE_X;
  if n <> 1 then
    raise exception 'FAIL: cancellation audit missing or misattributed';
  end if;
  select count(*) into n from public.audit_logs
   where estate_id = X and action = 'death_case.evidence_attached' and actor_id = EXEC_X;
  if n <> 1 then
    raise exception 'FAIL: evidence-attached audit missing or misattributed';
  end if;
  select count(*) into n from public.audit_logs
   where estate_id = X and action = 'death_case.evidence_reviewed' and actor_id = ADMIN and source = 'admin';
  if n <> 1 then
    raise exception 'FAIL: evidence-review audit missing, misattributed, or not admin-sourced';
  end if;
  select count(*) into n from public.audit_logs
   where estate_id = X and action = 'death_case.attained_level_set' and actor_id = ADMIN;
  if n <> 2 then
    raise exception 'FAIL: expected 2 attained-level audit rows (kyc, enhanced_kyc), found %', n;
  end if;
  select count(*) into n from public.audit_logs
   where estate_id = X and action = 'death_case.verified' and actor_id = ADMIN
     and metadata ->> 'required_level' = 'enhanced_kyc'
     and metadata ->> 'attained_level' = 'enhanced_kyc';
  if n <> 1 then
    raise exception 'FAIL: the verification audit does not carry the policy basis (required/attained)';
  end if;
  select count(*) into n from public.audit_logs
   where estate_id = X and action = 'estate_lifecycle.transition';
  if n <> 4 then
    raise exception 'FAIL: expected 4 lifecycle transition audits on X '
      '(pending, active, pending, death_verified), found %', n;
  end if;
  select count(*) into n from public.audit_logs
   where action like 'death_case.%' and (actor_id is null or estate_id is null);
  if n <> 0 then
    raise exception 'FAIL: % death-case audit row(s) missing actor or estate attribution', n;
  end if;
  -- Nothing sensitive: no audit row names a document title or carries claimant identity beyond
  -- the actor column itself.
  select count(*) into n from public.audit_logs
   where action like 'death_case.%'
     and (metadata::text ilike '%DV evidence doc%' or metadata::text ilike '%initiated_by%');
  if n <> 0 then
    raise exception 'FAIL: an audit row leaked document titles or claimant identity into metadata';
  end if;
  raise notice '  ok   full attributed trail (2 initiations, cancel, evidence, review, 2 levels, verify, 4 transitions); nothing sensitive';

  -- ===============================================================================================
  -- 9 · POSITIVE CONTROL — the instrument can SEE an authorized change
  -- ===============================================================================================
  raise notice '9 · positive control';

  insert into public.estate_memberships (estate_id, user_id, role, status)
  values (X, STRANGER, 'beneficiary', 'approved');
  perform harness_dv.grant_inventory(X, OWNER_X, STRANGER, 'beneficiary', 'category_summary', 'immediately');
  v := harness_dv.composed(STRANGER, X);
  if v::text is not distinct from strg_before::text then
    raise exception 'FAIL[CONTROL]: an AUTHORIZED grant did not move the composed payload — the '
      'equivalence instrument cannot detect change and every firewall assertion above is vacuous';
  end if;
  raise notice '  ok   CONTROL: an authorized change moves the composed payload (the firewall could have failed)';

  raise notice ' ';
  raise notice 'ALL DEATH VERIFICATION ASSERTIONS PASSED';
end $dv$;

-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- PHASE 11-MB · FIDUCIARY ESTATE DISCOVERY — DISCOVERY MOVES, DISCLOSURE DOES NOT
-- ════════════════════════════════════════════════════════════════════════════════════════════════
--
-- The whole reason `get_my_fiduciary_estates()` exists is that a designation was undiscoverable, so
-- provisioning manufactured a beneficiary membership to make the estate appear in the selector. This
-- stage proves the replacement carries ONLY discovery: the same person, before and after a designation,
-- with every disclosure projection compared BYTE-IDENTICALLY and the two things that must move proven
-- to move. Both halves are mandatory — a negative control with no positive control cannot distinguish
-- "nothing leaked" from "the instrument sees nothing".
do $mb$
declare
  OWNER_F uuid; BENE_F uuid; DELE_F uuid; FID_F uuid; STRANGER_F uuid; F uuid;
  OWNER_Z uuid; FID_Z uuid; Z uuid;
  before_disc jsonb; after_disc jsonb; bene_before jsonb; bene_after jsonb;
  n int; v_cap text; v_name text; v_res text; v_keys text;
begin
  raise notice ' ';
  raise notice '11-MB · fiduciary estate discovery';

  insert into auth.users default values returning id into OWNER_F;
  insert into auth.users default values returning id into BENE_F;
  insert into auth.users default values returning id into DELE_F;
  insert into auth.users default values returning id into FID_F;
  insert into auth.users default values returning id into STRANGER_F;
  insert into public.estates (owner_id, name) values (OWNER_F, 'MB Estate F') returning id into F;
  insert into public.estate_memberships (estate_id, user_id, role, status) values
    (F, OWNER_F, 'primary_user', 'approved'),
    (F, BENE_F,  'beneficiary',  'approved'),
    (F, DELE_F,  'professional_delegate', 'approved');
  -- A FURNISHED estate: the disclosure comparison must run against real content, or "unchanged"
  -- would be a statement about an empty estate rather than about the firewall.
  -- Furnished exactly the way this suite already furnishes estate X, so the composed payload carries
  -- REAL disclosure. An all-error or all-empty payload satisfies byte-equivalence vacuously.
  insert into public.normalized_assets (estate_id, connection_id, institution_name, asset_group, balance_cents, currency)
  values (F, gen_random_uuid(), 'MB Northbank', 'cashBank', 3300000, 'USD');
  insert into public.documents (estate_id, title) values (F, 'MB will');
  perform harness_dv.grant_inventory(F, OWNER_F, BENE_F, 'beneficiary', 'category_summary', 'immediately');

  -- ── CONTROL: the routine exists and answers EMPTY for someone with no designation ──────────────
  -- An absent routine and an empty answer are different facts. PGRST202/42883 would surface here as a
  -- raised error, so reaching a count at all proves the routine is present.
  perform set_config('request.jwt.claim.sub', FID_F::text, true);
  set local role authenticated;
  select count(*) into n from public.get_my_fiduciary_estates();
  reset role;
  if n <> 0 then
    raise exception 'FAIL[control]: a user with no designation already enumerates % fiduciary estate(s)', n;
  end if;
  raise notice '  ok   CONTROL: the routine is present and answers EMPTY for a non-designee';

  -- ── BASELINE, captured before any designation exists ──────────────────────────────────────────
  -- ★ THE ALIAS IS `fe`, NOT `f`. A single-letter alias collides with this block's `F` estate
  -- variable and PL/pgSQL refuses the ambiguity outright — the same trap the release-safety suite
  -- records against `c`. Loud, and worth keeping loud.
  before_disc := harness_dv.composed(FID_F, F);
  bene_before := harness_dv.composed(BENE_F, F);
  perform set_config('request.jwt.claim.sub', FID_F::text, true);
  set local role authenticated;
  select (public.get_executor_workspace(F) ->> 'authorized') into v_res;
  reset role;
  if v_res <> 'false' then
    raise exception 'FAIL[baseline]: executor workspace already authorized before any designation (%)', v_res;
  end if;

  -- ── THE ONLY CHANGE: ONE ACTIVE DESIGNATION. No membership, no grant, no beneficiary row. ─────
  insert into public.estate_designations (estate_id, user_id, designation_type, status)
  values (F, FID_F, 'executor', 'active');

  -- ── POSITIVE CONTROL: discovery and workflow MUST move ────────────────────────────────────────
  perform set_config('request.jwt.claim.sub', FID_F::text, true);
  set local role authenticated;
  select count(*) into n from public.get_my_fiduciary_estates();
  select fe.estate_display_name, fe.capacity into v_name, v_cap
    from public.get_my_fiduciary_estates() fe where fe.estate_id = F;
  select (public.get_executor_workspace(F) ->> 'authorized') into v_res;
  reset role;
  if n <> 1 then
    raise exception 'FAIL[positive control]: designation granted but discovery returns % row(s)', n;
  end if;
  if v_cap <> 'executor' then
    raise exception 'FAIL: discovery reports capacity % for an executor designation', v_cap;
  end if;
  if v_name is distinct from 'MB Estate F' then
    raise exception 'FAIL: discovery reports display name % (expected the estate name)', v_name;
  end if;
  if v_res <> 'true' then
    raise exception 'FAIL[positive control]: designation granted but executor workspace answers %', v_res;
  end if;
  raise notice '  ok   POSITIVE CONTROL: discovery lists the estate once and the workspace authorizes';

  -- ── NEGATIVE CONTROL: every disclosure projection BYTE-IDENTICAL ──────────────────────────────
  after_disc := harness_dv.composed(FID_F, F);
  if after_disc is distinct from before_disc then
    raise exception 'FAIL: a designation moved the composed disclosure payload — discovery became '
      'disclosure. before=% after=%', before_disc, after_disc;
  end if;
  raise notice '  ok   NEGATIVE CONTROL: discovery/assets/net worth/documents/tier BYTE-IDENTICAL';

  -- The independently-held beneficiary must be untouched too: granting someone else a designation
  -- may not perturb a third party's disclosure.
  bene_after := harness_dv.composed(BENE_F, F);
  if bene_after is distinct from bene_before then
    raise exception 'FAIL: granting FID a designation changed the BENEFICIARY''s disclosure payload';
  end if;
  raise notice '  ok   an independent beneficiary''s disclosure is unchanged by another''s designation';

  -- ── NO MEMBERSHIP WAS MANUFACTURED ────────────────────────────────────────────────────────────
  if exists (select 1 from public.estate_memberships m where m.estate_id = F and m.user_id = FID_F) then
    raise exception 'FAIL: a designation produced an estate_memberships row';
  end if;
  if exists (select 1 from public.access_grants g where g.estate_id = F and g.grantee_user_id = FID_F) then
    raise exception 'FAIL: a designation produced an access grant';
  end if;
  raise notice '  ok   the designation created NO membership and NO grant';

  -- ── AUTHORIZATION MATRIX: only the caller's OWN active designations ───────────────────────────
  insert into auth.users default values returning id into OWNER_Z;
  insert into auth.users default values returning id into FID_Z;
  insert into public.estates (owner_id, name) values (OWNER_Z, 'MB Estate Z') returning id into Z;
  insert into public.estate_memberships (estate_id, user_id, role, status)
  values (Z, OWNER_Z, 'primary_user', 'approved');
  insert into public.estate_designations (estate_id, user_id, designation_type, status)
  values (Z, FID_Z, 'executor', 'active');

  for v_res, v_keys in
    select t.probe_uid::text, t.probe_cause
      from (values
        (OWNER_F,    'the estate OWNER, who holds no designation'),
        (BENE_F,     'a beneficiary'),
        (DELE_F,     'a professional delegate'),
        (STRANGER_F, 'a non-member')
      ) t(probe_uid, probe_cause)
  loop
    perform set_config('request.jwt.claim.sub', v_res, true);
    set local role authenticated;
    select count(*) into n from public.get_my_fiduciary_estates();
    reset role;
    if n <> 0 then
      raise exception 'FAIL: % enumerated % fiduciary estate(s)', v_keys, n;
    end if;
  end loop;
  raise notice '  ok   owner, beneficiary, delegate and stranger each enumerate NOTHING';

  -- Cross-estate isolation: FID_Z sees only Z, FID_F only F. Neither learns of the other.
  perform set_config('request.jwt.claim.sub', FID_Z::text, true);
  set local role authenticated;
  select count(*) into n from public.get_my_fiduciary_estates() fe where fe.estate_id = F;
  reset role;
  if n <> 0 then
    raise exception 'FAIL: a foreign designee enumerated another estate''s fiduciary relationship';
  end if;
  perform set_config('request.jwt.claim.sub', FID_F::text, true);
  set local role authenticated;
  select count(*) into n from public.get_my_fiduciary_estates();
  reset role;
  if n <> 1 then
    raise exception 'FAIL: cross-estate isolation broke FID_F''s own enumeration (% rows)', n;
  end if;
  raise notice '  ok   cross-estate isolated: each designee enumerates only their own estate';

  -- ── TWO INDEPENDENT REFUSALS FOR AN UNIDENTIFIED CALLER, ASSERTED SEPARATELY ──────────────────
  --
  -- ★ THE FIRST VERSION OF THIS CONFLATED THEM AND FAILED. `harness_dv.attempt(null, …)` runs as role
  -- `authenticated` with no `sub`, so it exercises the PREDICATE layer, not the GRANT layer — the call
  -- legitimately SUCCEEDS and returns zero rows. Asserting "it must error" was asserting the wrong
  -- layer, and passing would have meant the predicate was broken.
  --
  -- Layer 1 — the GRANT: role `anon` holds no EXECUTE at all.
  begin
    set local role anon;
    perform count(*) from public.get_my_fiduciary_estates();
    reset role;
    raise exception 'FAIL: role anon holds EXECUTE on get_my_fiduciary_estates';
  exception
    when insufficient_privilege then
      reset role;
      raise notice '  ok   layer 1 — role anon: permission denied (no EXECUTE)';
  end;

  -- Layer 2 — the PREDICATE: an authenticated session with no identity matches nothing. This is what
  -- would still hold if a grant were ever widened by mistake, which is why it is asserted on its own.
  perform set_config('request.jwt.claim.sub', '', true);
  set local role authenticated;
  select count(*) into n from public.get_my_fiduciary_estates();
  reset role;
  if n <> 0 then
    raise exception 'FAIL: an authenticated caller with NO identity enumerated % estate(s)', n;
  end if;
  raise notice '  ok   layer 2 — authenticated with no auth.uid(): EMPTY, not an error';

  -- ── REVOKED DESIGNATION DISAPPEARS ────────────────────────────────────────────────────────────
  update public.estate_designations set status = 'revoked'
   where estate_id = F and user_id = FID_F;
  perform set_config('request.jwt.claim.sub', FID_F::text, true);
  set local role authenticated;
  select count(*) into n from public.get_my_fiduciary_estates();
  select (public.get_executor_workspace(F) ->> 'authorized') into v_res;
  reset role;
  if n <> 0 then
    raise exception 'FAIL: a REVOKED designation is still enumerated (% rows)', n;
  end if;
  if v_res <> 'false' then
    raise exception 'FAIL: a revoked designee still holds the executor workspace (%)', v_res;
  end if;
  raise notice '  ok   a revoked designation vanishes from discovery AND from the workspace';

  -- ── DUAL CAPACITY ON ONE ESTATE STILL YIELDS ONE ROW ──────────────────────────────────────────
  -- A person may hold executor AND trustee (the unique index is per designation_type). Without the
  -- aggregate the selector would show the estate twice. The capacity must match the tiebreak
  -- `initiate_death_verification_case` uses, or the case history and the screen disagree.
  update public.estate_designations set status = 'active'
   where estate_id = F and user_id = FID_F;
  insert into public.estate_designations (estate_id, user_id, designation_type, status)
  values (F, FID_F, 'trustee', 'active');
  perform set_config('request.jwt.claim.sub', FID_F::text, true);
  set local role authenticated;
  select count(*) into n from public.get_my_fiduciary_estates();
  select fe.capacity into v_cap from public.get_my_fiduciary_estates() fe where fe.estate_id = F;
  reset role;
  if n <> 1 then
    raise exception 'FAIL: executor+trustee on one estate enumerates % rows (expected 1)', n;
  end if;
  if v_cap <> 'executor' then
    raise exception 'FAIL: dual capacity reports % — it must match initiate''s order-by tiebreak', v_cap;
  end if;
  raise notice '  ok   executor+trustee on one estate yields ONE row, capacity executor (matches initiate)';

  -- ── THE PAYLOAD CARRIES NOTHING BUT DISCOVERY ─────────────────────────────────────────────────
  -- Asserted against the RESOLVED column list, so a future added column fails here rather than
  -- shipping. Three columns, named.
  select string_agg(a.attname, ',' order by a.attnum) into v_keys
    from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
    join unnest(p.proargnames) with ordinality as a(attname, attnum) on true
   where ns.nspname = 'public' and p.proname = 'get_my_fiduciary_estates';
  if v_keys is distinct from 'estate_id,estate_display_name,capacity' then
    raise exception 'FAIL: the discovery payload column set changed to [%] — a new column must be '
      'reviewed as a disclosure decision, not added silently', v_keys;
  end if;
  raise notice '  ok   payload is exactly (estate_id, estate_display_name, capacity)';

  -- ── NO CALLER PARAMETER ───────────────────────────────────────────────────────────────────────
  if (select count(*) from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
       where ns.nspname = 'public' and p.proname = 'get_my_fiduciary_estates' and p.pronargs = 0) <> 1 then
    raise exception 'FAIL: get_my_fiduciary_estates takes an argument — a caller could enumerate '
      'another person''s fiduciary relationships';
  end if;
  raise notice '  ok   zero arguments: auth.uid() is the only subject';

  raise notice ' ';
  raise notice 'ALL 11-MB FIDUCIARY DISCOVERY ASSERTIONS PASSED';
end $mb$;

-- ════════════════════════════════════════════════════════════════════════════════════════════════
-- PHASE 11-MC · A FIDUCIARY INVITATION NO LONGER MANUFACTURES A DISCLOSURE CLASS
-- ════════════════════════════════════════════════════════════════════════════════════════════════
--
-- `provision_from_invitation` used to insert an approved `estate_memberships` row at the invitation's
-- `proposed_role` for EVERY acceptance, and `create_invitation` forces that to 'beneficiary' for
-- executor/trustee. So workflow capacity silently minted disclosure standing.
--
-- ★ THE FIXTURE IS ALSO THE OUTSTANDING-INVITATION TEST, AND THAT IS NOT A COINCIDENCE.
-- `proposed_role` is persisted at CREATE time, so an invitation minted BEFORE the correction is
-- byte-identical to one minted after: kind='executor', proposed_role='beneficiary'. Proving the
-- corrected provisioner ignores that stored value therefore proves outstanding invitations are fixed
-- too — there is no separate case to write, and no data migration to run.
do $mc$
declare
  OWNER_M uuid; FID_M uuid; BENE_M uuid; DELE_M uuid; M uuid;
  INV_FID uuid; INV_BENE uuid; INV_DUAL uuid; INV_DELE uuid;
  v_ret uuid; v_ret2 uuid; n int; v_state text;
  disc_before jsonb; disc_after jsonb; bene_before jsonb; bene_after jsonb;
begin
  raise notice ' ';
  raise notice '11-MC · fiduciary provisioning creates no membership';

  insert into auth.users default values returning id into OWNER_M;
  insert into auth.users default values returning id into FID_M;
  insert into auth.users default values returning id into BENE_M;
  insert into auth.users default values returning id into DELE_M;
  insert into public.estates (owner_id, name) values (OWNER_M, 'MC Estate') returning id into M;
  insert into public.estate_memberships (estate_id, user_id, role, status)
  values (M, OWNER_M, 'primary_user', 'approved');
  -- Furnished, so the disclosure comparison runs against real content rather than an empty estate.
  insert into public.normalized_assets (estate_id, connection_id, institution_name, asset_group, balance_cents, currency)
  values (M, gen_random_uuid(), 'MC Northbank', 'cashBank', 5100000, 'USD');
  insert into public.documents (estate_id, title) values (M, 'MC will');

  -- ── CONTROL: the corrected routine is the one under test ──────────────────────────────────────
  if (select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname='public' and p.proname='provision_from_invitation') not like '%v_is_fiduciary%' then
    raise exception 'FAIL[control]: the loaded provision_from_invitation is the PRE-correction body — '
      'every assertion below would be about the wrong routine';
  end if;
  raise notice '  ok   CONTROL: the corrected provisioner is loaded';

  -- ═══ A · EXECUTOR INVITATION → DESIGNATION ONLY ═══════════════════════════════════════════════
  -- Note proposed_role='beneficiary': exactly what create_invitation persists, and exactly what an
  -- invitation minted before the correction carries.
  insert into public.invitations
    (estate_id, invited_by, kind, proposed_role, status, expires_at, invitee_email)
  values (M, OWNER_M, 'executor', 'beneficiary', 'pending', now() + interval '14 days',
          'mc-fid@example.invalid')
  returning id into INV_FID;

  disc_before := harness_dv.composed(FID_M, M);
  perform set_config('request.jwt.claim.sub', FID_M::text, true);
  set local role authenticated;
  select (public.get_executor_workspace(M) ->> 'authorized') into v_state;
  reset role;
  if v_state <> 'false' then
    raise exception 'FAIL[baseline]: the invitee already holds the executor workspace';
  end if;

  v_ret := public.provision_from_invitation(INV_FID, FID_M);

  -- NO MEMBERSHIP, and the return value says so rather than pointing at one.
  if exists (select 1 from public.estate_memberships em where em.estate_id = M and em.user_id = FID_M) then
    raise exception 'FAIL: an executor invitation manufactured an estate_memberships row';
  end if;
  if v_ret is not null then
    raise exception 'FAIL: provision_from_invitation returned a membership id (%) for a fiduciary-only '
      'acceptance — the callers would report an approved membership that does not exist', v_ret;
  end if;
  if exists (select 1 from public.access_grants g where g.estate_id = M and g.grantee_user_id = FID_M) then
    raise exception 'FAIL: an executor invitation produced a disclosure grant';
  end if;
  raise notice '  ok   executor invitation: NO membership, NO grant, NULL membership id returned';

  -- THE DESIGNATION IS STAMPED — the half that must survive the correction.
  select count(*) into n from public.estate_designations d
   where d.estate_id = M and d.user_id = FID_M and d.designation_type = 'executor' and d.status = 'active';
  if n <> 1 then
    raise exception 'FAIL: the designation was not stamped (% active executor rows) — a correction that '
      'removed BOTH side effects leaves a fiduciary with neither authority', n;
  end if;
  if not exists (select 1 from public.estate_designations d
                  where d.estate_id = M and d.user_id = FID_M and d.source_invitation_id = INV_FID) then
    raise exception 'FAIL: source_invitation_id provenance was lost';
  end if;
  raise notice '  ok   the designation IS stamped, with source_invitation provenance';

  -- POSITIVE CONTROL: workflow and discovery move.
  perform set_config('request.jwt.claim.sub', FID_M::text, true);
  set local role authenticated;
  select (public.get_executor_workspace(M) ->> 'authorized') into v_state;
  select count(*) into n from public.get_my_fiduciary_estates() fe where fe.estate_id = M;
  reset role;
  if v_state <> 'true' then
    raise exception 'FAIL[positive control]: the workspace still refuses after a valid designation (%)', v_state;
  end if;
  if n <> 1 then
    raise exception 'FAIL[positive control]: fiduciary discovery does not list the estate (% rows)', n;
  end if;
  raise notice '  ok   POSITIVE CONTROL: workspace authorizes and discovery lists the estate';

  -- NEGATIVE CONTROL: disclosure byte-identical.
  disc_after := harness_dv.composed(FID_M, M);
  if disc_after is distinct from disc_before then
    raise exception 'FAIL: accepting a fiduciary invitation moved the composed disclosure payload — '
      'workflow authority became disclosure authority';
  end if;
  raise notice '  ok   NEGATIVE CONTROL: every disclosure projection BYTE-IDENTICAL';

  -- IDEMPOTENT REPLAY: no duplicate designation, still no membership.
  v_ret2 := public.provision_from_invitation(INV_FID, FID_M);
  select count(*) into n from public.estate_designations d
   where d.estate_id = M and d.user_id = FID_M and d.designation_type = 'executor' and d.status = 'active';
  if n <> 1 then
    raise exception 'FAIL: a replayed acceptance created % active designations', n;
  end if;
  if v_ret2 is not null or exists (select 1 from public.estate_memberships em
                                    where em.estate_id = M and em.user_id = FID_M) then
    raise exception 'FAIL: a replayed fiduciary acceptance manufactured a membership';
  end if;
  raise notice '  ok   replay is idempotent: one designation, still no membership';

  -- ═══ A2 · A TRUSTEE INVITATION BEHAVES IDENTICALLY ═══════════════════════════════════════════
  --
  -- ★ ADDED BECAUSE A MUTATION SURVIVED. `p11mc-trustee-still-forces-beneficiary` narrowed the gate to
  -- `in ('executor')` alone and NOTHING failed: every assertion above uses an executor invitation, so
  -- half the fiduciary vocabulary was corrected and half was not, and the suite could not tell. The two
  -- capacities must be proven separately or "fiduciary" means whichever one the fixture happened to use.
  declare
    TRU_M uuid; INV_TRU uuid; v_tret uuid;
  begin
    insert into auth.users default values returning id into TRU_M;
    insert into public.invitations
      (estate_id, invited_by, kind, proposed_role, status, expires_at, invitee_email)
    values (M, OWNER_M, 'trustee', 'beneficiary', 'pending', now() + interval '14 days',
            'mc-tru@example.invalid')
    returning id into INV_TRU;

    v_tret := public.provision_from_invitation(INV_TRU, TRU_M);

    if exists (select 1 from public.estate_memberships em where em.estate_id = M and em.user_id = TRU_M) then
      raise exception 'FAIL: a TRUSTEE invitation manufactured an estate_memberships row';
    end if;
    if v_tret is not null then
      raise exception 'FAIL: a trustee acceptance returned a membership id (%)', v_tret;
    end if;
    if not exists (select 1 from public.estate_designations d
                    where d.estate_id = M and d.user_id = TRU_M
                      and d.designation_type = 'trustee' and d.status = 'active') then
      raise exception 'FAIL: the trustee designation was not stamped';
    end if;
    perform set_config('request.jwt.claim.sub', TRU_M::text, true);
    set local role authenticated;
    select (public.get_executor_workspace(M) ->> 'authorized') into v_state;
    select count(*) into n from public.get_my_fiduciary_estates() fe where fe.estate_id = M;
    reset role;
    if v_state <> 'true' or n <> 1 then
      raise exception 'FAIL: a trustee designee is not workflow-authorized/discoverable (auth=%, rows=%)',
        v_state, n;
    end if;
    raise notice '  ok   TRUSTEE invitation: no membership, designation stamped, workflow reachable';
  end;

  -- ═══ B · A BENEFICIARY INVITATION IS UNTOUCHED — the control on the whole change ══════════════
  insert into public.invitations
    (estate_id, invited_by, kind, proposed_role, status, expires_at, invitee_email)
  values (M, OWNER_M, 'beneficiary', 'beneficiary', 'pending', now() + interval '14 days',
          'mc-bene@example.invalid')
  returning id into INV_BENE;
  v_ret := public.provision_from_invitation(INV_BENE, BENE_M);
  if v_ret is null then
    raise exception 'FAIL[control]: a BENEFICIARY invitation stopped creating a membership — the '
      'correction leaked into the non-fiduciary path';
  end if;
  if (select em.role from public.estate_memberships em where em.id = v_ret) <> 'beneficiary' then
    raise exception 'FAIL[control]: a beneficiary invitation provisioned the wrong role';
  end if;
  raise notice '  ok   CONTROL: a beneficiary invitation still provisions its membership';

  -- A professional-delegate invitation likewise.
  insert into public.invitations
    (estate_id, invited_by, kind, proposed_role, status, expires_at, invitee_email)
  values (M, OWNER_M, 'professional_delegate', 'professional_delegate', 'pending',
          now() + interval '14 days', 'mc-dele@example.invalid')
  returning id into INV_DELE;
  if public.provision_from_invitation(INV_DELE, DELE_M) is null then
    raise exception 'FAIL[control]: a professional-delegate invitation stopped creating a membership';
  end if;
  if (select em.role from public.estate_memberships em where em.estate_id = M and em.user_id = DELE_M)
     <> 'professional_delegate' then
    raise exception 'FAIL[control]: a delegate invitation provisioned the wrong role';
  end if;
  raise notice '  ok   CONTROL: a professional-delegate invitation still provisions its membership';

  -- ═══ C · DUAL ROLE — an independent access class is PRESERVED, capacity is ADDED ══════════════
  bene_before := harness_dv.composed(BENE_M, M);
  perform harness_dv.grant_inventory(M, OWNER_M, BENE_M, 'beneficiary', 'category_summary', 'immediately');
  bene_before := harness_dv.composed(BENE_M, M);   -- re-captured WITH the grant, so it is non-trivial

  insert into public.invitations
    (estate_id, invited_by, kind, proposed_role, status, expires_at, invitee_email)
  values (M, OWNER_M, 'executor', 'beneficiary', 'pending', now() + interval '14 days',
          'mc-dual@example.invalid')
  returning id into INV_DUAL;
  v_ret := public.provision_from_invitation(INV_DUAL, BENE_M);

  -- The pre-existing membership is REPORTED, not replaced, and not duplicated.
  select count(*) into n from public.estate_memberships em where em.estate_id = M and em.user_id = BENE_M;
  if n <> 1 then
    raise exception 'FAIL: the dual-role recipient holds % membership rows', n;
  end if;
  if (select em.role from public.estate_memberships em where em.estate_id = M and em.user_id = BENE_M)
     <> 'beneficiary' then
    raise exception 'FAIL: a fiduciary acceptance changed an independently-held access class';
  end if;
  if v_ret is null then
    raise exception 'FAIL: the existing membership was not reported for a dual-role acceptance';
  end if;
  if not exists (select 1 from public.estate_designations d
                  where d.estate_id = M and d.user_id = BENE_M and d.status = 'active') then
    raise exception 'FAIL: the dual-role recipient did not gain fiduciary capacity';
  end if;

  bene_after := harness_dv.composed(BENE_M, M);
  if bene_after is distinct from bene_before then
    raise exception 'FAIL: gaining a designation changed an existing beneficiary''s disclosure payload';
  end if;
  raise notice '  ok   DUAL ROLE: beneficiary disclosure BYTE-IDENTICAL, fiduciary capacity added';

  perform set_config('request.jwt.claim.sub', BENE_M::text, true);
  set local role authenticated;
  select (public.get_executor_workspace(M) ->> 'authorized') into v_state;
  reset role;
  if v_state <> 'true' then
    raise exception 'FAIL: the dual-role recipient cannot reach the executor workspace (%)', v_state;
  end if;
  raise notice '  ok   DUAL ROLE: both authorities are live at once';

  -- ═══ C2 · PROFESSIONAL DELEGATE + EXECUTOR — the access class must not be REWRITTEN ═══════════
  --
  -- ★ ADDED BECAUSE A MUTATION SURVIVED. `p11mc-fiduciary-replaces-existing-membership` rewrote the
  -- existing membership's role to the invitation's `proposed_role` ('beneficiary') and NOTHING failed:
  -- the dual-role case above uses someone who is ALREADY a beneficiary, so the overwrite was a no-op.
  -- The fixture that can observe it is a DELEGATE gaining fiduciary capacity — a role the overwrite
  -- would silently downgrade. Anchoring on the case that interleaves is the whole rule.
  declare
    INV_DD uuid; v_dret uuid; dele_before jsonb; dele_after jsonb;
  begin
    perform harness_dv.grant_inventory(M, OWNER_M, DELE_M, 'professional_delegate', 'category_summary', 'immediately');
    dele_before := harness_dv.composed(DELE_M, M);

    insert into public.invitations
      (estate_id, invited_by, kind, proposed_role, status, expires_at, invitee_email)
    values (M, OWNER_M, 'executor', 'beneficiary', 'pending', now() + interval '14 days',
            'mc-dd@example.invalid')
    returning id into INV_DD;

    v_dret := public.provision_from_invitation(INV_DD, DELE_M);

    if (select em.role from public.estate_memberships em where em.estate_id = M and em.user_id = DELE_M)
       <> 'professional_delegate' then
      raise exception 'FAIL: accepting a fiduciary invitation REWROTE an independently-held '
        'professional_delegate access class';
    end if;
    select count(*) into n from public.estate_memberships em where em.estate_id = M and em.user_id = DELE_M;
    if n <> 1 then
      raise exception 'FAIL: the delegate now holds % membership rows', n;
    end if;
    if not exists (select 1 from public.estate_designations d
                    where d.estate_id = M and d.user_id = DELE_M and d.status = 'active') then
      raise exception 'FAIL: the delegate did not gain fiduciary capacity';
    end if;

    dele_after := harness_dv.composed(DELE_M, M);
    /**
     * ★ THE DISCLOSURE SUBSET, NOT THE WHOLE PAYLOAD — AND MY FIRST VERSION GOT THIS WRONG.
     *
     * `harness_dv.composed` includes `workspace` (`get_professional_workspace`), and 11-H established
     * that a designation legitimately ADDS A CAPACITY there without changing the relationship or the
     * tier. So a whole-payload equality assertion failed for the right reason and the wrong claim: it
     * called a documented, correct change a disclosure leak.
     *
     * The invariant is narrower and sharper: every DISCLOSURE projection is byte-identical, while the
     * capacity list is expected to move. Both halves are asserted, because "nothing changed" with no
     * positive control cannot tell a firewall from a broken instrument.
     */
    if (dele_after - 'workspace') is distinct from (dele_before - 'workspace') then
      raise exception 'FAIL: a designation changed an existing DELEGATE''s DISCLOSURE payload '
        '(discovery/assets/net worth/documents/readiness)';
    end if;
    if dele_after -> 'workspace' is not distinct from dele_before -> 'workspace' then
      raise exception 'FAIL[positive control]: the delegate''s workspace did NOT change — the capacity '
        'was not added, so the equality assertion above proves nothing';
    end if;
    raise notice '  ok   DELEGATE + EXECUTOR: disclosure BYTE-IDENTICAL, capacity added to the workspace';
  end;

  -- ═══ D · NO FIDUCIARY VOCABULARY EVER LANDS IN A MEMBERSHIP ROLE ══════════════════════════════
  if exists (select 1 from public.estate_memberships em
              where em.estate_id = M and em.role in ('executor', 'trustee')) then
    raise exception 'FAIL: a fiduciary capacity was written into a membership role';
  end if;
  raise notice '  ok   no membership row anywhere carries executor/trustee';

  raise notice ' ';
  raise notice 'ALL 11-MC PROVISIONING ASSERTIONS PASSED';
end $mc$;

-- ══════════════════════════════════════════════════════════════════════════════════════════════════
-- §11-MF · THE CANCEL HANDLE IS REACHABLE, AND THE ADVISORY LIST STOPS OVER-PROMISING
--
-- ★ TWO DEFECTS, ONE ROOT: the workspace answered questions about a case without ever naming it.
--
--   1. `cancel_death_verification_case(p_case uuid)` takes a CASE id. The only routine that ever gave
--      a fiduciary one was `initiate`, as its return value. Every READ omitted it — so an initiator
--      who restarted the app could never cancel the process they started, and no product path could
--      recover the handle. Initiation without cancellation, from the user's side.
--
--   2. `attach_evidence` and `cancel_verification` were emitted as ONE literal, but they do not share
--      a gate: attach needs any active executor, cancel needs `initiated_by = auth.uid()`. So a
--      co-fiduciary was offered a cancel the door refuses.
--
-- ★ THE LOAD-BEARING ASSERTION IS E · the initiator cancels using the id READ FROM THE WORKSPACE,
--   never from `initiate`'s return value. That is the defect reproduced and closed; every other
--   assertion here is scaffolding for it.
-- ══════════════════════════════════════════════════════════════════════════════════════════════════
do $mf$
declare
  OWNER_F2 uuid; EXEC_A uuid; EXEC_B uuid; F2 uuid;
  v_case uuid; v_read_case uuid; v_res text; v_json jsonb; v_json_b jsonb;
begin
  raise notice ' ';
  raise notice '11-MF · cancel handle reachable + advisory list scoped';

  -- ── CONTROL: the corrected routine is loaded, or every assertion below is about the wrong body ──
  if (select prosrc from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname='public' and p.proname='get_executor_workspace') not like '%v_is_initiator%' then
    raise exception 'FAIL[control]: the loaded get_executor_workspace is the PRE-correction body';
  end if;
  raise notice '  ok   CONTROL: the corrected workspace routine is loaded';

  insert into auth.users default values returning id into OWNER_F2;
  insert into auth.users default values returning id into EXEC_A;
  insert into auth.users default values returning id into EXEC_B;
  insert into public.estates (owner_id, name) values (OWNER_F2, 'MF Estate') returning id into F2;
  insert into public.estate_memberships (estate_id, user_id, role, status)
  values (F2, OWNER_F2, 'primary_user', 'approved');

  -- TWO active executors on one estate. This is the fixture the old code could not distinguish.
  insert into public.estate_designations (estate_id, user_id, designation_type, status)
  values (F2, EXEC_A, 'executor', 'active'), (F2, EXEC_B, 'executor', 'active');

  -- ═══ A · NO CASE ⇒ NO HANDLE, NO INITIATOR CLAIM, NO CANCEL OFFER ═══════════════════════════════
  perform set_config('request.jwt.claim.sub', EXEC_A::text, true);
  set local role authenticated;
  select public.get_executor_workspace(F2) into v_json;
  reset role;

  if (v_json -> 'verification' -> 'case_id') is distinct from 'null'::jsonb then
    raise exception 'FAIL: a case_id was published with no case in existence';
  end if;
  if (v_json -> 'verification' ->> 'is_initiator') <> 'false' then
    raise exception 'FAIL: is_initiator is not fail-closed when no case exists';
  end if;
  if v_json -> 'actions' @> '["cancel_verification"]'::jsonb then
    raise exception 'FAIL: cancel offered with no case';
  end if;
  -- Positive control: the instrument CAN see this array, so the absence above means something.
  if not (v_json -> 'actions' @> '["initiate_verification"]'::jsonb) then
    raise exception 'FAIL[positive control]: initiate_verification absent — the actions list is not '
      'being read at all, so every absence assertion here is vacuous';
  end if;
  raise notice '  ok   no case: case_id null, is_initiator false, no cancel offer (initiate IS offered)';

  -- ═══ B · THE INITIATOR GETS THE HANDLE AND THE OFFER ════════════════════════════════════════════
  perform set_config('request.jwt.claim.sub', EXEC_A::text, true);
  set local role authenticated;
  select public.initiate_death_verification_case(F2) into v_case;
  select public.get_executor_workspace(F2) into v_json;
  reset role;

  if v_case is null then
    raise exception 'FAIL[precondition]: initiation returned no case';
  end if;
  select (v_json -> 'verification' ->> 'case_id')::uuid into v_read_case;
  if v_read_case is distinct from v_case then
    raise exception 'FAIL: the workspace case_id (%) does not match the initiated case (%)',
      v_read_case, v_case;
  end if;
  if (v_json -> 'verification' ->> 'is_initiator') <> 'true' then
    raise exception 'FAIL: the initiator is not told they are the initiator';
  end if;
  if not (v_json -> 'actions' @> '["cancel_verification"]'::jsonb) then
    raise exception 'FAIL: the initiator is not offered cancel';
  end if;
  if not (v_json -> 'actions' @> '["attach_evidence"]'::jsonb) then
    raise exception 'FAIL: the initiator is not offered attach';
  end if;
  raise notice '  ok   initiator: case_id matches, is_initiator true, cancel + attach offered';

  -- ═══ C · THE CO-EXECUTOR GETS ATTACH BUT NOT CANCEL, AND NO HANDLE ══════════════════════════════
  perform set_config('request.jwt.claim.sub', EXEC_B::text, true);
  set local role authenticated;
  select public.get_executor_workspace(F2) into v_json_b;
  reset role;

  if (v_json_b ->> 'authorized') <> 'true' then
    raise exception 'FAIL[precondition]: the co-executor is not authorized, so C proves nothing';
  end if;
  if v_json_b -> 'actions' @> '["cancel_verification"]'::jsonb then
    raise exception 'FAIL: a NON-INITIATOR was offered cancel — the over-promise is back';
  end if;
  if not (v_json_b -> 'actions' @> '["attach_evidence"]'::jsonb) then
    raise exception 'FAIL: the co-executor lost attach — the two gates were conflated in the other '
      'direction, which is a regression, not a fix';
  end if;
  if (v_json_b -> 'verification' -> 'case_id') is distinct from 'null'::jsonb then
    raise exception 'FAIL: a non-initiator was handed the case handle';
  end if;
  if (v_json_b -> 'verification' ->> 'is_initiator') <> 'false' then
    raise exception 'FAIL: a non-initiator is told they initiated';
  end if;
  -- The co-executor still learns the case EXISTS. That is unchanged and deliberate.
  if (v_json_b -> 'verification' ->> 'state') <> 'open' then
    raise exception 'FAIL[precondition]: the co-executor cannot see the case state, so the scoping '
      'assertions above are measuring a refusal rather than a scoped payload';
  end if;
  raise notice '  ok   co-executor: attach offered, cancel NOT offered, no handle, state still visible';

  -- ═══ D · NO THIRD-PARTY IDENTITY LEAKS THROUGH THE NEW FIELDS ═══════════════════════════════════
  if v_json_b::text like '%' || EXEC_A::text || '%' then
    raise exception 'FAIL: the initiator''s uid appears in the co-executor''s payload';
  end if;
  if v_json_b::text like '%' || OWNER_F2::text || '%' then
    raise exception 'FAIL: the owner''s uid appears in the co-executor''s payload';
  end if;
  raise notice '  ok   no third-party uid in the co-executor payload';

  -- ═══ E · ★ THE DEFECT, CLOSED: CANCEL FROM A READ HANDLE ════════════════════════════════════════
  -- Deliberately uses v_read_case — the id obtained from get_executor_workspace — NOT v_case from
  -- initiate. Before this change v_read_case did not exist, so this statement was unwritable.
  v_res := harness_dv.attempt(EXEC_A, format('select public.cancel_death_verification_case(%L)', v_read_case));
  if v_res <> 'OK' then
    raise exception 'FAIL: the initiator could not cancel using the handle the workspace published: %', v_res;
  end if;
  raise notice '  ok   ★ initiator cancelled using the WORKSPACE-published handle, not initiate''s return';

  -- ═══ F · THE DOOR IS STILL THE BOUNDARY, NOT THE LIST ═══════════════════════════════════════════
  -- Re-open, then prove the co-executor is refused even holding the real id. Scoping the advisory list
  -- must not be mistaken for the security control; if the list were the only defence, this passes while
  -- the system is wide open.
  perform set_config('request.jwt.claim.sub', EXEC_A::text, true);
  set local role authenticated;
  select public.initiate_death_verification_case(F2) into v_case;
  reset role;

  v_res := harness_dv.attempt(EXEC_B, format('select public.cancel_death_verification_case(%L)', v_case));
  if v_res not like 'ERR:%not_authorized%' then
    raise exception 'FAIL: a non-initiator holding the real case id was not refused by the door: %', v_res;
  end if;
  raise notice '  ok   the door refuses a non-initiator holding the real id (list is advisory only)';

  -- Restore: leave no open case behind, exactly as the fixture-integrity section expects.
  v_res := harness_dv.attempt(EXEC_A, format('select public.cancel_death_verification_case(%L)', v_case));
  if v_res <> 'OK' then
    raise exception 'FAIL[teardown]: could not cancel the re-opened case: %', v_res;
  end if;
  if exists (select 1 from public.death_verification_cases c
              where c.estate_id = F2 and c.status = 'open') then
    raise exception 'FAIL[teardown]: an open case survived §11-MF';
  end if;
  raise notice '  ok   no open case left behind';

  raise notice ' ';
  raise notice 'ALL 11-MF ASSERTIONS PASSED';
end $mf$;
