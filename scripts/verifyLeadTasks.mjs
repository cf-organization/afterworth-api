#!/usr/bin/env node
/**
 * LEAD TASKS (Block 5) — local verification (migration 0077).
 * ════════════════════════════════════════════════════════════════════════════════════════════════
 * Builds a throwaway Postgres container by the documented fresh install (db/bootstrap/README.md):
 * platform shim → db/bootstrap in numeric order → EVERY db/migrations/0061+ in numeric order. 0077 is
 * applied where it belongs — after 0076, before 0078 — and the task rules are then proven on the whole
 * schema, 0075, 0076, 0078, 0080 and 0082 included. It seeds SYNTHETIC people (fixed uuids, example.test
 * addresses — nobody real),
 * releases the estate the way the 0073 verifier does (an `estate_lifecycle` row in state 'released'),
 * and drives leads through 0073's REAL routines before proving what docs/lead-tasks.md says: who may
 * create, see and act on a task; the one byte-identical refusal; that every change of a lead's
 * assignee is a new assignment (Avery → Blake → Avery included), so a create aimed at a hand-off that
 * no longer exists writes nothing and a former assignee — even one assigned back — never acts on old
 * tasks, also for a save already waiting on the lock; that a completed task is immutable; that the
 * reporter never sees a finding; the version and state rules; and that a task changes nothing else —
 * no Vault access, no document in any response, no lead status, asset, total or recovery.
 *
 * ★ auth.uid() READS A SESSION SETTING — verification-only. Every call is its own psql connection.
 * ★ THE ROLLBACK IS HELD TO A CONTROL. A second throwaway container is built from the same sources with
 *   ONLY 0077 left out; after the runbook's rollback the database must have the same routine and table
 *   snapshot as that control, so "everything else as before" includes 0078, 0080 and 0082.
 * ★ THE FIXTURE LEAD IS CONFIRMED ON A DOCUMENT THE EXECUTOR CAN OPEN THROUGH THE VAULT (an owner document,
 *   a full-detail grant and the owner's file-view approval). Since 0082 an executor's own claim-evidence
 *   upload does not confirm a lead.
 * ★ IT CANNOT BE POINTED AT A REAL DATABASE. It talks only to the containers it created (aw-b5-…),
 *   through `docker exec`, and removes them in `finally`.
 * ★ EXITS 2 WITHOUT DOCKER. ★ POSITIVE CONTROLS FIRST.
 *
 * Usage: node scripts/verifyLeadTasks.mjs [--keep] [--migration <alternative 0077>] [--mutants [--shard k/n] [--only <text>]]
 */
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';

for (const f of ['--database-url', '--db-url', '--project-ref', '--linked', '--remote', '--production', '--host', '--dsn']) {
  if (process.argv.some((a) => a.split('=')[0] === f)) { console.error(`REFUSED — ${f} is not accepted. This verification only ever targets a container it creates itself.`); process.exit(2); }
}
const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), '..');
const BOOT = join(ROOT, 'db/bootstrap');
const MIGS = readdirSync(join(ROOT, 'db/migrations'));
/** The documented order: every migration from 0061, by number. */
const ORDER = MIGS.filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= 61).sort();
const find = (prefix) => { const f = MIGS.find((m) => m.startsWith(prefix)); if (!f) throw new Error(`migration ${prefix}* not found`); return join(ROOT, 'db/migrations', f); };
const migArg = process.argv.indexOf('--migration');
const M0077 = migArg >= 0 && process.argv[migArg + 1] ? resolve(process.argv[migArg + 1]) : find('0077_');
const say = (m) => console.log(m);
const RUNBOOK = join(ROOT, 'docs/lead-tasks.md');
const runbookSql = (marker) => { const m = [...readFileSync(RUNBOOK, 'utf8').matchAll(/```sql\n([\s\S]*?)```/g)].map((x) => x[1]).filter((b) => b.startsWith(`-- ${marker}`)); if (m.length !== 1) throw new Error(`runbook block "${marker}" found ${m.length} times`); return m[0]; };

const PRE = "  if t.id is null or l.id is null or t.assignee_id is distinct from v_uid or l.assigned_professional_id is distinct from v_uid\n     or l.assignment_epoch is distinct from t.assignment_epoch\n     or public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional' then\n    raise exception 'task_not_found' using errcode = 'P0001';\n  end if;\n\n  perform public.asset_leads_take_lock(t.estate_id);";
const POST = "  -- AFTER the locks: the same question, on the rows as they are now.\n  if t.id is null or l.id is null or t.assignee_id is distinct from v_uid or l.assigned_professional_id is distinct from v_uid\n     or l.assignment_epoch is distinct from t.assignment_epoch\n     or public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional' then\n    raise exception 'task_not_found' using errcode = 'P0001';\n  end if;";
const COND = "t.assignee_id is distinct from v_uid or l.assigned_professional_id is distinct from v_uid\n     or l.assignment_epoch is distinct from t.assignment_epoch\n     or public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional'";
const EPOCH_LINE = "\n     or l.assignment_epoch is distinct from t.assignment_epoch";
const ASSIGN_CHECK = "  if (a.o_lead).assigned_professional_id is distinct from p_expected_assignee\n     or (a.o_lead).assignment_epoch is distinct from p_assignment then\n    raise exception 'assignment_changed' using errcode = 'P0001';\n  end if;\n";
const CREATE_AUDIT = "  perform public.write_audit('asset_lead.task_created', 'asset_lead_tasks', v_id, (a.o_lead).estate_id,\n    jsonb_build_object('task_id', v_id, 'lead_id', p_lead_id, 'assignee_id', (a.o_lead).assigned_professional_id,\n                       'assignment', (a.o_lead).assignment_epoch));\n";
const PROF_WHERE = "     where t.estate_id = p_estate_id\n       and t.assignee_id = v_uid\n       and l.assigned_professional_id = v_uid\n       and l.assignment_epoch = t.assignment_epoch;";
const LIST_GATE = "  if v_role is null or v_role not in ('executor', 'professional') then";
const SAVE_AUDIT = "jsonb_build_object('task_id', t.id, 'lead_id', t.lead_id, 'version', t.version));\n  return jsonb_build_object('version', t.version, 'result', 'saved');";
const COMPLETE_UPDATE = "  update public.asset_lead_tasks\n     set status = 'completed', completed_by = auth.uid(), completed_at = now(), version = version + 1\n   where id = t.id\n  returning * into t;";

