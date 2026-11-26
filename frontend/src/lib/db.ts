import { supabase } from "./supabase";
import type {
  Activity,
  AppNotification,
  AppUser,
  AuditEntry,
  Campaign,
  Captain,
  CaptainDetail,
  DashboardSummary,
  DealApproval,
  EmailMessage,
  EmailReply,
  EmailSettings,
  EngineDashboard,
  EngineRun,
  Facility,
  FacilityDetail,
  Lead,
  LeadContact,
  LeadDetail,
  LeadEmailEligibility,
  LeadResearch,
  Outreach,
  PipelineDef,
  PipelineKey,
  PipelineMetrics,
  PipelineStageDef,
  RolePermissions,
  ScorecardTarget,
  SponsorDeliverable,
  SponsorPackage,
  SponsorScorecard,
  Suppression,
  Task,
  UserRole,
} from "@/types";

/** Run a Supabase query, throw a clean Error on failure, return the data. */
async function run<T>(
  builder: PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T> {
  const { data, error } = await builder;
  if (error) throw new Error(error.message);
  return data as T;
}

// ---------------------------------------------------------------------------
// Select shapes (PostgREST embeds).
// ---------------------------------------------------------------------------
const LEAD_SELECT = "*, assignee:assigned_to(id,full_name), campaigns:campaign_id(id,name)";
const FACILITY_SELECT = "*, assignee:assigned_to(id,full_name)";
const CAPTAIN_SELECT = "*, assignee:assigned_to(id,full_name)";
const TASK_SELECT =
  "*, assignee:assigned_to(id,full_name), leads:lead_id(id,full_name,company_name), facilities:facility_id(id,name), captains:captain_id(id,full_name)";
const OUTREACH_SELECT =
  "*, leads:lead_id(id,full_name,company_name), facilities:facility_id(id,name), captains:captain_id(id,full_name), campaigns:campaign_id(id,name), author:created_by(id,full_name)";
const ACTIVITY_SELECT =
  "*, author:created_by(id,full_name), leads:lead_id(id,full_name,company_name), facilities:facility_id(id,name), captains:captain_id(id,full_name)";
const APPROVAL_SELECT =
  "*, requester:requested_by(id,full_name), decider:decided_by(id,full_name), leads:lead_id(id,full_name,company_name)";
const DELIVERABLE_SELECT = "*, owner_user:owner(id,full_name)";

// ===========================================================================
// PIPELINES / STAGES (configurable — Settings)
// ===========================================================================
export function listPipelines(): Promise<PipelineDef[]> {
  return run<PipelineDef[]>(
    supabase.from("pipelines").select("*").order("sort_order"),
  ).then((r) => r ?? []);
}

export function listPipelineStages(pipeline?: PipelineKey): Promise<PipelineStageDef[]> {
  let q = supabase.from("pipeline_stages").select("*");
  if (pipeline) q = q.eq("pipeline_key", pipeline);
  return run<PipelineStageDef[]>(q.order("sort_order")).then((r) => r ?? []);
}

export function createPipelineStage(body: Partial<PipelineStageDef>): Promise<PipelineStageDef> {
  return run<PipelineStageDef[]>(
    supabase.from("pipeline_stages").insert(body).select("*"),
  ).then((r) => r[0]);
}

export function updatePipelineStage(id: string, body: Partial<PipelineStageDef>): Promise<PipelineStageDef> {
  return run<PipelineStageDef[]>(
    supabase.from("pipeline_stages").update(body).eq("id", id).select("*"),
  ).then((r) => r[0]);
}

export async function deletePipelineStage(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("pipeline_stages").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

// ===========================================================================
// LEADS (Sponsor / Investor / Strategic Partnership / User Acquisition)
// ===========================================================================
export interface LeadFilters {
  q?: string;
  pipeline?: string;
  lead_type?: string;
  stage?: string;
  temperature?: string;
  priority?: string;
  source?: string;
  status?: string;
  assigned_to?: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function leadQuery(f: LeadFilters, select = LEAD_SELECT, count?: "exact"): any {
  let q = supabase.from("leads").select(select, count ? { count } : undefined);
  if (f.q) {
    const s = f.q.replace(/[,()]/g, " ");
    q = q.or(
      `full_name.ilike.%${s}%,company_name.ilike.%${s}%,email.ilike.%${s}%,location_city.ilike.%${s}%,company_domain.ilike.%${s}%`,
    );
  }
  if (f.pipeline) q = q.eq("pipeline", f.pipeline);
  if (f.lead_type) q = q.eq("lead_type", f.lead_type);
  if (f.stage) q = q.eq("stage", f.stage);
  if (f.temperature) q = q.eq("temperature", f.temperature);
  if (f.priority) q = q.eq("priority", f.priority);
  if (f.source) q = q.eq("source", f.source);
  if (f.status) q = q.eq("status", f.status);
  if (f.assigned_to) q = q.eq("assigned_to", f.assigned_to);
  return q.order("last_activity_at", { ascending: false }).order("id");
}

// The API returns at most 1,000 rows per request, so whole-list reads are
// fetched in chunks; with the engine adding ~80 leads a day a single request
// would silently drop leads within two weeks.
const CHUNK = 1000;

export async function listLeads(f: LeadFilters = {}): Promise<Lead[]> {
  const all: Lead[] = [];
  for (let from = 0; ; from += CHUNK) {
    const rows = await run<Lead[]>(leadQuery(f).range(from, from + CHUNK - 1));
    all.push(...(rows ?? []));
    if (!rows || rows.length < CHUNK) return all;
  }
}

/** One page of leads plus the total matching the filters (Leads table). */
export async function listLeadsPage(
  f: LeadFilters,
  page: number,
  pageSize: number,
): Promise<{ rows: Lead[]; total: number }> {
  const from = page * pageSize;
  const { data, error, count } = await leadQuery(f, LEAD_SELECT, "exact").range(from, from + pageSize - 1);
  if (error) throw new Error(error.message);
  return { rows: (data ?? []) as Lead[], total: count ?? 0 };
}

export function getLead(id: string): Promise<Lead> {
  return run<Lead>(supabase.from("leads").select(LEAD_SELECT).eq("id", id).single());
}

export async function getLeadDetail(id: string): Promise<LeadDetail> {
  const [lead, outreach, tasks, activities, contacts, approvals, deliverables, research] = await Promise.all([
    getLead(id),
    run<Outreach[]>(
      supabase.from("outreach").select(OUTREACH_SELECT).eq("lead_id", id).order("occurred_at", { ascending: false }),
    ),
    run<Task[]>(
      supabase.from("tasks").select(TASK_SELECT).eq("lead_id", id).order("due_at", { ascending: true }),
    ),
    run<Activity[]>(
      supabase
        .from("activities")
        .select(ACTIVITY_SELECT)
        .eq("lead_id", id)
        .order("created_at", { ascending: false })
        .limit(100),
    ),
    run<LeadContact[]>(
      supabase.from("lead_contacts").select("*").eq("lead_id", id).order("created_at"),
    ),
    run<DealApproval[]>(
      supabase.from("deal_approvals").select(APPROVAL_SELECT).eq("lead_id", id).order("requested_at", { ascending: false }),
    ),
    run<SponsorDeliverable[]>(
      supabase.from("sponsor_deliverables").select(DELIVERABLE_SELECT).eq("lead_id", id).order("due_date", { ascending: true, nullsFirst: false }),
    ),
    run<LeadResearch[]>(
      supabase
        .from("lead_research")
        .select("*, author:created_by(id,full_name)")
        .eq("lead_id", id)
        .order("created_at", { ascending: false })
        .limit(10),
    ),
  ]);
  return {
    ...lead,
    outreach: outreach ?? [],
    tasks: tasks ?? [],
    activities: activities ?? [],
    contacts: contacts ?? [],
    approvals: approvals ?? [],
    deliverables: deliverables ?? [],
    research: research ?? [],
  };
}

export function createLead(body: Partial<Lead>): Promise<Lead> {
  return run<Lead[]>(supabase.from("leads").insert(body).select(LEAD_SELECT)).then((r) => r[0]);
}

export function updateLead(id: string, body: Partial<Lead>): Promise<Lead> {
  return run<Lead[]>(supabase.from("leads").update(body).eq("id", id).select(LEAD_SELECT)).then((r) => r[0]);
}

export function updateLeadStage(id: string, stage: string): Promise<Lead> {
  return updateLead(id, { stage });
}

export async function deleteLead(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("leads").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

/** Bulk insert leads (CSV import). Chunked; returns count inserted. */
export async function createLeadsBulk(rows: Partial<Lead>[]): Promise<number> {
  let inserted = 0;
  for (let i = 0; i < rows.length; i += 200) {
    const chunk = rows.slice(i, i + 200);
    const { data, error } = await supabase.from("leads").insert(chunk).select("id");
    if (error) throw new Error(error.message);
    inserted += data?.length ?? 0;
  }
  return inserted;
}

// ===========================================================================
// FACILITIES (§10)
// ===========================================================================
export interface FacilityFilters {
  q?: string;
  stage?: string;
  status?: string;
  assigned_to?: string;
}

export function listFacilities(f: FacilityFilters = {}): Promise<Facility[]> {
  let q = supabase.from("facilities").select(FACILITY_SELECT);
  if (f.q) q = q.or(`name.ilike.%${f.q}%,city.ilike.%${f.q}%,area.ilike.%${f.q}%`);
  if (f.stage) q = q.eq("stage", f.stage);
  if (f.status) q = q.eq("status", f.status);
  if (f.assigned_to) q = q.eq("assigned_to", f.assigned_to);
  return run<Facility[]>(q.order("name")).then((r) => r ?? []);
}

export function getFacility(id: string): Promise<Facility> {
  return run<Facility>(supabase.from("facilities").select(FACILITY_SELECT).eq("id", id).single());
}

export async function getFacilityDetail(id: string): Promise<FacilityDetail> {
  const [facility, outreach, tasks, activities] = await Promise.all([
    getFacility(id),
    run<Outreach[]>(
      supabase.from("outreach").select(OUTREACH_SELECT).eq("facility_id", id).order("occurred_at", { ascending: false }),
    ),
    run<Task[]>(
      supabase.from("tasks").select(TASK_SELECT).eq("facility_id", id).order("due_at", { ascending: true }),
    ),
    run<Activity[]>(
      supabase
        .from("activities")
        .select(ACTIVITY_SELECT)
        .eq("facility_id", id)
        .order("created_at", { ascending: false })
        .limit(100),
    ),
  ]);
  return { ...facility, outreach: outreach ?? [], tasks: tasks ?? [], activities: activities ?? [] };
}

export function createFacility(body: Partial<Facility>): Promise<Facility> {
  return run<Facility[]>(supabase.from("facilities").insert(body).select(FACILITY_SELECT)).then((r) => r[0]);
}

export function updateFacility(id: string, body: Partial<Facility>): Promise<Facility> {
  return run<Facility[]>(
    supabase.from("facilities").update(body).eq("id", id).select(FACILITY_SELECT),
  ).then((r) => r[0]);
}

export async function deleteFacility(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("facilities").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

// ===========================================================================
// CAPTAINS & COMMUNITIES (§12)
// ===========================================================================
export interface CaptainFilters {
  q?: string;
  stage?: string;
  active?: boolean;
  assigned_to?: string;
}

export function listCaptains(f: CaptainFilters = {}): Promise<Captain[]> {
  let q = supabase.from("captains").select(CAPTAIN_SELECT);
  if (f.q) q = q.or(`full_name.ilike.%${f.q}%,community.ilike.%${f.q}%,area.ilike.%${f.q}%`);
  if (f.stage) q = q.eq("stage", f.stage);
  if (f.active !== undefined) q = q.eq("active", f.active);
  if (f.assigned_to) q = q.eq("assigned_to", f.assigned_to);
  return run<Captain[]>(q.order("full_name")).then((r) => r ?? []);
}

export function getCaptain(id: string): Promise<Captain> {
  return run<Captain>(supabase.from("captains").select(CAPTAIN_SELECT).eq("id", id).single());
}

export async function getCaptainDetail(id: string): Promise<CaptainDetail> {
  const [captain, outreach, tasks, activities] = await Promise.all([
    getCaptain(id),
    run<Outreach[]>(
      supabase.from("outreach").select(OUTREACH_SELECT).eq("captain_id", id).order("occurred_at", { ascending: false }),
    ),
    run<Task[]>(
      supabase.from("tasks").select(TASK_SELECT).eq("captain_id", id).order("due_at", { ascending: true }),
    ),
    run<Activity[]>(
      supabase
        .from("activities")
        .select(ACTIVITY_SELECT)
        .eq("captain_id", id)
        .order("created_at", { ascending: false })
        .limit(100),
    ),
  ]);
  return { ...captain, outreach: outreach ?? [], tasks: tasks ?? [], activities: activities ?? [] };
}

export function createCaptain(body: Partial<Captain>): Promise<Captain> {
  return run<Captain[]>(supabase.from("captains").insert(body).select(CAPTAIN_SELECT)).then((r) => r[0]);
}

export function updateCaptain(id: string, body: Partial<Captain>): Promise<Captain> {
  return run<Captain[]>(
    supabase.from("captains").update(body).eq("id", id).select(CAPTAIN_SELECT),
  ).then((r) => r[0]);
}

export async function deleteCaptain(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("captains").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

// ===========================================================================
// ACTIVITIES
// ===========================================================================
export function listActivities(limit = 60): Promise<Activity[]> {
  return run<Activity[]>(
    supabase.from("activities").select(ACTIVITY_SELECT).order("created_at", { ascending: false }).limit(limit),
  ).then((r) => r ?? []);
}

export async function createActivity(body: Partial<Activity>): Promise<Activity> {
  const { data: userData } = await supabase.auth.getUser();
  const payload = { ...body, created_by: body.created_by ?? userData.user?.id ?? null };
  return run<Activity[]>(supabase.from("activities").insert(payload).select(ACTIVITY_SELECT)).then((r) => r[0]);
}

// ===========================================================================
// NOTIFICATIONS
// ===========================================================================
export function listNotifications(): Promise<AppNotification[]> {
  return run<AppNotification[]>(
    supabase.from("notifications").select("*").order("created_at", { ascending: false }).limit(50),
  ).then((r) => r ?? []);
}

export async function markNotificationRead(id: string): Promise<void> {
  const { error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("id", id);
  if (error) throw new Error(error.message);
}

export async function markAllNotificationsRead(): Promise<void> {
  const { error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .is("read_at", null);
  if (error) throw new Error(error.message);
}

export async function createNotification(body: Partial<AppNotification>): Promise<void> {
  const { error } = await supabase.from("notifications").insert(body);
  if (error) throw new Error(error.message);
}

// ===========================================================================
// USERS (staff)
// ===========================================================================
export function listUsers(): Promise<AppUser[]> {
  return run<AppUser[]>(
    supabase
      .from("users")
      .select("id,email,full_name,role,department,title,phone,avatar_url,is_active,created_at")
      .order("created_at"),
  ).then((r) => r ?? []);
}

export async function updateUser(id: string, body: Partial<AppUser>): Promise<void> {
  const { error } = await supabase.from("users").update(body).eq("id", id);
  if (error) throw new Error(error.message);
}

// ===========================================================================
// GOVERNANCE — role permissions, audit log, privileged user management
// ===========================================================================
export function listRolePermissions(): Promise<RolePermissions[]> {
  return run<RolePermissions[]>(
    supabase.from("role_permissions").select("*").order("role"),
  ).then((r) => r ?? []);
}

export async function updateRolePermissions(
  role: UserRole,
  patch: Partial<RolePermissions>,
): Promise<void> {
  const { error } = await supabase.from("role_permissions").update(patch).eq("role", role);
  if (error) throw new Error(error.message);
}

export function listAuditLog(limit = 50): Promise<AuditEntry[]> {
  return run<AuditEntry[]>(
    supabase.from("audit_log").select("*").order("created_at", { ascending: false }).limit(limit),
  ).then((r) => r ?? []);
}

export type ManageUsersAction =
  | { action: "create"; email: string; password: string; full_name?: string; role: UserRole }
  | { action: "set_role"; user_id: string; role: UserRole }
  | { action: "set_active"; user_id: string; active: boolean }
  | { action: "delete"; user_id: string };

/** Calls the `manage-users` Edge Function (service-role, super_admin-only). */
export async function manageUsers(payload: ManageUsersAction): Promise<void> {
  const { data, error } = await supabase.functions.invoke("manage-users", { body: payload });
  if (error) {
    let msg = error.message || "Request failed";
    const ctx = (error as { context?: unknown }).context as Response | undefined;
    if (ctx && typeof ctx.json === "function") {
      try {
        const body = await ctx.json();
        if (body?.error) msg = body.error;
      } catch {
        /* keep msg */
      }
    }
    if (/failed to (fetch|send)|not ?found|networkerror/i.test(msg)) {
      throw new Error(
        "The manage-users Edge Function isn't deployed. See README → User management.",
      );
    }
    throw new Error(msg);
  }
  if (data && (data as { error?: string }).error) {
    throw new Error((data as { error: string }).error);
  }
}

// ===========================================================================
// TASKS
// ===========================================================================
export function listTasks(includeDone = true): Promise<Task[]> {
  let q = supabase.from("tasks").select(TASK_SELECT);
  if (!includeDone) q = q.not("status", "in", "(completed,cancelled)");
  return run<Task[]>(q.order("due_at", { ascending: true, nullsFirst: false })).then((r) => r ?? []);
}

export function createTask(body: Partial<Task>): Promise<Task> {
  return run<Task[]>(supabase.from("tasks").insert(body).select(TASK_SELECT)).then((r) => r[0]);
}

export function updateTask(id: string, body: Partial<Task>): Promise<Task> {
  return run<Task[]>(supabase.from("tasks").update(body).eq("id", id).select(TASK_SELECT)).then((r) => r[0]);
}

export async function deleteTask(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("tasks").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

// ===========================================================================
// OUTREACH / ACTIVITIES (interaction log — §19)
// ===========================================================================
export function listOutreach(limit = 100): Promise<Outreach[]> {
  return run<Outreach[]>(
    supabase.from("outreach").select(OUTREACH_SELECT).order("occurred_at", { ascending: false }).limit(limit),
  ).then((r) => r ?? []);
}

export async function createOutreach(body: Partial<Outreach>): Promise<Outreach> {
  const { data: userData } = await supabase.auth.getUser();
  const payload = { ...body, created_by: body.created_by ?? userData.user?.id ?? null };
  return run<Outreach[]>(supabase.from("outreach").insert(payload).select(OUTREACH_SELECT)).then((r) => r[0]);
}

// ===========================================================================
// CAMPAIGNS (§24)
// ===========================================================================
export function listCampaigns(): Promise<Campaign[]> {
  return run<Campaign[]>(
    supabase.from("campaigns").select("*, owner_user:owner(id,full_name)").order("created_at", { ascending: false }),
  ).then((r) => r ?? []);
}

export function createCampaign(body: Partial<Campaign>): Promise<Campaign> {
  return run<Campaign[]>(supabase.from("campaigns").insert(body).select("*")).then((r) => r[0]);
}

export function updateCampaign(id: string, body: Partial<Campaign>): Promise<Campaign> {
  return run<Campaign[]>(supabase.from("campaigns").update(body).eq("id", id).select("*")).then((r) => r[0]);
}

export async function deleteCampaign(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("campaigns").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

// ===========================================================================
// DASHBOARD / PIPELINE METRICS / REPORTING
// ===========================================================================
export async function getDashboardSummary(): Promise<DashboardSummary> {
  const { data, error } = await supabase.rpc("get_dashboard_summary");
  if (error) throw new Error(error.message);
  return data as DashboardSummary;
}

export async function getPipelineMetrics(pipeline?: string): Promise<PipelineMetrics> {
  const { data, error } = await supabase.rpc("get_pipeline_metrics", { p_pipeline: pipeline ?? null });
  if (error) throw new Error(error.message);
  return data as PipelineMetrics;
}

// ===========================================================================
// SPONSOR EXECUTION (0004) — packages, contacts, approvals, deliverables, scorecard
// ===========================================================================
export function listSponsorPackages(): Promise<SponsorPackage[]> {
  return run<SponsorPackage[]>(
    supabase.from("sponsor_packages").select("*").order("sort_order"),
  ).then((r) => r ?? []);
}

export function updateSponsorPackage(id: string, body: Partial<SponsorPackage>): Promise<SponsorPackage> {
  return run<SponsorPackage[]>(
    supabase.from("sponsor_packages").update(body).eq("id", id).select("*"),
  ).then((r) => {
    if (!r?.[0]) throw new Error("Only management or admins can change packages.");
    return r[0];
  });
}

export function createLeadContact(body: Partial<LeadContact>): Promise<LeadContact> {
  return run<LeadContact[]>(supabase.from("lead_contacts").insert(body).select("*")).then((r) => r[0]);
}

export async function deleteLeadContact(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("lead_contacts").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

export function listPendingApprovals(): Promise<DealApproval[]> {
  return run<DealApproval[]>(
    supabase.from("deal_approvals").select(APPROVAL_SELECT).eq("status", "pending").order("requested_at"),
  ).then((r) => r ?? []);
}

export function createDealApproval(body: Partial<DealApproval>): Promise<DealApproval> {
  return run<DealApproval[]>(supabase.from("deal_approvals").insert(body).select(APPROVAL_SELECT)).then((r) => r[0]);
}

export function decideDealApproval(
  id: string,
  status: "approved" | "rejected",
  decision_note: string | null,
): Promise<DealApproval> {
  return run<DealApproval[]>(
    supabase.from("deal_approvals").update({ status, decision_note }).eq("id", id).select(APPROVAL_SELECT),
  ).then((r) => {
    // RLS turns an unauthorised update into "0 rows", not an error.
    if (!r?.[0]) throw new Error("Only management or admins can decide approvals.");
    return r[0];
  });
}

export function createDeliverable(body: Partial<SponsorDeliverable>): Promise<SponsorDeliverable> {
  return run<SponsorDeliverable[]>(
    supabase.from("sponsor_deliverables").insert(body).select(DELIVERABLE_SELECT),
  ).then((r) => r[0]);
}

export function updateDeliverable(id: string, body: Partial<SponsorDeliverable>): Promise<SponsorDeliverable> {
  return run<SponsorDeliverable[]>(
    supabase.from("sponsor_deliverables").update(body).eq("id", id).select(DELIVERABLE_SELECT),
  ).then((r) => r[0]);
}

export async function deleteDeliverable(id: string): Promise<{ id: string }> {
  const { error } = await supabase.from("sponsor_deliverables").delete().eq("id", id);
  if (error) throw new Error(error.message);
  return { id };
}

export async function getSponsorScorecard(from?: string, to?: string): Promise<SponsorScorecard> {
  const { data, error } = await supabase.rpc("get_sponsor_scorecard", { p_from: from ?? null, p_to: to ?? null });
  if (error) throw new Error(error.message);
  return data as SponsorScorecard;
}

export async function updateScorecardTarget(metric: string, body: Partial<ScorecardTarget>): Promise<void> {
  const { data, error } = await supabase.from("scorecard_targets").update(body).eq("metric", metric).select("metric");
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error("Only management or admins can change targets.");
}

// ===========================================================================
// SUPPRESSION LIST + ENGINE RUNS (0006)
// ===========================================================================
export function listSuppressions(): Promise<Suppression[]> {
  return run<Suppression[]>(
    supabase
      .from("suppressions")
      .select("*, author:created_by(id,full_name)")
      .order("created_at", { ascending: false })
      .limit(1000),
  ).then((r) => r ?? []);
}

export function addSuppression(body: Pick<Suppression, "reason"> & { email?: string; domain?: string; note?: string }): Promise<Suppression> {
  return run<Suppression[]>(supabase.from("suppressions").insert({ ...body, source: "manual" }).select("*")).then((r) => r[0]);
}

export async function removeSuppression(id: string): Promise<void> {
  const { data, error } = await supabase.from("suppressions").delete().eq("id", id).select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error("Only management or admins can remove someone from the list.");
}

export function listEngineRuns(limit = 14): Promise<EngineRun[]> {
  return run<EngineRun[]>(
    supabase.from("engine_runs").select("*").order("started_at", { ascending: false }).limit(limit),
  ).then((r) => r ?? []);
}

/** Leads the engine created since the given time (count only). */
export async function countEngineLeadsSince(sinceIso: string): Promise<number> {
  const { count, error } = await supabase
    .from("leads")
    .select("id", { count: "exact", head: true })
    .eq("source", "ai_engine")
    .gte("created_at", sinceIso);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

// ===========================================================================
// CONTROLLED OUTREACH (0007) — eligibility, drafts/review/queue, settings
// ===========================================================================
export async function listLeadEligibility(leadId: string): Promise<LeadEmailEligibility[]> {
  const { data, error } = await supabase.rpc("lead_email_eligibility", { p_lead: leadId });
  if (error) throw new Error(error.message);
  return (data ?? []) as LeadEmailEligibility[];
}

export interface EligibilityInput {
  email: string;
  lead_id: string;
  source_type: string | null;
  source_url: string | null;
  lawful_basis: string;
  basis_note: string | null;
  verification_status: string;
  override?: "eligible" | "ineligible" | null;
  override_reason?: string | null;
}

/** Insert or update the evidence for one address (override only when the caller may set it). */
export async function saveEligibility(input: EligibilityInput, includeOverride: boolean): Promise<void> {
  const row: Record<string, unknown> = {
    email: input.email,
    lead_id: input.lead_id,
    source_type: input.source_type,
    source_url: input.source_url,
    lawful_basis: input.lawful_basis,
    basis_note: input.basis_note,
    verification_status: input.verification_status,
    verified_at: input.verification_status === "unverified" ? null : new Date().toISOString(),
    verification_provider: "manual",
  };
  if (includeOverride) {
    row.override = input.override ?? null;
    row.override_reason = input.override ? input.override_reason : null;
  }
  const { error } = await supabase.from("contact_eligibility").upsert(row, { onConflict: "email" });
  if (error) throw new Error(error.message);
}

const EMAIL_SELECT = "*, leads:lead_id(id,full_name,company_name,prospect_score,status), reviewer:reviewed_by(id,full_name)";

export function listEmailMessages(statuses: string[], limit = 200): Promise<EmailMessage[]> {
  return run<EmailMessage[]>(
    supabase
      .from("email_messages")
      .select(EMAIL_SELECT)
      .in("status", statuses)
      .order("updated_at", { ascending: false })
      .limit(limit),
  ).then((r) => r ?? []);
}

export async function countEmailMessages(statuses: string[]): Promise<number> {
  const { count, error } = await supabase
    .from("email_messages")
    .select("id", { count: "exact", head: true })
    .in("status", statuses);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export function updateEmailMessage(id: string, body: Partial<EmailMessage>): Promise<EmailMessage> {
  return run<EmailMessage[]>(supabase.from("email_messages").update(body).eq("id", id).select(EMAIL_SELECT)).then((r) => {
    if (!r?.[0]) throw new Error("You don't have permission to change this email.");
    return r[0];
  });
}

export function getEmailSettings(): Promise<EmailSettings> {
  return run<EmailSettings>(supabase.from("email_settings").select("*").limit(1).single());
}

export async function updateEmailSettings(body: Partial<EmailSettings>): Promise<void> {
  const { data, error } = await supabase.from("email_settings").update(body).eq("id", true).select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error("Only management or admins can change sending settings.");
}

/** Emails sent through Resend since the start of today in Lagos (queue + one-to-one). */
export async function countEmailsSentSince(sinceIso: string): Promise<number> {
  const { count, error } = await supabase
    .from("outreach")
    .select("id", { count: "exact", head: true })
    .eq("channel", "email")
    .eq("direction", "outbound")
    .not("external_id", "is", null)
    .gte("occurred_at", sinceIso);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

// ---- replies + engine dashboard (0008) ----
const REPLY_SELECT =
  "*, leads:lead_id(id,full_name,company_name,email,contacts:lead_contacts(id,email)), email:email_message_id(id,subject,sequence_step), handler:handled_by(id,full_name)";

export function listReplies(filter: "unhandled" | "handled" | "unmatched", limit = 200): Promise<EmailReply[]> {
  let q = supabase.from("email_replies").select(REPLY_SELECT).order("received_at", { ascending: false }).limit(limit);
  if (filter === "unhandled") q = q.eq("handled", false).not("lead_id", "is", null);
  else if (filter === "handled") q = q.eq("handled", true);
  else q = q.is("lead_id", null);
  return run<EmailReply[]>(q).then((r) => r ?? []);
}

export async function countUnhandledReplies(): Promise<number> {
  const { count, error } = await supabase
    .from("email_replies")
    .select("id", { count: "exact", head: true })
    .eq("handled", false)
    .not("lead_id", "is", null);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export function updateReply(id: string, body: Partial<EmailReply>): Promise<EmailReply> {
  return run<EmailReply[]>(supabase.from("email_replies").update(body).eq("id", id).select(REPLY_SELECT)).then((r) => {
    if (!r?.[0]) throw new Error("You don't have permission to change this reply.");
    return r[0];
  });
}

export async function getEngineDashboard(from?: string, to?: string): Promise<EngineDashboard> {
  const { data, error } = await supabase.rpc("get_engine_dashboard", { p_from: from ?? null, p_to: to ?? null });
  if (error) throw new Error(error.message);
  return data as EngineDashboard;
}

/** Public unsubscribe (no login): confirms a token from an email's footer link. */
export async function unsubscribeToken(token: string): Promise<{ email: string; already: boolean }> {
  const url = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/email-engine/unsubscribe`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", apikey: import.meta.env.VITE_SUPABASE_ANON_KEY },
    body: JSON.stringify({ token }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.message || "We couldn't process this unsubscribe link.");
  return { email: body.email, already: !!body.already };
}

// ===========================================================================
// EMAIL (0005) — sent server-side by the `send-email` Edge Function (Resend)
// ===========================================================================
export interface SendEmailInput {
  lead_id: string;
  to: string;
  subject: string;
  body: string;
  idempotency_key: string;
}

export function sendLeadEmail(payload: SendEmailInput): Promise<{ id: string; warning?: string }> {
  return invokeSendEmail(payload);
}

/** Answer an incoming reply in the same thread (0015): from the queue sender, CC kept, their message quoted. */
export interface ThreadReplyInput {
  reply_id: string;
  body: string;
  cc: string[];
  include_quote: boolean;
  idempotency_key: string;
}

export function replyInThread(payload: ThreadReplyInput): Promise<{ id: string; warning?: string }> {
  return invokeSendEmail(payload);
}

async function invokeSendEmail(payload: SendEmailInput | ThreadReplyInput): Promise<{ id: string; warning?: string }> {
  const { data, error } = await supabase.functions.invoke("send-email", { body: payload });
  if (error) {
    let msg = error.message || "Could not send the email";
    const ctx = (error as { context?: unknown }).context as Response | undefined;
    if (ctx && typeof ctx.json === "function") {
      try {
        const b = await ctx.json();
        if (b?.error) msg = b.error;
      } catch {
        /* keep msg */
      }
    }
    if (/failed to (fetch|send)|networkerror/i.test(msg)) {
      throw new Error("Email sending isn't available. The send-email function may not be deployed yet.");
    }
    throw new Error(msg);
  }
  const res = data as { data?: { id: string }; warning?: string; error?: string };
  if (res?.error) throw new Error(res.error);
  return { id: res?.data?.id ?? "", warning: res?.warning };
}

// ===========================================================================
// HEALTH
// ===========================================================================
export async function pingDb(): Promise<boolean> {
  const { error } = await supabase.from("pipelines").select("key", { count: "exact", head: true });
  if (error) throw new Error(error.message);
  return true;
}
