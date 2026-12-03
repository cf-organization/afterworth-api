/**
 * LEAD TASKS (Block 5, migration 0077) — static pins on the source.
 *
 * ★ WHAT THIS IS AND IS NOT. Who may create, see and act on a task, and what a task never changes, are
 *   proven by EXECUTION on a real database by scripts/verifyLeadTasks.mjs. This file holds the source
 *   text to what a reviewer would otherwise re-read: the mirror is the migration; 0077 changes no 0073
 *   routine and names nothing from 0074/0075/0076; creating goes through 0073's lead door and checks the
 *   assignment before anything else; one "current task" rule everywhere; the task door asks the same
 *   question before and after the locks; a completed task is guarded; no response or audit row carries
 *   text it must not.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const migration = read("../db/migrations/0077_20261203_lead_tasks.sql");
const mirror = read("../db/functions/lead_tasks.sql");
const runbook = read("../docs/lead-tasks.md");
const code = (s: string) => s.replace(/--[^\n]*/g, "");
const sql = code(migration);
const routine = (name: string) => {
  const from = migration.indexOf(`create or replace function public.${name}(`);
  expect(from, `${name} is present`).toBeGreaterThan(-1);
  return code(migration.slice(from, migration.indexOf("$function$;", from)));
};
const ROUTINES = ["asset_leads_assignment_epoch", "asset_lead_tasks_completed_guard", "prepare_asset_lead_task", "create_asset_lead_task", "list_asset_lead_tasks", "asset_lead_task_for_action", "save_asset_lead_task_finding", "complete_asset_lead_task"];

describe("source of truth", () => {
  it("db/functions/lead_tasks.sql is the migration's own text below its prerequisite guard", () => {
    const marker = "-- ── asset_leads.assignment_epoch ─";
    expect(migration.indexOf(marker)).toBeGreaterThan(0);
    expect(mirror.indexOf(marker)).toBeGreaterThan(0);
    const body = migration.slice(migration.indexOf(marker));
    expect(body.length).toBeGreaterThan(12_000); // positive control: there IS a body to compare
    expect(mirror.slice(mirror.indexOf(marker))).toBe(body);
  });
  it("the runbook's preflight, postcheck and rollback name every routine and the table", () => {
    for (const marker of ["-- preflight-0077", "-- postcheck-0077", "-- rollback-0077"]) {
      const at = runbook.indexOf(marker);
      expect(at, marker).toBeGreaterThan(-1);
      const block = runbook.slice(at, runbook.indexOf("```", at));
      for (const n of [...ROUTINES, "asset_lead_tasks"]) expect(block, `${marker} names ${n}`).toContain(n);
      if (marker !== "-- preflight-0077") expect(block).toContain("assignment_epoch");
    }
    expect(runbook).toContain("db/migrations/0077_20261203_lead_tasks.sql");
  });
});