// ── --mutants: each deliberately broken copy of 0077 must make this same verification FAIL (exit 1) ──
if (process.argv.includes('--mutants')) {
  const src = readFileSync(find('0077_'), 'utf8');
  const R = (a, b) => (s) => s.replace(a, b);
  const both = (a, b) => (s) => s.split(a).join(b);
  const MUTANTS = [
    // ── the task door ──
    ['the door admits any professional of the estate (assignee-only gate weakened)', both(COND, "public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional'")],
    // With the assignment number in the rule, "the lead's assignee is the caller" alone is REDUNDANT (an
    // unchanged number means an unchanged assignee), as is "the task's assignee is the caller" alone. Each
    // was run and survived as an EQUIVALENT mutant; the mutants below remove the whole current-assignment
    // test, which is the rule that matters.
    ['the current-assignment re-check is removed (a former assignee keeps acting)', both(" or l.assigned_professional_id is distinct from v_uid" + EPOCH_LINE + "\n", '\n')],
    ['the task assignee and assignment are not checked (any current assignee of the lead may act)', (s) => s.split('t.assignee_id is distinct from v_uid or ').join('').split(EPOCH_LINE).join('')],
    ['the assignment number is ignored in the task door (an old task is hers again after assign-back)', both(EPOCH_LINE, '')],
    ['the re-check runs only BEFORE the locks, not after', R(POST, '')],
    ['the re-check runs only AFTER the locks (an outsider queues on the estate lock)', R(PRE, '  perform public.asset_leads_take_lock(t.estate_id);')],
    ['the executor may act on a task', both(COND, `(${COND}) and public.asset_lead_role(t.estate_id, v_uid) is distinct from 'executor'`)],
    ['a former assignee is told the task was reassigned', R(PRE, "  if t.assignee_id = v_uid and l.assigned_professional_id is distinct from v_uid then raise exception 'task_reassigned' using errcode = 'P0001'; end if;\n" + PRE)],
    ['a nonexistent task is told apart', R(PRE, "  if t.id is null then raise exception 'no_such_task' using errcode = 'P0001'; end if;\n" + PRE)],
    ['leads being closed is not checked for an action', R("  if not public.asset_leads_open(t.estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n  return t;", '  return t;')],
    ['the professional role is not required (a revoked professional who is still the assignee may act)', both(EPOCH_LINE + "\n     or public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional' then", EPOCH_LINE + ' then')],
    // ── finding and completion ──
    ['the version is not checked on save', (s) => s.replace("  t := public.asset_lead_task_for_action(p_task_id);\n  if p_expected_version is distinct from t.version then\n    raise exception 'task_changed' using errcode = 'P0001';\n  end if;\n  if t.status <> 'open' then\n    raise exception 'task_wrong_state' using errcode = 'P0001';\n  end if;\n  if v_text is null then", "  t := public.asset_lead_task_for_action(p_task_id);\n  if t.status <> 'open' then\n    raise exception 'task_wrong_state' using errcode = 'P0001';\n  end if;\n  if v_text is null then")],
    ['the version is not checked on complete', (s) => s.replace("  t := public.asset_lead_task_for_action(p_task_id);\n  if p_expected_version is distinct from t.version then\n    raise exception 'task_changed' using errcode = 'P0001';\n  end if;\n  if t.status <> 'open' then\n    raise exception 'task_wrong_state' using errcode = 'P0001';\n  end if;\n  if t.finding is null then", "  t := public.asset_lead_task_for_action(p_task_id);\n  if t.status <> 'open' then\n    raise exception 'task_wrong_state' using errcode = 'P0001';\n  end if;\n  if t.finding is null then")],
    ['a save does not bump the version', R("set finding = v_text, finding_updated_at = now(), version = version + 1", 'set finding = v_text, finding_updated_at = now(), version = version')],
    ['a completed task can still be saved', (s) => s.replace("  if t.status <> 'open' then\n    raise exception 'task_wrong_state' using errcode = 'P0001';\n  end if;\n  if v_text is null then", '  if v_text is null then')],
    ['a completed task can be completed again', (s) => s.replace("  if t.status <> 'open' then\n    raise exception 'task_wrong_state' using errcode = 'P0001';\n  end if;\n  if t.finding is null then", '  if t.finding is null then')],
    ['a task can be completed without a finding', R("  if t.finding is null then\n    raise exception 'finding_required' using errcode = 'P0001';\n  end if;\n", '')],
    ['the finding is not trimmed', R("v_text text := nullif(btrim(coalesce(p_finding, '')), '');", "v_text text := nullif(coalesce(p_finding, ''), '');")],
    ['a 2001-character finding is accepted (truncated)', R("  if char_length(v_text) > 2000 then\n    raise exception 'finding_too_long' using errcode = 'P0001';\n  end if;", '  v_text := left(v_text, 2000);')],
    ['completion changes the lead (back to reported)', R(COMPLETE_UPDATE, COMPLETE_UPDATE + "\n  update public.asset_leads set status = 'reported', updated_at = now() where id = t.lead_id;")],
    ['completion touches the lead row', R(COMPLETE_UPDATE, COMPLETE_UPDATE + '\n  update public.asset_leads set updated_at = now() where id = t.lead_id;')],
    ['completion is not recorded as by the caller', R('completed_by = auth.uid(), completed_at = now()', 'completed_by = t.created_by, completed_at = now()')],
    ['the finding is written to the audit log', R(SAVE_AUDIT, SAVE_AUDIT.replace("'version', t.version));", "'version', t.version, 'finding', t.finding));"))],
    ['the instructions are written to the audit log', R("                       'assignment', (a.o_lead).assignment_epoch));", "                       'assignment', (a.o_lead).assignment_epoch, 'instructions', v_text));")],
    ['a completion is not audited', R("perform public.write_audit('asset_lead.task_completed'", "perform public.write_audit('asset_lead.task_noted'")],
    // ── creating ──
    ['the assigned professional may prepare and create a task', both("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);", "a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'], array['reported', 'investigating']);")],
    ['a task may be prepared and created on a verified lead', both("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);", "a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating', 'verified']);")],
    ['a task is given to its creator', R("values ((a.o_lead).estate_id, p_lead_id, (a.o_lead).assigned_professional_id, (a.o_lead).assignment_epoch, v_text, auth.uid())", "values ((a.o_lead).estate_id, p_lead_id, auth.uid(), (a.o_lead).assignment_epoch, v_text, auth.uid())")],
    ['a task is stored under assignment 0', R("values ((a.o_lead).estate_id, p_lead_id, (a.o_lead).assigned_professional_id, (a.o_lead).assignment_epoch, v_text, auth.uid())", "values ((a.o_lead).estate_id, p_lead_id, (a.o_lead).assigned_professional_id, 0, v_text, auth.uid())")],
    // ── assignments ──
    ['create does not check the assignment number', R(ASSIGN_CHECK, ASSIGN_CHECK.replace("\n     or (a.o_lead).assignment_epoch is distinct from p_assignment then", ' then'))],
    ['create does not check the expected assignee', R(ASSIGN_CHECK, ASSIGN_CHECK.replace("(a.o_lead).assigned_professional_id is distinct from p_expected_assignee\n     or ", ''))],
    ['create does not check the assignment at all', R(ASSIGN_CHECK, '')],
    // NOT a mutant HERE: an audit row written before the assignment check is rolled back with the whole call
    // when `assignment_changed` is raised, so no database outcome differs ("ZERO create audit events" still
    // holds). It was run, it survived (exit 0), and it is recorded as EQUIVALENT for this verifier. The
    // order is pinned in source by test/leadTasks.test.ts ("create checks the assignment FIRST …"), which
    // this mutation fails.
    ['the assignment is checked after the text (a stale create is told about its text)', (s) => s.replace(ASSIGN_CHECK, '').replace("  if (select count(*) from public.asset_lead_tasks t where t.lead_id = p_lead_id and t.status = 'open') >= 20 then", ASSIGN_CHECK + "  if (select count(*) from public.asset_lead_tasks t where t.lead_id = p_lead_id and t.status = 'open') >= 20 then")],
    ['the assignment number is ignored in the professional\'s list', R(PROF_WHERE, PROF_WHERE.replace("\n       and l.assignment_epoch = t.assignment_epoch;", ';'))],
    ['the assignment number is ignored in assignee_is_current', R("'assignee_is_current', l.assigned_professional_id is not distinct from t.assignee_id\n                                    and l.assignment_epoch = t.assignment_epoch,", "'assignee_is_current', l.assigned_professional_id is not distinct from t.assignee_id,")],
    ['the trigger does not bump when a lead changes hands between two professionals (reassign-back looks unchanged)', R('  if new.assigned_professional_id is distinct from old.assigned_professional_id then\n    new.assignment_epoch', '  if new.assigned_professional_id is distinct from old.assigned_professional_id and (old.assigned_professional_id is null or new.assigned_professional_id is null) then\n    new.assignment_epoch')],
    ['the trigger bumps on every update of a lead', R('  if new.assigned_professional_id is distinct from old.assigned_professional_id then\n    new.assignment_epoch', '  if true then\n    new.assignment_epoch')],
    ['the trigger lets the number be set by hand', R('  else\n    new.assignment_epoch := old.assignment_epoch;\n  end if;\n  return new;', '  end if;\n  return new;')],
    ['the assignment trigger is not created', R('create trigger asset_leads_assignment_epoch\n  before update on public.asset_leads\n  for each row execute function public.asset_leads_assignment_epoch();', '')],
    ['prepare reports assignment 0', R("    'assignment', (a.o_lead).assignment_epoch);", "    'assignment', 0);")],
    ['prepare names a lead whose assignee is no longer a professional', R("  a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);\n  if (a.o_lead).assigned_professional_id is null\n     or public.asset_lead_role((a.o_lead).estate_id, (a.o_lead).assigned_professional_id) is distinct from 'professional' then\n    raise exception 'lead_not_assigned' using errcode = 'P0001';\n  end if;\n  return jsonb_build_object(", "  a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);\n  if (a.o_lead).assigned_professional_id is null then\n    raise exception 'lead_not_assigned' using errcode = 'P0001';\n  end if;\n  return jsonb_build_object(")],
    ['prepare writes an audit row', R("  return jsonb_build_object(\n    'assignee', jsonb_build_object", "  perform public.write_audit('asset_lead.task_prepared', 'asset_leads', p_lead_id, (a.o_lead).estate_id, '{}'::jsonb);\n  return jsonb_build_object(\n    'assignee', jsonb_build_object")],
    ['the assigned professional may prepare', R("create or replace function public.prepare_asset_lead_task(p_lead_id uuid)\n returns jsonb\n language plpgsql\n security definer\n set search_path to 'public'\nas $function$\ndeclare a record;\nbegin\n  a := public.asset_lead_for_action(p_lead_id, array['executor'],", "create or replace function public.prepare_asset_lead_task(p_lead_id uuid)\n returns jsonb\n language plpgsql\n security definer\n set search_path to 'public'\nas $function$\ndeclare a record;\nbegin\n  a := public.asset_lead_for_action(p_lead_id, array['executor', 'assigned_professional'],")],
    // ── a completed task is immutable ──
    ['the completed-task guard trigger is not created', R('create trigger asset_lead_tasks_completed_guard\n  before update on public.asset_lead_tasks\n  for each row execute function public.asset_lead_tasks_completed_guard();', '')],
    ['the guard lets a completed task be reopened', R("  if old.status = 'completed' then\n    raise exception 'task_completed_immutable'", "  if old.status = 'completed' and new.status = 'completed' then\n    raise exception 'task_completed_immutable'")],
    ['an unassigned lead is not refused as such by create', (s) => s.replace("  -- The task goes to the lead's CURRENT assigned professional, and only while they are one.\n  if (a.o_lead).assigned_professional_id is null\n     or public.asset_lead_role((a.o_lead).estate_id, (a.o_lead).assigned_professional_id) is distinct from 'professional' then\n    raise exception 'lead_not_assigned'", "  -- The task goes to the lead's CURRENT assigned professional, and only while they are one.\n  if false then\n    raise exception 'lead_not_assigned'")],
    ['create gives a task on a lead whose assignee is no longer a professional', (s) => s.replace("  -- The task goes to the lead's CURRENT assigned professional, and only while they are one.\n  if (a.o_lead).assigned_professional_id is null\n     or public.asset_lead_role((a.o_lead).estate_id, (a.o_lead).assigned_professional_id) is distinct from 'professional' then", "  -- The task goes to the lead's CURRENT assigned professional, and only while they are one.\n  if (a.o_lead).assigned_professional_id is null then")],
    ['empty instructions are accepted', R("  if v_text is null then\n    raise exception 'instructions_required'", "  if false then\n    raise exception 'instructions_required'")],
    ['501-character instructions are accepted (truncated)', R("  if char_length(v_text) > 500 then\n    raise exception 'instructions_too_long' using errcode = 'P0001';\n  end if;", '  v_text := left(v_text, 500);')],
    ['instructions are not trimmed', R("v_text  text := nullif(btrim(coalesce(p_instructions, '')), '');", "v_text  text := nullif(coalesce(p_instructions, ''), '');")],
    ['21 open tasks are allowed', R("and t.status = 'open') >= 20 then", "and t.status = 'open') >= 21 then")],
    ['completed tasks count toward the limit', R("where t.lead_id = p_lead_id and t.status = 'open') >= 20 then", 'where t.lead_id = p_lead_id) >= 20 then')],
    // ── the list ──
    ['a professional sees tasks of leads now assigned to them, whoever they were given to (leak to Blake)', R(PROF_WHERE, '     where t.estate_id = p_estate_id\n       and l.assigned_professional_id = v_uid;')],
    ['a former assignee still sees their tasks', R(PROF_WHERE, '     where t.estate_id = p_estate_id\n       and t.assignee_id = v_uid;')],
    ['a professional sees every task of the estate', R(PROF_WHERE, '     where t.estate_id = p_estate_id;')],
    ['the list admits a beneficiary', R(LIST_GATE, '  if v_role is null then')],
    ['the list admits the owner', R(LIST_GATE, "  if (v_role is null or v_role not in ('executor', 'professional')) and not exists (select 1 from public.estates o where o.id = p_estate_id and o.owner_id = v_uid) then")],
    ['a nonexistent estate is told apart in the list', R(LIST_GATE, "  if not exists (select 1 from public.estates e where e.id = p_estate_id) then raise exception 'estate_not_found' using errcode = 'P0001'; end if;\n" + LIST_GATE)],
    ['the list does not check that leads are open', R("  if not public.asset_leads_open(p_estate_id) then\n    raise exception 'leads_not_open' using errcode = 'P0001';\n  end if;\n\n  if v_role = 'executor' then", "  if v_role = 'executor' then")],
    ['a professional row carries the assignee', R("             'finding', t.finding, 'finding_updated_at', t.finding_updated_at, 'completed_at', t.completed_at)\n           order by t.created_at desc, t.id), '[]'::jsonb) into v_out\n      from public.asset_lead_tasks t\n      join public.asset_leads l on l.id = t.lead_id\n     where t.estate_id = p_estate_id\n       and t.assignee_id", "             'finding', t.finding, 'finding_updated_at', t.finding_updated_at, 'completed_at', t.completed_at, 'assignee_id', t.assignee_id)\n           order by t.created_at desc, t.id), '[]'::jsonb) into v_out\n      from public.asset_lead_tasks t\n      join public.asset_leads l on l.id = t.lead_id\n     where t.estate_id = p_estate_id\n       and t.assignee_id")],
    ['an executor row names the lead\'s evidence', R("'completed_at', t.completed_at)\n           order by t.created_at desc, t.id), '[]'::jsonb) into v_out\n      from public.asset_lead_tasks t\n      join public.asset_leads l on l.id = t.lead_id\n     where t.estate_id = p_estate_id;", "'completed_at', t.completed_at, 'evidence', (select coalesce(jsonb_agg(jsonb_build_object('doc_id', e.doc_id, 'title', d.title)), '[]'::jsonb) from public.asset_lead_evidence e join public.documents d on d.id = e.doc_id where e.lead_id = t.lead_id))\n           order by t.created_at desc, t.id), '[]'::jsonb) into v_out\n      from public.asset_lead_tasks t\n      join public.asset_leads l on l.id = t.lead_id\n     where t.estate_id = p_estate_id;")],
    ['assignee_is_current is always true', R("'assignee_is_current', l.assigned_professional_id is not distinct from t.assignee_id\n                                    and l.assignment_epoch = t.assignment_epoch,", "'assignee_is_current', true,")],
    ['the list is oldest first', both('order by t.created_at desc, t.id)', 'order by t.created_at, t.id)')],
    ['the list writes an audit row', R("  if v_role = 'executor' then\n    select coalesce", "  perform public.write_audit('asset_lead.tasks_listed', 'estates', p_estate_id, p_estate_id, '{}'::jsonb);\n  if v_role = 'executor' then\n    select coalesce")],
    // ── who may call ──
    ['the task door is callable by clients', R('revoke execute on function public.asset_lead_task_for_action(uuid) from public, anon, authenticated, service_role;', 'revoke execute on function public.asset_lead_task_for_action(uuid) from public, anon, service_role;')],
    ['anon may create', R('revoke execute on function public.create_asset_lead_task(uuid, text, uuid, integer) from public, anon, service_role;', 'revoke execute on function public.create_asset_lead_task(uuid, text, uuid, integer) from public, service_role;')],
    ['anon may prepare', R('revoke execute on function public.prepare_asset_lead_task(uuid) from public, anon, service_role;', 'revoke execute on function public.prepare_asset_lead_task(uuid) from public, service_role;')],
    ['the server connection may complete', R('revoke execute on function public.complete_asset_lead_task(uuid, integer) from public, anon, service_role;', 'revoke execute on function public.complete_asset_lead_task(uuid, integer) from public, anon;')],
    ['signed-in people are not granted the list', R('grant  execute on function public.list_asset_lead_tasks(uuid) to authenticated;', '')],
    ['clients may read the tasks table', R('revoke all on table public.asset_lead_tasks from public, anon, authenticated, service_role;', 'revoke all on table public.asset_lead_tasks from public, anon, service_role;')],
  ];
  const shardArg = process.argv.indexOf('--shard');
  const [shardK, shardN] = shardArg >= 0 ? (process.argv[shardArg + 1] ?? '').split('/').map(Number) : [1, 1];
  if (!(Number.isInteger(shardK) && Number.isInteger(shardN) && shardN >= 1 && shardK >= 1 && shardK <= shardN)) { console.error('REFUSED — --shard expects k/n with 1 <= k <= n'); process.exit(2); }
  const onlyArg = process.argv.indexOf('--only');
  const only = onlyArg >= 0 ? (process.argv[onlyArg + 1] ?? '') : '';
  const SELECTED = MUTANTS.filter((m, i) => i % shardN === shardK - 1 && m[0].includes(only));
  if (SELECTED.length === 0) { console.error('REFUSED — no mutant selected'); process.exit(2); }
  const dir = mkdtempSync(join(tmpdir(), 'aw-b5-0077-mutants-'));
  let survived = 0, broken = 0;
  try {
    for (const [name, mutate] of SELECTED) {
      const out = mutate(src);
      if (out === src) { broken += 1; say(`  FAIL mutant did not apply: ${name}`); continue; }
      const p = join(dir, `mutant-${process.pid}.sql`); writeFileSync(p, out);
      const r = spawnSync(process.execPath, [SELF, '--migration', p], { encoding: 'utf8', timeout: 900_000 });
      const failed = (r.stdout.match(/^  FAIL .*$/gm) ?? []);
      if (r.status === 1 && failed.length > 0) say(`  killed   ${name} — ${failed.length} check(s) failed, first: ${failed[0].trim().slice(5, 150)}`);
      else { survived += 1; say(`  SURVIVED ${name} (exit ${r.status})\n${(r.stderr || '').slice(0, 400)}`); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  say(`\nmutants: ${SELECTED.length}${shardN > 1 ? ` (shard ${shardK}/${shardN})` : ''} of ${MUTANTS.length} · killed ${SELECTED.length - survived - broken} · survived ${survived} · not applied ${broken}`);
  process.exit(survived + broken === 0 ? 0 : 1);
}

const CONTAINER = `aw-b5-lead-tasks-${process.pid}`;
const KEEP = process.argv.includes('--keep');
/** The control: the same fresh install with only 0077 left out. Built for the rollback comparison. */
const CONTROL = `aw-b5-lead-tasks-control-${process.pid}`;
/** The container the query helpers below talk to. Switched to CONTROL only while its snapshot is read. */
let ACTIVE = CONTAINER;
const rm = () => { if (!KEEP) for (const c of [CONTAINER, CONTROL]) spawnSync('docker', ['rm', '-f', c], { stdio: 'ignore' }); };
const exec = (args, input) => spawnSync('docker', ['exec', '-i', ACTIVE, 'psql', '-U', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-q', ...args, '-f', '-'], { input, encoding: 'utf8' });
const psql = (sql) => exec([], sql);
const must = (r, what) => { if (r.status !== 0) throw new Error(`${what} failed: ${((r.stderr || '') + (r.stdout || '')).replace(/\s+/g, ' ').slice(0, 800)}`); };
const errOf = (r) => ((r.stderr || '').split('\n').find((l) => /ERROR:/.test(l)) ?? 'error').replace(/^.*ERROR:\s*/, '').trim();
const head = (uid, role) => (uid === undefined ? '' : `select set_config('app.uid', '${uid ?? ''}', false);\nset role ${role};`);
const run = (uid, sql, role = 'authenticated') => {
  const r = exec(['-tA', '-F', '\t'], `${head(uid, role)}\n\\echo <<R>>\n${sql.trim().replace(/;?$/, ';')}`);
  if (r.status !== 0) return { ok: false, err: errOf(r), rows: [] };
  const after = r.stdout.slice(r.stdout.indexOf('<<R>>') + 5);
  return { ok: true, err: '', rows: after.split('\n').filter((l) => l.length > 0).map((l) => l.split('\t')) };
};
const fullError = (uid, sql, role = 'authenticated') => {
  const r = exec(['-tA', '-v', 'VERBOSITY=verbose'], `${head(uid, role)}\n${sql.trim().replace(/;?$/, ';')}`);
  return r.status === 0 ? 'NO ERROR' : (r.stderr || '').replace(/^psql:<stdin>:\d+: /gm, '').trim();
};
const firstLine = (e) => e.split('\n')[0];
const q = (sql) => { const r = run(undefined, sql); if (!r.ok) throw new Error(`query failed: ${sql.slice(0, 160)}\n${r.err}`); return (r.rows.pop() ?? [''])[0]; };
const lit = (s) => (s == null ? 'null' : `'${String(s).replace(/'/g, "''")}'`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const as = (uid, sql) => { const r = run(uid, sql); return r.ok ? (r.rows[0]?.[0] ?? '') : `refused:${r.err}`; };
const real = (uid, sql, what) => { const v = as(uid, sql); if (String(v).startsWith('refused:')) throw new Error(`fixture step failed (${what}): ${v}`); return v; };

let failures = 0, checks = 0;
const check = (ok, what) => { checks += 1; if (!ok) failures += 1; say(`${ok ? '  ok  ' : '  FAIL'} ${what}`); };

// SYNTHETIC identities. Fixed, obviously fake; `example.test` is reserved and resolves nowhere.
const U = (n) => `0a770000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWNER = U(1), JORDAN = U(2), AVERY = U(3), BLAKE = U(4), RILEY = U(5), TRUSTEE = U(6), STRANGER = U(7), OTHER_OWNER = U(8), OTHER_EXEC = U(9);
const ESTATE = '0e770000-0000-4000-8000-000000000001', ESTATE2 = '0e770000-0000-4000-8000-000000000002', NO_ESTATE = '0e770000-0000-4000-8000-000000000999';
const D = (n) => `0d770000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DOC_J = D(1), DOC_J2 = D(2), DOC_AV = D(3), DOC_TA = D(4), DOC_OWN = D(5), DOC_SEALED = D(6);
const TITLE = { [DOC_J]: 'Credit union statement QPL-1', [DOC_J2]: 'Brokerage letter QPL-2', [DOC_AV]: 'Avery viewable deed QPL-3', [DOC_TA]: 'Avery title-only policy QPL-4', [DOC_OWN]: 'Owner private note QPL-5', [DOC_SEALED]: 'Sealed will QPL-6' };
const GRANT_AV = '0b770000-0000-4000-8000-000000000001', GRANT_TA = '0b770000-0000-4000-8000-000000000002', GRANT_J2 = '0b770000-0000-4000-8000-000000000003';
const NO_TASK = '0f770000-0000-4000-8000-000000000999';
const NAMES = { [JORDAN]: 'JORDAN', [AVERY]: 'AVERY', [BLAKE]: 'BLAKE', [ESTATE]: 'ESTATE' };
const redact = (s) => String(s).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (u) => NAMES[u] ? `<${NAMES[u]}>` : '<id>').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+\+00:00/g, '<time>');
const isId = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v ?? '');
const keys = (o) => Object.keys(o ?? {}).filter((k) => k !== 'raw').sort().join();
const parse = (v) => { if (String(v).startsWith('refused:')) return { refused: v.slice(8) }; try { return { raw: v, ...JSON.parse(v) }; } catch { return { refused: `unparseable: ${v}` }; } };

const createSql = (lead, text, expect = null, n = null) => `select public.create_asset_lead_task(${lead == null ? 'null' : lit(lead)}, ${lit(text)}, ${expect == null ? 'null' : lit(expect)}, ${n == null ? 'null' : n})`;
const prepareSql = (lead) => `select public.prepare_asset_lead_task(${lead == null ? 'null' : lit(lead)})`;
const listSql = (estate) => `select public.list_asset_lead_tasks(${estate == null ? 'null' : lit(estate)})`;
const saveSql = (task, v, text) => `select public.save_asset_lead_task_finding(${task == null ? 'null' : lit(task)}, ${v == null ? 'null' : v}, ${lit(text)})`;
const completeSql = (task, v) => `select public.complete_asset_lead_task(${task == null ? 'null' : lit(task)}, ${v == null ? 'null' : v})`;
const RESPONSES = [];   // every answer a task routine gave, for the document search in (d)
const keep = (x) => { if (x.raw) RESPONSES.push(x.raw); return x; };
const prepare = (uid, lead) => keep(parse(as(uid, prepareSql(lead))));
/** Create as the client does: prepare, then send back the assignee and assignment it showed. */
const create = (uid, lead, text) => { const p = prepare(uid, lead); return keep(parse(as(uid, createSql(lead, text, p.assignee?.user_id ?? null, p.assignment ?? null)))); };
const createAs = (uid, lead, text, expect, n) => keep(parse(as(uid, createSql(lead, text, expect, n))));
const epoch = (lead) => Number(q(`select assignment_epoch from public.asset_leads where id = '${lead}'`));
const createAudits = () => Number(q(`select count(*) from public.audit_logs where action = 'asset_lead.task_created'`));
const list = (uid, estate = ESTATE) => keep(parse(as(uid, listSql(estate))));
const save = (uid, task, v, text) => keep(parse(as(uid, saveSql(task, v, text))));
const complete = (uid, task, v) => keep(parse(as(uid, completeSql(task, v))));
const taskOf = (l, id) => (l.tasks ?? []).find((t) => t.id === id);
const taskRow = (id) => q(`select md5(t::text) from public.asset_lead_tasks t where id = '${id}'`);
const audits = () => q(`select count(*) from public.audit_logs`);
const lastMeta = (action) => q(`select metadata::text from public.audit_logs where action = ${lit(action)} order by id desc limit 1`);
const EXEC_KEYS = 'assignee,assignee_is_current,completed_at,completed_by,created_at,finding,finding_updated_at,id,instructions,lead_id,lead_summary,status,version';
const PRO_KEYS = 'completed_at,created_at,finding,finding_updated_at,id,instructions,lead_id,lead_summary,status,version';

const docRow = (id, owner, { estate = ESTATE, sensitivity = 'low', kind = 'vault' } = {}) =>
  `insert into public.documents (id, estate_id, owner_id, doc_type, doc_subtype, title, storage_path, mime_type, size_bytes, is_encrypted, sensitivity) values ('${id}', '${estate}', '${owner}', 'insurance', 'insurance_policy', ${lit(TITLE[id])}, 'estates/${estate}/${kind}/${id}.pdf', 'application/pdf', 1024, false, ${lit(sensitivity)});`;
const member = (estate, user, role) => `insert into public.estate_memberships (estate_id, user_id, role, status, approved_at) values ('${estate}', '${user}', '${role}', 'approved', now());`;
const designate = (estate, user, type = 'executor', by = OWNER) => `insert into public.estate_designations (estate_id, user_id, designation_type, status, granted_by) values ('${estate}', '${user}', '${type}', 'active', '${by}');`;

class Session { constructor() { this.buf = ''; this.n = 0; this.w = new Map();
    this.p = spawn('docker', ['exec', '-i', CONTAINER, 'sh', '-c', 'psql -U postgres -X -q -At 2>&1']);
    this.p.stdout.on('data', (d) => { this.buf += d.toString(); for (const [k, v] of this.w) { const i = this.buf.indexOf(`<<DONE ${k}>>`); if (i >= 0) { this.w.delete(k); v.resolve(this.buf.slice(v.from, i).trim()); } } }); }
  start(sql) { const k = ++this.n; const from = this.buf.length; let res; const promise = new Promise((r) => (res = r)); this.w.set(k, { from, resolve: res });
    this.p.stdin.write(sql.trim().replace(/;?$/, ';') + `\n\\echo <<DONE ${k}>>\n`); return promise; }
  run(sql) { return this.start(sql); }
  async init(uid) { await this.run('\\set VERBOSITY terse'); await this.run(`select set_config('app.uid', '${uid}', false)`); await this.run('set role authenticated'); return this; }
  end() { this.p.stdin.end(); } }

try {
  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    console.error('✗ CANNOT VERIFY — Docker is not available. The rule must be EXECUTED, not described.');
    process.exit(2);
  }
  rm();
  must(spawnSync('docker', ['run', '-d', '--name', CONTAINER, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);
  must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim');
  const phases = readdirSync(BOOT).filter((f) => /^\d+_.*\.sql$/.test(f)).sort((a, b) => Number(a.split('_')[0]) - Number(b.split('_')[0]));
  for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f}`);
  // ══ the documented fresh install, up to (not including) 0077 ══
  // Local stand-ins for what a hosted project supplies, applied where the other verifiers apply them: just
  // before 0073 (earlier they would trip 0063's own default-privilege guard). auth.users.raw_user_meta_data
  // is read by 0061's new-user trigger and is absent from the test shim's users table.
  const STAND_INS = `alter table auth.users add column if not exists raw_user_meta_data jsonb;
    alter table storage.objects add column if not exists metadata jsonb, add column if not exists created_at timestamptz default now();
    insert into storage.buckets (id, name) values ('documents', 'documents') on conflict do nothing;
    create or replace function auth.uid() returns uuid language sql stable as $fn$ select nullif(current_setting('app.uid', true), '')::uuid $fn$;
    alter role service_role bypassrls;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`;
  const applyInOrder = (files, into) => { for (const f of files) { if (f.startsWith('0073_')) must(psql(STAND_INS), 'verification overrides'); must(exec(['-1'], readFileSync(join(ROOT, 'db/migrations', f), 'utf8')), `migration ${f}`); into.push(f.slice(0, 4)); } };
  const applied = [];
  const AT = ORDER.findIndex((f) => f.startsWith('0077_'));
  if (AT < 0) throw new Error('migration 0077_* not found in db/migrations');
  applyInOrder(ORDER.slice(0, AT), applied);
  check(['0072', '0073', '0074', '0075', '0076'].every((n) => applied.includes(n)) && applied.every((n) => n < '0077') && q(`select count(*) from pg_proc where proname in ('list_death_verification_evidence', 'get_asset_recovery', 'save_recovery_claim_draft', 'list_asset_recoveries')`) === '4' && q(`select to_regclass('public.asset_recovery_claim_drafts') is not null`) === 't',
    `scan set: every migration below 0077 is applied first, by number (${applied.length}: ${applied.join(' ')}) — 0074 and 0075's objects are present`);
  for (const [id, email, name] of [[OWNER, 'owner', 'Dana Pilot'], [JORDAN, 'jordan', 'Jordan Executor'], [AVERY, 'avery', 'Avery Accountant'], [BLAKE, 'blake', 'Blake Solicitor'], [RILEY, 'riley', 'Riley Pilot'], [TRUSTEE, 'trustee', 'Tess Trustee'], [STRANGER, 'stranger', 'Sam Stranger'], [OTHER_OWNER, 'other-owner', 'Olive Owner'], [OTHER_EXEC, 'other-executor', 'Omar Executor']]) {
    must(psql(`insert into auth.users (id, email, email_confirmed_at) values ('${id}', '${email}@example.test', now()) on conflict do nothing;
      insert into public.profiles (id, email, full_name) values ('${id}', '${email}@example.test', ${lit(name)}) on conflict (id) do update set full_name = excluded.full_name;`), 'user');
  }
  must(psql(`insert into public.estates (id, owner_id, name) values ('${ESTATE}', '${OWNER}', 'Oak Grove Estate'), ('${ESTATE2}', '${OTHER_OWNER}', 'Birch Lane Estate');
    insert into public.document_type (value, display_name) values ('insurance', 'Insurance') on conflict do nothing;
    insert into public.document_sensitivity (value, display_name) values ('low', 'Low'), ('medium', 'Medium'), ('high', 'High'), ('restricted', 'Restricted'), ('sealed', 'Sealed') on conflict do nothing;
    insert into public.document_subtype (subtype, parent_doc_type, display_name) values ('insurance_policy', 'insurance', 'Insurance policy') on conflict do nothing;
    insert into public.estate_asset_category (value, display_name) values ('bankAccount', 'Bank account') on conflict do nothing;
    insert into public.estate_asset_subtype (subtype, parent_category, display_name, is_active) values ('savingsAccount', 'bankAccount', 'Savings account', true) on conflict do nothing;
    ${member(ESTATE, RILEY, 'beneficiary')} ${member(ESTATE, AVERY, 'professional_delegate')} ${member(ESTATE, BLAKE, 'professional_delegate')}
    ${designate(ESTATE, JORDAN)} ${designate(ESTATE, TRUSTEE, 'trustee')} ${designate(ESTATE2, OTHER_EXEC, 'executor', OTHER_OWNER)}
    ${docRow(DOC_J, JORDAN, { kind: 'claim-evidence' })} ${docRow(DOC_J2, OWNER)}
    ${docRow(DOC_AV, OWNER)} ${docRow(DOC_TA, OWNER)} ${docRow(DOC_OWN, OWNER)} ${docRow(DOC_SEALED, OWNER, { sensitivity: 'sealed' })}
    -- Avery can OPEN DOC_AV (full-detail grant + the owner's live file-view approval) and only see the title of DOC_TA.
    insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${GRANT_AV}', '${ESTATE}', '${AVERY}', 'professional_delegate', '${DOC_AV}', null, 'full_detail', 'immediately', 'active', '${OWNER}'),
      ('${GRANT_TA}', '${ESTATE}', '${AVERY}', 'professional_delegate', '${DOC_TA}', null, 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values
      ('${ESTATE}', '${DOC_AV}', '${AVERY}', '${GRANT_AV}', 1, '${'a'.repeat(64)}', '${OWNER}');
    -- Jordan (the executor) can OPEN DOC_J2 through the Vault: the owner's document, a full-detail grant and the
    -- owner's live file-view approval. It is what the fixture lead L2 is confirmed on (0082's rule).
    insert into public.access_grants (id, estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${GRANT_J2}', '${ESTATE}', '${JORDAN}', 'beneficiary', '${DOC_J2}', null, 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.document_file_view_approvals (estate_id, document_id, grantee_user_id, grant_id, file_version, content_sha256, approved_by_user_id) values
      ('${ESTATE}', '${DOC_J2}', '${JORDAN}', '${GRANT_J2}', 1, '${'9'.repeat(64)}', '${OWNER}');
    insert into public.access_grants (estate_id, grantee_user_id, grantee_role, document_id, category, visibility_tier, release_condition, status, granted_by_user_id) values
      ('${ESTATE}', '${RILEY}', 'beneficiary', null, 'estate_inventory', 'category_summary', 'immediately', 'active', '${OWNER}'),
      ('${ESTATE}', '${BLAKE}', 'professional_delegate', null, 'estate_inventory', 'full_detail', 'immediately', 'active', '${OWNER}');
    insert into public.estate_assets (estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency)
      values ('${ESTATE}', '${OWNER}', 'bankAccount', 'savingsAccount', 'Everyday savings', 'low', 100000, 'USD');
    insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released'), ('${ESTATE2}', 'released');`), 'synthetic estates, people, documents and grants');
  say(`fresh install so far: ${phases.length} bootstrap phases + ${applied.join(' ')} — 0077 is next`);

  const firstRow = (sql) => { const r = run(undefined, sql); if (!r.ok) throw new Error(`runbook query failed: ${r.err}`); return (r.rows[0] ?? []).join(' | '); };
  const OURS = "('prepare_asset_lead_task', 'create_asset_lead_task', 'list_asset_lead_tasks', 'save_asset_lead_task_finding', 'complete_asset_lead_task', 'asset_lead_task_for_action', 'asset_leads_assignment_epoch', 'asset_lead_tasks_completed_guard')";
  const fingerprint = () => q(`select md5(string_agg(p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '-'), ',' order by p.oid::regprocedure::text)) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname not in ${OURS}`);
  const tablesFp = () => q(`select md5(coalesce(string_agg(c.oid::regclass::text || c.relkind::text || coalesce(c.relacl::text, '-') || c.relrowsecurity::text, ',' order by c.oid::regclass::text), '')) || ':' || (select count(*) from pg_policies) || ':' || (select count(*) from pg_trigger where not tgisinternal and tgname not in ('asset_leads_assignment_epoch', 'asset_lead_tasks_completed_guard')) || ':' || (select md5(string_agg(column_name || data_type || coalesce(column_default, '') || is_nullable, ',' order by table_name, ordinal_position)) from information_schema.columns where table_schema = 'public' and not (table_name = 'asset_leads' and column_name = 'assignment_epoch') and table_name <> 'asset_lead_tasks') from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname not like 'asset_lead_tasks%'`);

  // ══ P · applying 0077 ══
  say('\n── P · 0077 applies in its place (after 0076, before 0078): one table, one column and two triggers, eight routines — nothing else ──');
  check(firstRow(runbookSql('preflight-0077')) === '0 | 0 | read committed', `the runbook preflight, before applying: ${firstRow(runbookSql('preflight-0077'))}`);
  check(/does not exist/.test(run(JORDAN, listSql(ESTATE)).err), 'before 0077 the list does not exist');
  // A lead that exists BEFORE 0077 (inserted directly; it is only there to receive the new column's default).
  const PRE_LEAD = q(`insert into public.asset_leads (estate_id, submitted_by, submitter_role, summary, status) values ('${ESTATE}', '${RILEY}', 'beneficiary', 'Existing before 0077', 'reported') returning id`);
  const preLeadRow = q(`select md5(row(id, estate_id, submitted_by, summary, status, assigned_professional_id)::text) from public.asset_leads where id = '${PRE_LEAD}'`);
  const fpBefore = fingerprint(), tfpBefore = tablesFp();
  const sql0077 = readFileSync(M0077, 'utf8');
  must(exec(['-1'], sql0077), '0077 as one transaction');
  must(exec(['-1'], sql0077), '0077 a second time');
  const POST_EXPECTED = '1 | 1 | 0 | 0 | 1 | 2 | 0 | 8 | 5 | 0 | 0 | 3 | 0';
  check(firstRow(runbookSql('postcheck-0077')) === POST_EXPECTED, `the runbook postcheck answers as documented: ${firstRow(runbookSql('postcheck-0077'))}`);
  check(firstRow(runbookSql('preflight-0077')) === '0 | 12 | read committed', 'the preflight now reports 0077 as applied (eight routines, the table, the column, two triggers)');
  check(epoch(PRE_LEAD) === 0 && q(`select md5(row(id, estate_id, submitted_by, summary, status, assigned_professional_id)::text) from public.asset_leads where id = '${PRE_LEAD}'`) === preLeadRow, 'a lead that existed before 0077 is at assignment 0, otherwise unchanged');
  must(psql(`delete from public.asset_leads where id = '${PRE_LEAD}';`), 'remove the pre-existing lead');
  check(fingerprint() === fpBefore, 'every other routine — every 0073 routine included — is byte-identical, privileges included');
  check(tablesFp() === tfpBefore, 'every other table, privilege, RLS setting, policy and trigger is unchanged');
  applied.push('0077');

  // ══ the rest of the documented order: everything after 0077 — 0078, 0080 and 0082 among them ══
  applyInOrder(ORDER.slice(AT + 1), applied);
  say(`fresh install complete: ${applied.join(' ')}`);
  const NEED = ['0073', '0075', '0076', '0077', '0078', '0080', '0082'];
  check(NEED.every((n) => applied.includes(n)) && applied.join() === [...applied].sort().join() && applied.length === ORDER.length,
    `★ the documented order: all ${ORDER.length} migrations from 0061 applied by number — ${NEED.join(' → ')}; every task check below runs on this schema`);
  const fpFull = fingerprint();
  check(fpFull !== fpBefore, 'POSITIVE CONTROL (snapshot): the routine snapshot CHANGED when 0078, 0080 and 0082 were applied — so it can see a later migration that went missing');

  try {
  // ══ setup through 0073's real routines ══
  say('\n── setup: leads through 0073\'s routines ──');
  const L1 = real(RILEY, `select public.submit_asset_lead('${ESTATE}', 'Dana mentioned an account at a credit union', 'Harbor Credit Union')`, 'Riley reports L1');
  const e0 = epoch(L1);
  real(JORDAN, `select public.start_asset_lead_investigation('${L1}')`, 'investigate L1');
  const eInv = epoch(L1);
  real(JORDAN, `select public.attach_asset_lead_evidence('${L1}', '${DOC_J}')`, 'attach DOC_J to L1');
  const eAtt = epoch(L1);
  check(real(JORDAN, `select public.assign_asset_lead('${L1}', '${AVERY}')`, 'assign Avery') === 'assigned', 'Jordan assigns Avery to L1 (0073\'s routine)');
  const eAsg = epoch(L1);
  real(JORDAN, `select public.assign_asset_lead('${L1}', '${AVERY}')`, 'assign Avery again');
  const eSame = epoch(L1);
  const setByHand = run(undefined, `update public.asset_leads set assignment_epoch = 99, summary = summary where id = '${L1}'`);
  say(`     measured 5 (trigger): new lead ${e0} · after investigation ${eInv} · after evidence ${eAtt} · after assign ${eAsg} · same person again ${eSame} · set by hand to 99 → ${epoch(L1)}`);
  check(e0 === 0 && eInv === 0 && eAtt === 0 && eAsg === 1 && eSame === 1 && setByHand.ok && epoch(L1) === 1, '5 · the assignment number: 0 for a new lead; NOT bumped by a status change, by attaching evidence, or by assigning the same person again; bumped by assigning; and cannot be set by hand');
  const L2 = real(JORDAN, `select public.submit_asset_lead('${ESTATE}', 'An old brokerage statement')`, 'L2');
  real(JORDAN, `select public.start_asset_lead_investigation('${L2}')`, 'investigate L2');
  real(JORDAN, `select public.attach_asset_lead_evidence('${L2}', '${DOC_J2}')`, 'attach DOC_J2');
  real(JORDAN, `select public.verify_asset_lead('${L2}', 'bankAccount', 'savingsAccount', 'Brokerage cash', array['${DOC_J2}']::uuid[], 'Birch Brokerage', 250000, 'USD')`, 'verify L2');
  real(JORDAN, `select public.start_asset_recovery('${L2}')`, 'start a recovery on L2');
  const L3 = real(JORDAN, `select public.submit_asset_lead('${ESTATE}', 'A safe deposit key')`, 'L3 (never assigned)');
  const L4 = real(RILEY, `select public.submit_asset_lead('${ESTATE}', 'A second account')`, 'L4');
  real(JORDAN, `select public.assign_asset_lead('${L4}', '${AVERY}')`, 'assign Avery to L4');
  const leadPos = as(JORDAN, `select public.list_asset_leads('${ESTATE}')`);
  check(leadPos.includes(DOC_J) && leadPos.includes(TITLE[DOC_J]) && leadPos.includes(DOC_J2), 'POSITIVE CONTROL (document search): list_asset_leads DOES carry document ids and titles for the executor — so the search used in (d) can see them');

  // Vault snapshot for Avery, before any task exists.
  const ESTATE_DOCS = [DOC_J, DOC_J2, DOC_AV, DOC_TA, DOC_OWN, DOC_SEALED];
  const vault = () => ESTATE_DOCS.map((d) => `${d.slice(-2)}:${as(AVERY, `select public.can_access_document('${d}')`)}:${q(`select exists (select 1 from public.file_open_resolve('${AVERY}', '${d}'))`)}`).join(' ');
  const vault0 = vault(), opens0 = q(`select count(*) from public.document_file_open_attempts`);
  check(/03:t:t/.test(vault0) && /04:t:f/.test(vault0) && /05:f:f/.test(vault0), `Avery's Vault before any task: DOC_AV visible and openable, DOC_TA visible only, the owner's note neither (${vault0})`);

  // ══ a · the journey ══
  say('\n── a · Jordan creates a task; Avery records a finding and completes it; Jordan reads it back ──');
  const INSTR = 'Review the credit union statement and summarize the next step.';
  // ══ 1 · a create aimed at a hand-off that no longer exists writes nothing ══
  say('\n── 1 · stale creation ──');
  const p1 = prepare(JORDAN, L1);
  say(`     measured 1 (prepare): ${redact(p1.raw)}`);
  check(keys(p1) === 'assignee,assignment' && keys(p1.assignee) === 'name,user_id' && p1.assignee.user_id === AVERY && p1.assignee.name === 'Avery Accountant' && p1.assignment === 1, '1 · Jordan prepares: { assignee: {Avery, "Avery Accountant"}, assignment: 1 }');
  const ca0 = createAudits(), audit0 = audits();
  real(JORDAN, `select public.assign_asset_lead('${L1}', '${BLAKE}')`, 'reassign to Blake');
  const stale1 = createAs(JORDAN, L1, INSTR, AVERY, 1);
  say(`     measured 1 (Avery, 1 after reassignment to Blake): ${stale1.refused} · tasks ${q(`select count(*) from public.asset_lead_tasks`)} · create audits ${createAudits() - ca0}`);
  check(stale1.refused === 'assignment_changed' && q(`select count(*) from public.asset_lead_tasks`) === '0' && createAudits() === ca0 && Number(audits()) === Number(audit0) + 1,
    '1 · Jordan reassigns to Blake, then creates with {Avery, 1} → assignment_changed; zero tasks exist; ZERO create audit events (the only new audit row is the reassignment)');
  check(list(AVERY).tasks?.length === 0 && list(BLAKE).tasks?.length === 0, '1 · Avery\'s and Blake\'s lists are empty');
  real(JORDAN, `select public.assign_asset_lead('${L1}', '${AVERY}')`, 'assign Avery');
  const p1b = prepare(JORDAN, L1);
  real(JORDAN, `select public.assign_asset_lead('${L1}', '${BLAKE}')`, 'to Blake');
  real(JORDAN, `select public.assign_asset_lead('${L1}', '${AVERY}')`, 'and back to Avery');
  const ca1 = createAudits();
  const stale2 = createAs(JORDAN, L1, INSTR, AVERY, p1b.assignment);
  say(`     measured 1 (A→B→A between prepare and create): prepared {Avery, ${p1b.assignment}}, lead now {Avery, ${epoch(L1)}} → ${stale2.refused}`);
  check(p1b.assignee?.user_id === AVERY && p1b.assignment === 3 && epoch(L1) === 5 && stale2.refused === 'assignment_changed' && q(`select count(*) from public.asset_lead_tasks`) === '0' && createAudits() === ca1,
    '1 · A→B→A between prepare and create: prepared {Avery, 3}, the lead is Avery again at 5 → assignment_changed; nothing created, no create audit');
  check(createAs(JORDAN, L1, '   ', AVERY, 3).refused === 'assignment_changed' && createAs(JORDAN, L1, INSTR, BLAKE, 5).refused === 'assignment_changed', '1 · the assignment is checked before the text (a stale create with empty text is still assignment_changed), and a wrong person at the right number is refused too');
  const p1c = prepare(JORDAN, L1);
  check(p1c.assignee?.user_id === AVERY && p1c.assignment === 5, '1 · a fresh prepare → {Avery, 5}');
  const c1 = createAs(JORDAN, L1, `   ${INSTR}   `, p1c.assignee.user_id, p1c.assignment);
  say(`     measured a (create): ${redact(c1.raw)}`);
  check(!c1.refused && keys(c1) === 'id,result' && c1.result === 'created' && isId(c1.id), `a · create → { id, result: "created" } (${c1.refused ?? c1.result})`);
  const T1 = c1.id;
  check(q(`select assignee_id || ':' || assignment_epoch from public.asset_lead_tasks where id = '${T1}'`) === `${AVERY}:5` && q(`select instructions from public.asset_lead_tasks where id = '${T1}'`) === INSTR, 'a · …and the create succeeds for that person under that assignment (Avery, 5); instructions are trimmed');
  const la = list(AVERY);
  say(`     measured a (Avery's list): ${redact(la.raw)}`);
  const ta = taskOf(la, T1);
  check(la.viewer === 'professional' && la.tasks.length === 1 && keys(ta) === PRO_KEYS && ta.lead_id === L1 && ta.lead_summary === 'Dana mentioned an account at a credit union' && ta.instructions === INSTR && ta.status === 'open' && ta.version === 1 && ta.finding === null && ta.completed_at === null,
    'a · Avery\'s list: viewer professional, the one task, EXACTLY the professional keys');
  const FINDING = 'Statement shows a savings balance; next step: request a closing letter from the credit union. FND-77';
  const s1 = save(AVERY, T1, 1, `  ${FINDING}  `);
  check(keys(s1) === 'result,version' && s1.result === 'saved' && s1.version === 2, `a · Avery saves a finding → { version: 2, result: "saved" } (${s1.refused ?? s1.version})`);
  const k1 = complete(AVERY, T1, 2);
  say(`     measured a (complete): ${redact(k1.raw)}`);
  check(keys(k1) === 'completed_at,result' && k1.result === 'completed' && !!k1.completed_at, 'a · Avery completes → { result: "completed", completed_at }');
  const lj = list(JORDAN);   // a new connection
  const tj = taskOf(lj, T1);
  say(`     measured a (Jordan's list, new connection): ${redact(JSON.stringify(tj))}`);
  check(lj.viewer === 'executor' && keys(tj) === EXEC_KEYS && keys(tj.assignee) === 'name,user_id' && keys(tj.completed_by) === 'name,user_id', 'a · Jordan\'s row has EXACTLY the executor keys');
  check(tj.status === 'completed' && tj.finding === FINDING && tj.completed_by.user_id === AVERY && tj.completed_by.name === 'Avery Accountant' && tj.completed_at === k1.completed_at && tj.assignee.name === 'Avery Accountant' && tj.assignee_is_current === true && tj.version === 3 && !!tj.finding_updated_at,
    'a · Jordan reads: status completed, the finding (trimmed), completed_by {Avery, "Avery Accountant"}, completed_at, assignee_is_current true, version 3');
  for (const [action, re] of [['asset_lead.task_created', /^(assignee_id|assignment|lead_id|task_id)$/], ['asset_lead.task_finding_saved', /^(lead_id|task_id|version)$/], ['asset_lead.task_completed', /^(lead_id|task_id|version)$/]]) {
    const m = lastMeta(action);
    check(!!m && Object.keys(JSON.parse(m)).every((k) => re.test(k)) && !/FND-77|credit union|Review the/i.test(m), `a · audit ${action}: ids (and a version or assignment number) only — no instructions, no finding`);
  }
  check(q(`select finding from public.asset_lead_tasks where id = '${T1}'`) === FINDING, '…positive control: the finding IS stored, so its absence from the audit means something');

  // ══ 3 · a completed task is immutable ══
  say('\n── 3 · a completed task is immutable ──');
  const done1 = taskRow(T1);
  const w1 = save(AVERY, T1, 3, 'rewrite'), w2 = complete(AVERY, T1, 3);
  const direct = [`update public.asset_lead_tasks set finding = 'edited directly' where id = '${T1}'`, `update public.asset_lead_tasks set status = 'open', completed_at = null, completed_by = null where id = '${T1}'`, `update public.asset_lead_tasks set version = version + 1 where id = '${T1}'`].map((sql) => run(undefined, sql));
  say(`     measured 3: save ${w1.refused} · complete ${w2.refused} · direct UPDATE as the table owner: ${direct.map((r) => r.ok ? 'ACCEPTED' : r.err).join(' · ')}`);
  check(w1.refused === 'task_wrong_state' && w2.refused === 'task_wrong_state', '3 · after completion, save and complete → task_wrong_state');
  check(direct.every((r) => !r.ok && /task_completed_immutable/.test(r.err)) && taskRow(T1) === done1 && q(`select finding from public.asset_lead_tasks where id = '${T1}'`) === FINDING, '3 · a DIRECT update of the finding, the status (reopen) or anything else on the completed row, as the table owner, is rejected by the guard; the row is byte-identical');
  check(run(undefined, `update public.asset_lead_tasks set instructions = instructions where status = 'open'`).ok, '3 · (positive control: the guard does not block an update of an OPEN task)');

  // ══ 4 · the reporter never sees a finding ══
  say('\n── 4 · the reporter ──');
  const riley = as(RILEY, `select public.list_asset_leads('${ESTATE}')`), jordanTasks = list(JORDAN).raw;
  check(riley.includes(L1) && jordanTasks.includes('FND-77'), '4 · POSITIVE CONTROLS: Riley\'s list_asset_leads DOES contain her lead, and the executor\'s task list DOES contain the finding text');
  check(!riley.includes('FND-77') && !riley.includes(T1) && !/"(finding|task|tasks|instructions)"/.test(riley) && /42501: not_estate_participant/.test(firstLine(fullError(RILEY, listSql(ESTATE)))), '4 · Riley (the reporter) gets 42501 on the task list, and her list_asset_leads carries no finding, no task id and no task key');

  // ══ e · the executor, validation, versions ══
  say('\n── e · the executor cannot act on Avery\'s task; validation; versions ──');
  const T2 = create(JORDAN, L1, 'Call the credit union and ask what they need.').id;
  const refSave = fullError(AVERY, saveSql(NO_TASK, 1, 'x')), refComplete = fullError(AVERY, completeSql(NO_TASK, 1));
  check(/^ERROR:\s+P0001: task_not_found$/m.test(refSave) && /^ERROR:\s+P0001: task_not_found$/m.test(refComplete) && !/DETAIL|HINT/.test(refSave + refComplete), `reference: a task that does not exist → P0001 task_not_found, no detail, no hint (${firstLine(refSave)})`);
  const tRow2 = taskRow(T2);
  check(fullError(JORDAN, saveSql(T2, 1, 'by the executor')) === refSave && fullError(JORDAN, completeSql(T2, 1)) === refComplete && fullError(JORDAN, completeSql(T1, 3)) === refComplete && taskRow(T2) === tRow2,
    'e · Jordan (the executor) saving or completing Avery\'s task → byte-identical to a nonexistent task; nothing changes');
  check(prepare(JORDAN, L3).refused === 'lead_not_assigned' && createAs(JORDAN, L3, 'Anything', null, 0).refused === 'lead_not_assigned', 'e · on a lead with no assigned professional: prepare → lead_not_assigned, and create (expecting nobody) → lead_not_assigned');
  check(create(JORDAN, L1, '   ').refused === 'instructions_required' && create(JORDAN, L1, 'x'.repeat(501)).refused === 'instructions_too_long' && create(JORDAN, L1, `  ${'x'.repeat(500)}  `).result === 'created', 'e · instructions: blank → instructions_required; 501 → instructions_too_long; 500 inside spaces → created');
  check(complete(AVERY, T2, 1).refused === 'finding_required', 'e · completing without a saved finding → finding_required');
  check(save(AVERY, T2, 1, '   ').refused === 'finding_required' && save(AVERY, T2, 1, 'y'.repeat(2001)).refused === 'finding_too_long' && taskRow(T2) === tRow2, 'e · finding: blank → finding_required; 2001 → finding_too_long; nothing changes');
  check(save(AVERY, T2, 1, `  ${'y'.repeat(2000)}  `).version === 2, 'e · 2000 characters inside spaces → saved, version 2');
  const tRow2b = taskRow(T2), auditsE = audits();
  check(save(AVERY, T2, 1, 'stale').refused === 'task_changed' && complete(AVERY, T2, 1).refused === 'task_changed' && save(AVERY, T2, 3, 'future').refused === 'task_changed' && save(AVERY, T2, null, 'none').refused === 'task_changed' && taskRow(T2) === tRow2b && audits() === auditsE,
    'e · stale version 1, a future 3 and null → task_changed on save and complete; the task row and the audit log are unchanged');
  check(save(AVERY, T1, 3, 'after completion').refused === 'task_wrong_state' && complete(AVERY, T1, 3).refused === 'task_wrong_state', 'e · the completed task at its current version: save and complete → task_wrong_state');
  // create's other refusals are 0073's own door, unchanged
  check([[AVERY, 'not_permitted'], [RILEY, 'not_permitted'], [STRANGER, 'lead_not_found'], [OWNER, 'lead_not_found']].every(([u, w]) => new RegExp(w).test(firstLine(fullError(u, prepareSql(L1))))), 'e · prepare gives anyone but the executor exactly 0073\'s door answers too');
  const doorAvery = firstLine(fullError(AVERY, createSql(L1, 'x'))), doorRiley = firstLine(fullError(RILEY, createSql(L1, 'x'))), doorStranger = firstLine(fullError(STRANGER, createSql(L1, 'x')));
  check(doorAvery === firstLine(fullError(AVERY, `select public.dismiss_asset_lead('${L1}')`)) && /42501: not_permitted/.test(doorAvery) && doorRiley === firstLine(fullError(RILEY, `select public.dismiss_asset_lead('${L1}')`)) && doorStranger === firstLine(fullError(STRANGER, `select public.dismiss_asset_lead('${L1}')`)) && /lead_not_found/.test(doorStranger)
     && [OWNER, TRUSTEE, OTHER_EXEC].every((u) => firstLine(fullError(u, createSql(L1, 'x'))) === doorStranger) && firstLine(fullError(JORDAN, createSql(NO_TASK, 'x'))) === doorStranger,
    `e · create by anyone but the executor gives exactly what 0073's door gives for the same lead (assigned professional and reporter: ${doorAvery.replace(/^ERROR:\s+/, '')}; owner, trustee, stranger, other executor, no lead: ${doorStranger.replace(/^ERROR:\s+/, '')})`);
  const L2c = as(JORDAN, createSql(L2, 'On a verified lead'));
  check(/lead_wrong_state/.test(L2c) && prepare(JORDAN, L2).refused === 'lead_wrong_state', 'e · a task cannot be prepared or created on a verified lead (0073\'s lead_wrong_state)');
  // the open-task limit, on a separate lead
  const p4 = prepare(JORDAN, L4);
  for (let i = 0; i < 20; i++) real(JORDAN, createSql(L4, `Limit task ${i + 1}`, p4.assignee.user_id, p4.assignment), 'limit task');
  check(create(JORDAN, L4, 'The 21st').refused === 'too_many_tasks', 'e · a lead with 20 open tasks → too_many_tasks');
  const oneOf = q(`select id from public.asset_lead_tasks where lead_id = '${L4}' order by created_at, id limit 1`);
  must(psql(`update public.asset_lead_tasks set status = 'completed', completed_by = '${AVERY}', completed_at = now(), finding = 'done', version = version + 1 where id = '${oneOf}';`), 'complete one limit task');
  check(create(JORDAN, L4, 'Fits again').result === 'created', 'e · with one of the 20 completed, a new task fits again — only OPEN tasks count');
  must(psql(`delete from public.asset_lead_tasks where lead_id = '${L4}';`), 'clear the limit tasks');

  // ══ c · everyone else ══
  say('\n── c · everyone else: one refusal on the list, one on the task routines ──');
  const refList = fullError(STRANGER, listSql(NO_ESTATE));
  check(/^ERROR:\s+42501: not_estate_participant$/m.test(refList) && !/DETAIL|HINT/.test(refList), `reference: an estate that does not exist → 42501 not_estate_participant (${firstLine(refList)})`);
  const tRow2c = taskRow(T2);
  for (const [who, uid] of [['an unrelated account', STRANGER], ['the estate owner', OWNER], ['the beneficiary who reported the lead', RILEY], ['a trustee-only designee', TRUSTEE], ['another estate\'s executor', OTHER_EXEC]]) {
    check(fullError(uid, listSql(ESTATE)) === refList && fullError(uid, saveSql(T2, 2, 'x')) === refSave && fullError(uid, completeSql(T2, 2)) === refComplete, `c · ${who}: list byte-identical to a nonexistent estate; save and complete on a REAL task byte-identical to a nonexistent task`);
  }
  check(fullError(JORDAN, listSql(null)) === refList && taskRow(T2) === tRow2c, 'c · a null estate is the same refusal; none of those calls changed the task');
  const lb0 = list(BLAKE);
  check(lb0.viewer === 'professional' && lb0.tasks.length === 0 && fullError(BLAKE, saveSql(T2, 2, 'x')) === refSave, 'c · Blake (a professional, not assigned): an empty list, and task_not_found on Avery\'s task');
  const laText = list(AVERY).raw, heldText = taskOf(list(AVERY), T2);
  check(keys(lb0) === 'tasks,viewer' && [heldText?.instructions, heldText?.finding, heldText?.lead_summary, T2].every((t) => !!t && laText.includes(t) && !lb0.raw.includes(t)),
    'c · Blake\'s whole answer is { viewer, tasks: [] } and carries none of the task\'s instructions, finding, lead summary or id (control: Avery\'s answer carries all four)');
  const noSession = [listSql(ESTATE), saveSql(T2, 2, 'x'), completeSql(T2, 2), createSql(L1, 'x'), prepareSql(L1)].map((sql) => fullError(null, sql));
  check(noSession.every((e) => /42501: auth_required/.test(firstLine(e))), 'no session: 42501 auth_required on all five');
  for (const [role, uid] of [['anon', null], ['service_role', null], ['service_role', AVERY]]) {
    check([listSql(ESTATE), saveSql(T2, 2, 'x'), completeSql(T2, 2), createSql(L1, 'x'), prepareSql(L1)].every((sql) => /42501: permission denied for function/.test(fullError(uid, sql, role))), `${role}${uid ? ' naming a person' : ''} cannot execute any of the five`);
  }
  check(/permission denied for function asset_lead_task_for_action/.test(fullError(AVERY, `select public.asset_lead_task_for_action('${T2}')`)) && /permission denied/.test(run(AVERY, 'select count(*) from public.asset_lead_tasks').err), 'nobody can call the internal door or read the table directly');
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'active');`), 'un-release');
  check(/P0001: leads_not_open/.test(firstLine(fullError(AVERY, saveSql(T2, 2, 'x')))) && /P0001: leads_not_open/.test(firstLine(fullError(JORDAN, listSql(ESTATE)))) && /P0001: leads_not_open/.test(firstLine(fullError(AVERY, listSql(ESTATE)))) && fullError(STRANGER, listSql(ESTATE)) === refList && fullError(BLAKE, saveSql(T2, 2, 'x')) === refSave && taskRow(T2) === tRow2c,
    'while leads are not open: the rightful assignee and the list for executor and professional get leads_not_open; a stranger and Blake are refused exactly as before; nothing changes');
  must(psql(`delete from public.estate_lifecycle where estate_id = '${ESTATE}'; insert into public.estate_lifecycle (estate_id, state) values ('${ESTATE}', 'released');`), 're-release');

  // An outsider is refused BEFORE the locks: they never queue on the estate's lock.
  const Lk = new Session(); await Lk.run('\\set VERBOSITY terse');
  await Lk.run('begin'); await Lk.run(`select public.asset_leads_take_lock('${ESTATE}')`);
  const So = await new Session().init(STRANGER);
  let doneO = false; const po = So.start(saveSql(T2, 2, 'x')).then((v) => { doneO = true; return v; });
  await sleep(1500); const outsiderWaited = !doneO;
  await Lk.run('commit'); const ro = await po; Lk.end(); So.end();
  check(!outsiderWaited && /task_not_found/.test(ro), `c · while the estate's lock is held, a stranger naming a real task is refused at once (did not wait: ${!outsiderWaited}) — an outsider never queues on the lock`);
  // A professional whose membership ends is no longer the task's rightful assignee, even while still named on it.
  const tRowM = taskRow(T2);
  must(psql(`update public.estate_memberships set status = 'revoked' where estate_id = '${ESTATE}' and user_id = '${AVERY}';`), 'revoke Avery\'s membership');
  check(fullError(AVERY, saveSql(T2, 2, 'after membership ended')) === refSave && fullError(AVERY, completeSql(T2, 2)) === refComplete && fullError(AVERY, listSql(ESTATE)) === refList && taskRow(T2) === tRowM,
    'c · Avery\'s membership revoked while still the lead\'s and the task\'s assignee: save and complete → task_not_found, the list → not_estate_participant, nothing changes');
  check(prepare(JORDAN, L1).refused === 'lead_not_assigned' && createAs(JORDAN, L1, 'For a former professional', AVERY, epoch(L1)).refused === 'lead_not_assigned', 'c · and the executor cannot prepare or give a new task on a lead whose assignee is no longer a professional (lead_not_assigned)');
  must(psql(`update public.estate_memberships set status = 'approved' where estate_id = '${ESTATE}' and user_id = '${AVERY}';`), 'restore Avery\'s membership');
  check(taskOf(list(AVERY), T2)?.version === 2, 'c · restored: Avery sees T2 again (positive control for the two refusals above)');
  // Lists and prepare are pure reads; lists are newest first.
  const auditsL = audits(), leadsL = q(`select md5(string_agg(l::text, ',' order by l.id)) from public.asset_leads l`);
  const lj3 = list(JORDAN), la3 = list(AVERY); prepare(JORDAN, L1); prepare(JORDAN, L1);
  check(audits() === auditsL && q(`select md5(string_agg(l::text, ',' order by l.id)) from public.asset_leads l`) === leadsL, 'the list and prepare write no audit row and change no lead');
  const dbOrder = q(`select string_agg(id::text, ',' order by created_at desc, id) from public.asset_lead_tasks where estate_id = '${ESTATE}'`);
  check(lj3.tasks.length >= 3 && q(`select count(distinct created_at) from public.asset_lead_tasks where estate_id = '${ESTATE}'`) === String(lj3.tasks.length) && lj3.tasks.map((t) => t.id).join() === dbOrder && lj3.tasks[lj3.tasks.length - 1].id === T1 && la3.tasks.map((t) => t.id).join() === lj3.tasks.filter((t) => t.status !== undefined && la3.tasks.some((x) => x.id === t.id)).map((t) => t.id).join(),
    `the list is newest first (${lj3.tasks.length} tasks with distinct creation times; the first task created is last), for the executor and the professional alike`);


  say('\n── d · a task changes nothing else ──');
  const T5 = create(JORDAN, L1, 'Confirm the account holder name.').id;
  check(save(AVERY, T5, 1, 'Name confirmed on the statement.').version === 2, 'd · Avery saves a finding on a fresh task');
  const totals = () => [
    as(OWNER, `select public.get_estate_discovery('${ESTATE}')`), as(OWNER, `select public.get_estate_readiness('${ESTATE}')`),
    as(RILEY, `select public.get_estate_discovery('${ESTATE}')`), as(BLAKE, `select public.get_estate_discovery('${ESTATE}')`), as(JORDAN, `select public.get_estate_discovery('${ESTATE}')`),
  ].join('\n§\n');
  const world = () => [
    q(`select md5(string_agg(l::text, ',' order by l.id)) from public.asset_leads l`),
    q(`select count(*) || ':' || coalesce(sum(approximate_value_cents), 0) from public.estate_assets where estate_id = '${ESTATE}'`),
    q(`select md5(coalesce(string_agg(a::text, ',' order by a.id), '')) from public.estate_assets a`),
    q(`select md5(coalesce(string_agg(r::text, ',' order by r.id), '')) from public.asset_recoveries r`),
    q(`select md5(coalesce(string_agg(e::text, ',' order by e.asset_id, e.doc_id), '')) from public.estate_asset_documents e`),
    q(`select md5(coalesce(string_agg(e::text, ',' order by e.lead_id, e.doc_id), '')) from public.asset_lead_evidence e`),
    q(`select count(*) from public.access_grants`) + ':' + q(`select count(*) from public.document_file_view_approvals`),
  ].join(' | ');
  const w0 = world(), t0 = totals(), leadStatus0 = q(`select status from public.asset_leads where id = '${L1}'`);
  say(`     measured d (before completion): lead L1 ${leadStatus0}; assets ${w0.split(' | ')[1]}; recoveries ${q('select count(*) from public.asset_recoveries')}; claim-draft tables ${q(`select case when to_regclass('public.asset_recovery_claim_drafts') is null then 'absent (0075 not on this branch)' else 'present' end`)}`);
  const k5 = complete(AVERY, T5, 2);
  check(k5.result === 'completed' && world() === w0 && totals() === t0 && q(`select status from public.asset_leads where id = '${L1}'`) === leadStatus0,
    'd · completing a task leaves byte-identical: every lead row (L1 still "investigating"), every asset, the asset count and sum, every recovery, every asset-document and lead-evidence link, every grant and approval, and every discovery/readiness payload');
  must(psql(`insert into public.estate_assets (id, estate_id, created_by, category, subtype, label, sensitivity, approximate_value_cents, currency) values ('${D(900)}', '${ESTATE}', '${OWNER}', 'bankAccount', 'savingsAccount', 'Probe', 'low', 777, 'USD');`), 'probe');
  const tp = totals(), wp = world();
  must(psql(`delete from public.estate_assets where id = '${D(900)}';`), 'remove probe');
  check(tp !== t0 && wp !== w0 && totals() === t0 && world() === w0, 'd · POSITIVE CONTROL: adding one real asset DOES change both comparisons (and removing it restores them)');
  const vault1 = vault();
  check(vault1 === vault0 && q(`select count(*) from public.document_file_open_attempts`) === opens0, `d · Avery's Vault after creating, saving and completing tasks is identical for every estate document (${vault1}), and no file-open attempt was recorded`);
  const realOpen = as(AVERY, `select count(*) from public.authorize_document_file_open('${DOC_AV}')`);
  check(realOpen === '1' && Number(q(`select count(*) from public.document_file_open_attempts`)) === Number(opens0) + 1, 'd · POSITIVE CONTROL: a REAL open by Avery does record an attempt — so the zero above means something');
  const all = RESPONSES.join('\n');
  check(RESPONSES.length >= 10 && ESTATE_DOCS.every((d) => !all.includes(d) && !all.includes(TITLE[d])), `d · none of the ${RESPONSES.length} responses the task routines gave contains any estate document id or title`);
  check(!/"(doc_id|title|evidence|asset_id|asset|recovery|draft|document)"/.test(all), 'd · and none carries a document, evidence, asset, recovery or draft key');

  // ══ b / 2 · Avery → Blake → Avery ══
  say('\n── 2 · Avery → Blake → Avery: a new assignment, not the old one restored ──');
  const held = taskOf(list(AVERY), T2);   // what Avery's screen holds: an open task with a saved finding
  const eHeld = epoch(L1);
  check(held?.version === 2 && held.status === 'open' && !!held.finding, `2 · Avery's screen holds T2: open, a saved finding, version 2, under assignment ${eHeld}`);
  check(real(JORDAN, `select public.assign_asset_lead('${L1}', '${BLAKE}')`, 'reassign to Blake') === 'assigned', '2 · Jordan reassigns L1 to Blake (0073\'s assign routine)');
  const tRowB = taskRow(T2), auditsB = audits();
  const bSave = fullError(AVERY, saveSql(T2, 2, 'still mine?')), bComplete = fullError(AVERY, completeSql(T2, 2));
  check(bSave === refSave && bComplete === refComplete && taskRow(T2) === tRowB && audits() === auditsB, '2 · while Blake holds the lead: Avery\'s save and complete (correct version) → task_not_found, byte-identical to a nonexistent task; nothing written');
  const lb2 = list(BLAKE);
  check(lb2.tasks.length === 0 && !lb2.raw.includes(T2) && fullError(BLAKE, saveSql(T2, 2, 'x')) === refSave, '2 · Blake (the new assignee) does not inherit Avery\'s tasks or findings, and cannot act on them (decision 1)');
  real(JORDAN, `select public.assign_asset_lead('${L1}', '${AVERY}')`, 'and back to Avery');
  const eBack = epoch(L1);
  const aSave = fullError(AVERY, saveSql(T2, 2, 'mine again?')), aComplete = fullError(AVERY, completeSql(T2, 2));
  const la2 = list(AVERY), lj2 = list(JORDAN);
  say(`     measured 2 (assigned back to Avery, assignment ${eHeld} → ${eBack}): Avery's list ${la2.tasks?.length} tasks · save ${firstLine(aSave)} · complete ${firstLine(aComplete)} · Jordan sees T2 current=${taskOf(lj2, T2)?.assignee_is_current}, finding kept=${taskOf(lj2, T2)?.finding === held.finding}`);
  check(eBack === eHeld + 2 && la2.viewer === 'professional' && la2.tasks.length === 0 && !la2.raw.includes(T2), `2 · ★ assigned back to Avery (assignment ${eHeld} → ${eBack}): her list does NOT contain T2 (decision 2)`);
  check(aSave === refSave && aComplete === refComplete && taskRow(T2) === tRowB, '2 · ★ her save and complete on T2 with its correct version → task_not_found, byte-identical to a nonexistent task; nothing written');
  check(taskOf(lj2, T2)?.assignee_is_current === false && taskOf(lj2, T2).assignee.name === 'Avery Accountant' && taskOf(lj2, T2).finding === held.finding && taskOf(lj2, T1)?.assignee_is_current === false && taskOf(lj2, T1).status === 'completed',
    '2 · Jordan still sees T2 with its finding, assignee Avery, assignee_is_current false — the history is kept');
  const p2 = prepare(JORDAN, L1);
  const T6 = createAs(JORDAN, L1, 'Under the renewed assignment: ask for the closing letter.', p2.assignee?.user_id, p2.assignment).id;
  const la6 = list(AVERY);
  check(p2.assignee?.user_id === AVERY && p2.assignment === eBack && la6.tasks.map((t) => t.id).join() === T6 && save(AVERY, T6, 1, 'Asked; letter requested.').version === 2, '2 · Jordan prepares and creates a fresh task for the renewed assignment → Avery sees ONLY the new task, and can save it');
  // The race: Avery's save waits on the lock while the lead goes to Blake and back to Avery in one transaction.
  const tRowR = taskRow(T6), auditsR = audits();
  const J = await new Session().init(JORDAN), A = await new Session().init(AVERY);
  await J.run('begin'); const ja = await J.run(`select public.assign_asset_lead('${L1}', '${BLAKE}')`); const jb = await J.run(`select public.assign_asset_lead('${L1}', '${AVERY}')`);
  let doneA = false; const pa = A.start(saveSql(T6, 2, 'saved during reassign-back')).then((v) => { doneA = true; return v; });
  await sleep(1500); const waited = !doneA;
  await J.run('commit'); const ra = await pa; J.end(); A.end();
  say(`     measured 2 (race): Jordan ${ja} then ${jb} in one transaction · Avery's save waited ${waited} · then ${redact(ra)}`);
  check(ja === 'assigned' && jb === 'assigned' && waited && /task_not_found/.test(ra) && taskRow(T6) === tRowR && Number(audits()) === Number(auditsR) + 2,
    '2 · RACE: Avery\'s save passes the first check and WAITS on the lock while Jordan reassigns to Blake and back to Avery; once that commits the save is refused (task_not_found) — the task is unchanged and the only new audit rows are the two assignments');
  const p3 = prepare(JORDAN, L1);
  const T7 = createAs(JORDAN, L1, 'Fresh task after the hand-back.', p3.assignee?.user_id, p3.assignment).id;
  const la7 = list(AVERY);
  check(la7.tasks.map((t) => t.id).join() === T7 && save(AVERY, T7, 1, 'Done.').version === 2 && complete(AVERY, T7, 2).result === 'completed', '2 · a fresh task for that assignment is the only one Avery sees, and she can save and complete it');

  } catch (e) { check(false, `verification threw: ${e.message.slice(0, 300)}`); }

  // ══ the runbook's own SQL ══
  say('\n── the runbook: rollback (held to a control built without 0077), and applying again ──');
  // The control: the same shim, bootstrap, stand-ins and migrations, in the same order, with ONLY 0077 left out.
  const routineLines = () => run(undefined, `select p.oid::regprocedure::text || ' ' || md5(p.prosrc) || ' ' || coalesce(p.proacl::text, '-') from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' order by 1`).rows.map((r) => r[0]);
  const tableLines = () => run(undefined, `select line from (
      select c.oid::regclass::text || ' ' || c.relkind::text || ' ' || coalesce(c.relacl::text, '-') || ' rls=' || c.relrowsecurity::text as line from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public'
      union all select 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || coalesce(column_default, '-') || ' ' || is_nullable from information_schema.columns where table_schema = 'public'
      union all select 'trigger ' || t.tgrelid::regclass::text || '.' || t.tgname || ' ' || t.tgfoid::regproc::text || ' ' || t.tgtype::text from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace where not t.tgisinternal and n.nspname = 'public'
      union all select 'policy ' || tablename || '.' || policyname || ' ' || cmd || ' ' || coalesce(qual, '-') || ' ' || coalesce(with_check, '-') from pg_policies where schemaname = 'public') x order by 1`).rows.map((r) => r[0]);
  must(spawnSync('docker', ['run', '-d', '--name', CONTROL, '-e', 'POSTGRES_PASSWORD=verify', 'postgres:16'], { encoding: 'utf8' }), 'docker run (control)');
  for (let i = 0; i < 60; i++) { if (spawnSync('docker', ['exec', CONTROL, 'pg_isready', '-U', 'postgres'], { stdio: 'ignore' }).status === 0) break; await sleep(1000); }
  await sleep(1500);
  const control = { applied: [] };
  ACTIVE = CONTROL;
  try {
    must(psql(readFileSync(join(BOOT, 'testing/PLATFORM_SHIM_NOT_PRODUCTION.sql'), 'utf8')), 'platform shim (control)');
    for (const f of phases) must(psql(readFileSync(join(BOOT, f), 'utf8')), `bootstrap ${f} (control)`);
    applyInOrder(ORDER.filter((f) => !f.startsWith('0077_')), control.applied);
    Object.assign(control, { fp: fingerprint(), tfp: tablesFp(), routines: routineLines(), tables: tableLines(), ours: q(`select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ${OURS}`) });
  } finally { ACTIVE = CONTAINER; }
  check(control.applied.join() === applied.filter((n) => n !== '0077').join() && control.applied.length === ORDER.length - 1 && ['0078', '0080', '0082'].every((n) => control.applied.includes(n)) && control.ours === '0',
    `the control: the same ${control.applied.length} migrations in the same order with only 0077 left out (0078, 0080 and 0082 present; none of 0077's routines)`);
  // POSITIVE CONTROL for the unfiltered comparison: before the rollback it DOES see 0077's objects, and only those.
  const extraRoutines = routineLines().filter((x) => !control.routines.includes(x)), extraTables = tableLines().filter((x) => !control.tables.includes(x));
  const OUR_NAMES = OURS.replace(/[()' ]/g, '').split(',');
  check(extraRoutines.length === 8 && extraRoutines.every((x) => OUR_NAMES.some((n) => x.startsWith(`${n}(`))) && extraTables.some((x) => x.startsWith('asset_lead_tasks ')) && extraTables.some((x) => x.startsWith('column asset_leads.assignment_epoch ')) && extraTables.filter((x) => x.startsWith('trigger ')).length === 2 && extraTables.every((x) => /asset_lead_tasks|assignment_epoch/.test(x)) && control.routines.every((x) => routineLines().includes(x)),
    `POSITIVE CONTROL (unfiltered comparison): before the rollback the database differs from the control by exactly 0077's eight routines and its own table, column and two triggers (${extraTables.length} lines, every one naming them) — and holds every routine the control holds, 0078, 0080 and 0082's included`);
  must(psql(runbookSql('rollback-0077')), 'runbook rollback');
  const firstDiff = (a, b) => { const A = new Set(a), B = new Set(b); return a.find((x) => !B.has(x)) ?? b.find((x) => !A.has(x)) ?? null; };
  const afterRoutines = routineLines(), afterTables = tableLines();
  const dR = firstDiff(afterRoutines, control.routines), dT = firstDiff(afterTables, control.tables);
  if (dR != null || dT != null) say(`     FIRST DIFFERENCE after rollback vs the control — routine: ${dR ?? 'none'} · table: ${dT ?? 'none'}`);
  check(fingerprint() === control.fp && tablesFp() === control.tfp && dR == null && dT == null && afterRoutines.length === control.routines.length && afterRoutines.length > 0,
    `★ after the rollback the database has the control's snapshot exactly — ${afterRoutines.length} routines and ${afterTables.length} relation, column, trigger and policy lines compared one by one, with privileges and RLS; nothing filtered`);
  check(firstRow(runbookSql('preflight-0077')) === '0 | 0 | read committed' && q(`select count(*) from information_schema.columns where table_name = 'asset_leads' and column_name = 'assignment_epoch'`) === '0', 'the runbook preflight agrees: the eight routines, the table, both triggers and the column are gone');
  must(exec(['-1'], sql0077), '0077 applied again after the rollback');
  check(firstRow(runbookSql('postcheck-0077')) === POST_EXPECTED, 'applying again restores the documented state');
  must(psql(runbookSql('rollback-0077') + `\nalter default privileges in schema public revoke execute on functions from authenticated; alter default privileges revoke execute on functions from public;`), 'default privileges withdrawn');
  must(exec(['-1'], sql0077), '0077 applied with no default grants');
  const L1now = q(`select id from public.asset_leads where summary = 'Dana mentioned an account at a credit union'`);
  real(JORDAN, `select public.assign_asset_lead('${L1now}', '${AVERY}')`, 'assign Avery');
  const pNew = parse(as(JORDAN, prepareSql(L1now)));
  const tNew = parse(as(JORDAN, createSql(L1now, 'After re-apply', pNew.assignee?.user_id, pNew.assignment)));
  check(firstRow(runbookSql('postcheck-0077')) === POST_EXPECTED && pNew.assignment === 0 && tNew.result === 'created' && parse(as(AVERY, listSql(ESTATE))).tasks?.length === 1 && parse(as(AVERY, saveSql(tNew.id, 1, 'ok'))).version === 2 && parse(as(AVERY, completeSql(tNew.id, 2))).result === 'completed',
    'applied on a database that grants new functions to nobody, all five routines are still callable — the grants are the migration\'s own');

  say(`\n${failures === 0 ? '✓' : '✗'} ${checks} checks, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exitCode = 2;
} finally {
  rm();
}