describe("what 0077 creates, and what it never touches", () => {
  it("creates exactly one table, one column, two triggers and eight functions — and drops only its own triggers", () => {
    expect([...sql.matchAll(/create table if not exists public\.([a-z_]+)/g)].map((m) => m[1])).toEqual(["asset_lead_tasks"]);
    expect([...sql.matchAll(/create or replace function public\.([a-z_]+)\(/g)].map((m) => m[1])).toEqual(ROUTINES);
    expect([...sql.matchAll(/create trigger ([a-z_]+)\s+before update on public\.([a-z_]+)/g)].map((m) => `${m[1]}@${m[2]}`)).toEqual(["asset_leads_assignment_epoch@asset_leads", "asset_lead_tasks_completed_guard@asset_lead_tasks"]);
    expect([...sql.matchAll(/alter table public\.([a-z_]+) ([^;]+);/g)].map((m) => `${m[1]}: ${m[2]}`)).toEqual(["asset_leads: add column if not exists assignment_epoch integer not null default 0", "asset_lead_tasks: enable row level security"]);
    expect([...sql.matchAll(/\bdrop\s+([^;]+);/gi)].map((m) => m[1])).toEqual(["trigger if exists asset_leads_assignment_epoch on public.asset_leads", "trigger if exists asset_lead_tasks_completed_guard on public.asset_lead_tasks"]);
    expect(sql).not.toMatch(/create\s+policy|alter\s+policy|grant\s+(?:select|insert|update|delete|all)/i);
  });
  it("the assignment trigger bumps on any change of assignee, and keeps the number otherwise", () => {
    const t = routine("asset_leads_assignment_epoch");
    expect(t).toContain("if new.assigned_professional_id is distinct from old.assigned_professional_id then\n    new.assignment_epoch := old.assignment_epoch + 1;\n  else\n    new.assignment_epoch := old.assignment_epoch;");
  });
  it("re-creates and writes no 0073 object, and alters 0073's table only to add the assignment column", () => {
    const m0073 = read("../db/migrations/0073_20261202_asset_leads.sql");
    const owned = [...m0073.matchAll(/create (?:or replace function|table if not exists) public\.([a-z_]+)/g)].map((m) => m[1]);
    expect(owned).toContain("assign_asset_lead"); // positive control: the list is real
    for (const name of owned) {
      expect(sql, `0077 re-creates ${name}`).not.toMatch(new RegExp(`create (?:or replace function|table if not exists) public\\.${name}\\b`));
      if (name !== "asset_leads") expect(sql, `0077 alters ${name}`).not.toMatch(new RegExp(`alter (?:table|function) (?:if exists )?public\\.${name}\\b`));
    }
    expect(sql).not.toMatch(/\b(?:insert into|update|delete from)\s+public\.(?!asset_lead_tasks\b)[a-z_]+/);
    expect(sql).not.toMatch(/update\s+public\.asset_leads\b/);
  });
  it("is independent of 0074, 0075 and 0076", () => {
    for (const name of ["list_death_verification_evidence", "vault_document_disclosure", "asset_recovery", "claim_draft", "death_verification"]) expect(sql).not.toContain(name);
    expect(readdirSync(new URL("../db/migrations/", import.meta.url)).filter((f) => /^007[456]_/.test(f))).toEqual([]);
    expect(runbook).toMatch(/Independent of 0074, 0075 and 0076/);
  });
  it("names no document, title, evidence, grant or Vault routine", () => {
    expect(sql).not.toMatch(/documents|doc_id|title|evidence|access_grants|can_access_document|file_open|asset_lead_can_review_document|estate_assets/);
  });
  it("privileges: four routines for signed-in people, one internal door, no table access", () => {
    for (const fn of ["prepare_asset_lead_task(uuid)", "create_asset_lead_task(uuid, text, uuid, integer)", "list_asset_lead_tasks(uuid)", "save_asset_lead_task_finding(uuid, integer, text)", "complete_asset_lead_task(uuid, integer)"]) {
      expect(sql).toContain(`revoke execute on function public.${fn} from public, anon, service_role;`);
      expect(sql).toContain(`grant  execute on function public.${fn} to authenticated;`);
    }
    for (const fn of ["asset_lead_task_for_action(uuid)", "asset_leads_assignment_epoch()", "asset_lead_tasks_completed_guard()"]) expect(sql).toContain(`revoke execute on function public.${fn} from public, anon, authenticated, service_role;`);
    expect(sql).toContain("alter table public.asset_lead_tasks enable row level security;");
    expect(sql).toContain("revoke all on table public.asset_lead_tasks from public, anon, authenticated, service_role;");
    expect((sql.match(/\bgrant\b/gi) ?? []).length).toBe(5);
  });
});

describe("the gates", () => {
  it("prepare and create go through 0073's lead door, executor only", () => {
    for (const fn of ["prepare_asset_lead_task", "create_asset_lead_task"]) expect(routine(fn)).toContain("a := public.asset_lead_for_action(p_lead_id, array['executor'], array['reported', 'investigating']);");
    expect(routine("prepare_asset_lead_task")).not.toMatch(/write_audit|insert into|update public|delete from/);
  });
  it("create checks the assignment FIRST after the door — before any other check, any insert and any audit row", () => {
    const c = routine("create_asset_lead_task");
    const at = (n: string) => { const i = c.indexOf(n); expect(i, n).toBeGreaterThan(-1); return i; };
    const order = [at("asset_lead_for_action("), at("raise exception 'assignment_changed'"), at("raise exception 'lead_not_assigned'"), at("raise exception 'instructions_required'"),
      at("raise exception 'too_many_tasks'"), at("insert into public.asset_lead_tasks"), at("perform public.write_audit(")];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect((c.match(/write_audit/g) ?? []).length).toBe(1);
    expect(c).toContain("if (a.o_lead).assigned_professional_id is distinct from p_expected_assignee\n     or (a.o_lead).assignment_epoch is distinct from p_assignment then");
    expect(c).toContain("values ((a.o_lead).estate_id, p_lead_id, (a.o_lead).assigned_professional_id, (a.o_lead).assignment_epoch, v_text, auth.uid())");
  });
  it("one current-task rule — same assignee AND same assignment — in the list, the door and assignee_is_current", () => {
    expect(routine("list_asset_lead_tasks")).toContain("and l.assigned_professional_id = v_uid\n       and l.assignment_epoch = t.assignment_epoch;");
    expect(routine("list_asset_lead_tasks")).toContain("'assignee_is_current', l.assigned_professional_id is not distinct from t.assignee_id\n                                    and l.assignment_epoch = t.assignment_epoch,");
    expect((routine("asset_lead_task_for_action").match(/or l\.assignment_epoch is distinct from t\.assignment_epoch/g) ?? []).length).toBe(2);
  });
  it("a completed task is guarded at the table", () => {
    expect(routine("asset_lead_tasks_completed_guard")).toContain("if old.status = 'completed' then\n    raise exception 'task_completed_immutable' using errcode = 'P0001';");
  });
  it("the task door asks the same question before and after the locks, in 0073's lock order", () => {
    const d = routine("asset_lead_task_for_action");
    const question = "t.id is null or l.id is null or t.assignee_id is distinct from v_uid or l.assigned_professional_id is distinct from v_uid\n     or l.assignment_epoch is distinct from t.assignment_epoch\n     or public.asset_lead_role(t.estate_id, v_uid) is distinct from 'professional'";
    const first = d.indexOf(question), second = d.lastIndexOf(question);
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    const lock = d.indexOf("perform public.asset_leads_take_lock(t.estate_id);");
    const leadLock = d.indexOf("from public.asset_leads where id = t.lead_id for update;");
    const taskLock = d.indexOf("from public.asset_lead_tasks where id = p_task_id for update;");
    expect([first, lock, leadLock, taskLock, second]).toEqual([first, lock, leadLock, taskLock, second].slice().sort((a, b) => a - b));
    expect([...d.matchAll(/raise exception '([a-z_]+)'/g)].map((m) => m[1])).toEqual(["auth_required", "task_not_found", "task_not_found", "leads_not_open"]);
  });
  it("save and complete decide nothing about who may act — the door does", () => {
    for (const fn of ["save_asset_lead_task_finding", "complete_asset_lead_task"]) {
      const b = routine(fn);
      expect(b).toContain("t := public.asset_lead_task_for_action(p_task_id);");
      expect(b).not.toMatch(/asset_lead_role|assigned_professional_id|task_not_found/);
    }
  });
  it("the list gate is executor or professional, before whether leads are open, with 0073's estate refusal", () => {
    const l = routine("list_asset_lead_tasks");
    expect(l).toContain("if v_role is null or v_role not in ('executor', 'professional') then");
    expect(l.indexOf("not_estate_participant")).toBeLessThan(l.indexOf("asset_leads_open"));
    expect(l).toContain("and t.assignee_id = v_uid\n       and l.assigned_professional_id = v_uid\n       and l.assignment_epoch = t.assignment_epoch;");
  });
});

describe("what is returned and what is written", () => {
  const keysOf = (body: string) => [...new Set([...body.matchAll(/'([a-z_]+)',\s*(?![\s'])/g)].map((m) => m[1]))];
  it("every routine answers with exactly its documented keys", () => {
    expect(keysOf(routine("list_asset_lead_tasks")).sort()).toEqual(
      ["assignee", "assignee_is_current", "completed_at", "completed_by", "created_at", "finding", "finding_updated_at", "id", "instructions", "lead_id", "lead_summary", "name", "status", "tasks", "user_id", "version", "viewer"].sort());
    expect(routine("create_asset_lead_task")).toContain("return jsonb_build_object('id', v_id, 'result', 'created');");
    expect(keysOf(routine("prepare_asset_lead_task")).sort()).toEqual(["assignee", "assignment", "name", "user_id"]);
    expect(routine("save_asset_lead_task_finding")).toContain("return jsonb_build_object('version', t.version, 'result', 'saved');");
    expect(routine("complete_asset_lead_task")).toContain("return jsonb_build_object('result', 'completed', 'completed_at', t.completed_at);");
  });
  it("audit rows carry ids (and a version) only — never the instructions or the finding", () => {
    for (const fn of ["create_asset_lead_task", "save_asset_lead_task_finding", "complete_asset_lead_task"]) {
      const b = routine(fn);
      const at = b.indexOf("perform public.write_audit(");
      expect(at, fn).toBeGreaterThan(-1);
      const audit = b.slice(at, b.indexOf(";", at));
      expect(audit, fn).not.toMatch(/v_text|instructions|finding'|t\.finding|p_finding|p_instructions/);
    }
    expect(routine("list_asset_lead_tasks")).not.toMatch(/write_audit|for update|take_lock/);
  });
  it("completion writes the task and nothing else", () => {
    const c = routine("complete_asset_lead_task");
    expect([...c.matchAll(/\b(?:update|insert into|delete from)\s+public\.([a-z_]+)/g)].map((m) => m[1])).toEqual(["asset_lead_tasks"]);
  });
});
