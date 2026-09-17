import { supabase } from "../lib/supabase.js";

// ============================================================
//  ENTERPRISE SERVICE
//  Promotions + Campaign Progress
// ============================================================

// ── PROMOTIONS ────────────────────────────────────────────────
// العروض المنتهية تختفي تلقائياً (date_to >= اليوم)
export async function getPromotions(company_id) {
  const today = new Date().toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from("promotions")
    .select("*, target_branches:promotion_branches(branch_id), campaign:campaigns(id,name)")
    .eq("company_id", company_id)
    .gte("date_to", today)
    .order("date_from", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export async function createPromotion(payload, branchIds) {
  const { data: promo, error } = await supabase
    .from("promotions")
    .insert(payload)
    .select()
    .single();
  if (error) throw error;

  if (branchIds?.length) {
    const { error: branchErr } = await supabase.from("promotion_branches")
      .insert(branchIds.map(b => ({ promotion_id: promo.id, branch_id: b })));
    if (branchErr) {
      await supabase.from("promotions").delete().eq("id", promo.id).catch(() => {});
      throw branchErr;
    }
  }
  return promo;
}

export async function deletePromotion(id) {
  const { error } = await supabase.from("promotions").delete().eq("id", id);
  if (error) throw error;
}

// ── CAMPAIGN PROGRESS ─────────────────────────────────────────
export async function getCampaignProgress(campaign_id) {
  const { data, error } = await supabase
    .from("campaign_branches")
    .select("branch_id, status, file_path, file_type, file_uploaded_at, file_status, file_review_note, file_reviewed_at, branch:branches(id,name), uploader:file_uploaded_by(full_name), reviewer:file_reviewed_by(full_name)")
    .eq("campaign_id", campaign_id);
  if (error) throw error;
  return data ?? [];
}

// ── CAMPAIGN FILE REVIEW (Head VM / VM Manager approve or request changes) ──
export async function reviewCampaignBranchFile(campaign_id, branch_id, status, note, reviewer_id) {
  const { data, error } = await supabase
    .from("campaign_branches")
    .update({
      file_status: status,
      file_review_note: note || null,
      file_reviewed_by: reviewer_id,
      file_reviewed_at: new Date().toISOString(),
    })
    .eq("campaign_id", campaign_id).eq("branch_id", branch_id)
    .select("branch_id, status, file_path, file_type, file_uploaded_at, file_status, file_review_note, file_reviewed_at, branch:branches(id,name), uploader:file_uploaded_by(full_name), reviewer:file_reviewed_by(full_name)")
    .single();
  if (error) throw error;
  return data;
}

// ── PER-BRANCH CAMPAIGN FILE (uploaded by that branch's VM Controller) ──
export async function uploadCampaignBranchFile(campaign_id, branch_id, uploaded_by, file) {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  const isPpt = file.type === "application/vnd.ms-powerpoint"
    || file.type === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    || /\.(ppt|pptx)$/i.test(file.name);
  if (!isPdf && !isPpt) throw new Error("Campaign files must be PDF, PPT, or PPTX.");
  if (file.size > 25 * 1024 * 1024) throw new Error("Campaign files must be 25MB or smaller.");
  const file_type = isPdf ? "pdf" : "ppt";
  const safeName = Date.now() + "-" + file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const file_path = `campaigns/${campaign_id}/${branch_id}/${safeName}`;
  const { error: upErr } = await supabase.storage.from("vm-guidelines").upload(file_path, file);
  if (upErr) throw upErr;
  const { data, error } = await supabase
    .from("campaign_branches")
    .update({ file_path, file_type, file_uploaded_by: uploaded_by, file_uploaded_at: new Date().toISOString() })
    .eq("campaign_id", campaign_id).eq("branch_id", branch_id)
    .select("branch_id, status, file_path, file_type, file_uploaded_at, branch:branches(id,name), uploader:file_uploaded_by(full_name)")
    .single();
  if (error) throw error;
  return data;
}

// عند إنشاء حملة — كل الفروع تبدأ not_started
export async function initCampaignBranches(campaign_id, branchIds) {
  if (!branchIds?.length) return;
  const { error } = await supabase.from("campaign_branches")
    .upsert(
      branchIds.map(b => ({ campaign_id, branch_id: b, status: "not_started" })),
      { onConflict: "campaign_id,branch_id" }
    );
  if (error) throw error;
}

export async function setCampaignBranchStatus(campaign_id, branch_id, status) {
  const { error } = await supabase.from("campaign_branches")
    .upsert(
      { campaign_id, branch_id, status, updated_at: new Date().toISOString() },
      { onConflict: "campaign_id,branch_id" }
    );
  if (error) throw error;
}
function logNotifyError(error) {
  if (error) !import.meta.env.PROD && console.error(error);
}

// Fire-and-forget: pushes a native notification to every subscribed device
// for these users. Never throws — push is a best-effort enhancement on top
// of the in-app notification, which is already saved regardless.
function sendPush(user_ids, title, body) {
  if (!user_ids?.length) return;
  supabase.functions.invoke("send-push", { body: { user_ids, title, body } })
    .catch(e => !import.meta.env.PROD && console.error(e));
}

export async function notifyAll(company_id, type, title, body) {
  const { data: users } = await supabase
    .from('profiles').select('id').eq('company_id', company_id);
  if (!users?.length) return;
  const { error } = await supabase.from('notifications').insert(
    users.map(u => ({ company_id, user_id: u.id, type, title, body }))
  );
  logNotifyError(error);
  sendPush(users.map(u => u.id), title, body);
}

export async function notifyManagers(company_id, type, title, body) {
  const { data: users } = await supabase
    .from('profiles').select('id')
    .eq('company_id', company_id)
    .in('role', ['manager', 'area_manager', 'store_manager']);
  if (!users?.length) return;
  const { error } = await supabase.from('notifications').insert(
    users.map(u => ({ company_id, user_id: u.id, type, title, body }))
  );
  logNotifyError(error);
  sendPush(users.map(u => u.id), title, body);
}

export async function notifyBranchController(company_id, branch_id, type, title, body) {
  const { data: users } = await supabase
    .from('profiles').select('id')
    .eq('company_id', company_id).eq('branch_id', branch_id).eq('role', 'store_manager');
  if (!users?.length) return;
  const { error } = await supabase.from('notifications').insert(
    users.map(u => ({ company_id, user_id: u.id, type, title, body }))
  );
  logNotifyError(error);
  sendPush(users.map(u => u.id), title, body);
}

export async function notifyBranch(company_id, branch_id, type, title, body) {
  const { data: users } = await supabase
    .from('profiles').select('id')
    .eq('company_id', company_id).eq('branch_id', branch_id);
  if (!users?.length) return;
  const { error } = await supabase.from('notifications').insert(
    users.map(u => ({ company_id, user_id: u.id, type, title, body }))
  );
  logNotifyError(error);
  sendPush(users.map(u => u.id), title, body);
}

export async function notifyUser(company_id, user_id, type, title, body) {
  const { error } = await supabase.from('notifications').insert({
    company_id, user_id, type, title, body
  });
  logNotifyError(error);
  sendPush([user_id], title, body);
}

// ── CAMPAIGN ACKNOWLEDGEMENTS (Head VM sign-off, never blocking) ──
export async function getCampaignAcknowledgement(campaign_id) {
  const { data, error } = await supabase
    .from("campaign_acknowledgements")
    .select("*, acknowledger:acknowledged_by(full_name)")
    .eq("campaign_id", campaign_id)
    .maybeSingle();
  if (error) throw error;
  return data;
}

export async function acknowledgeCampaign(campaign_id, head_vm_id) {
  const { data, error } = await supabase
    .from("campaign_acknowledgements")
    .upsert({ campaign_id, acknowledged_by: head_vm_id, acknowledged_at: new Date().toISOString() }, { onConflict: "campaign_id" })
    .select("*, acknowledger:acknowledged_by(full_name)")
    .single();
  if (error) throw error;
  return data;
}

// ── VM MANAGER BRANCH ASSIGNMENTS ──────────────────────────────
export async function getManagerBranches(manager_id) {
  const { data, error } = await supabase
    .from("manager_branches")
    .select("branch_id")
    .eq("manager_id", manager_id);
  if (error) throw error;
  return (data ?? []).map(r => r.branch_id);
}

// All VM Manager → branch assignments for a company, with manager names —
// used to group branch performance by region on the Analytics dashboard.
export async function getAllManagerBranchAssignments(company_id) {
  const { data: managers, error: mErr } = await supabase
    .from("profiles")
    .select("id, full_name")
    .eq("company_id", company_id)
    .eq("role", "area_manager");
  if (mErr) throw mErr;
  if (!managers?.length) return [];

  const { data, error } = await supabase
    .from("manager_branches")
    .select("manager_id, branch_id")
    .in("manager_id", managers.map(m => m.id));
  if (error) throw error;

  const nameById = Object.fromEntries(managers.map(m => [m.id, m.full_name]));
  return (data ?? []).map(r => ({
    manager_id: r.manager_id,
    manager_name: nameById[r.manager_id] ?? "—",
    branch_id: r.branch_id,
  }));
}

export async function setManagerBranches(manager_id, branchIds) {
  const { error } = await supabase.rpc("admin_set_manager_branches", { p_manager_id: manager_id, p_branch_ids: branchIds ?? [] });
  if (error) throw error;
}

export async function completeProfileFromInvite(code, { branchId = null, branchIds = null, employeeId = null } = {}) {
  const { data, error } = await supabase.rpc("complete_profile_from_invite", {
    p_code: code.trim().toUpperCase(),
    p_branch_id: branchId || null,
    p_branch_ids: branchIds?.length ? branchIds : null,
    p_employee_id: employeeId?.trim() || null,
  });
  if (error) throw error;
  return Array.isArray(data) ? data[0] : data;
}

// ── REGION-SCOPED INVITES (area_manager only, super_admin only) ──
// Account enrollment uses single-use, expiring invitations for every role.
function genInviteCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export async function createInvite(company_id, role, { region = null, branchIds = null, expiresAt = new Date(Date.now() + 7 * 86400000).toISOString() } = {}, created_by) {
  if (!expiresAt || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.now()) throw new Error("Invite expiration must be in the future.");
  const code = genInviteCode();
  const { data, error } = await supabase
    .from("invites")
    .insert({ company_id, role, code, region, branch_ids: branchIds, expires_at: expiresAt, created_by })
    .select().single();
  if (error) throw error;
  return data;
}

export async function lookupBranchesByRegion(company_id, region) {
  const { data, error } = await supabase.rpc("lookup_branches_by_region", { p_company_id: company_id, p_region: region });
  if (error) throw error;
  return data ?? [];
}

export async function lookupRegions(company_id) {
  const { data, error } = await supabase.rpc("lookup_regions", { p_company_id: company_id });
  if (error) throw error;
  return (data ?? []).map(r => r.region);
}

export async function getInvites(company_id) {
  const { data, error } = await supabase
    .from("invites")
    .select("*")
    .eq("company_id", company_id)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}

// These three go through SECURITY DEFINER RPCs (not direct table selects) —
// an anonymous registrant looking up their own code must not be able to
// bulk-select every company's/invite's row via a loose RLS policy.
export async function lookupScopedInvite(code) {
  const { data, error } = await supabase.rpc("lookup_scoped_invite", { p_code: code.trim().toUpperCase() });
  if (error) throw error;
  return data?.[0] ?? null;
}

export async function lookupEnrollmentBranches(code) {
  const { data, error } = await supabase.rpc("lookup_enrollment_branches", { p_code: code.trim().toUpperCase() });
  if (error) throw error;
  return data ?? [];
}

export async function lookupEnrollmentRegions(code) {
  const { data, error } = await supabase.rpc("lookup_enrollment_regions", { p_code: code.trim().toUpperCase() });
  if (error) throw error;
  return (data ?? []).map(r => r.region);
}

export async function lookupCompanyByCode(code) {
  const { data, error } = await supabase.rpc("lookup_company_by_code", { p_code: code.trim().toUpperCase() });
  if (error) throw error;
  return data?.[0] ?? null;
}

export async function lookupActiveBranches(company_id) {
  const { data, error } = await supabase.rpc("lookup_active_branches", { p_company_id: company_id });
  if (error) throw error;
  return data ?? [];
}

export async function markInviteUsed(invite_id, used_by) {
  const { error } = await supabase
    .from("invites")
    .update({ used_by, used_at: new Date().toISOString() })
    .eq("id", invite_id);
  if (error) throw error;
}

// ── CAMPAIGN FILE (uploaded by VM Controller — PDF/PPT) ────────
export async function uploadCampaignFile(campaign_id, uploaded_by, file) {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  const file_type = isPdf ? "pdf" : "ppt";
  const safeName = Date.now() + "-" + file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const file_path = `campaigns/${campaign_id}/${safeName}`;
  const { error: upErr } = await supabase.storage.from("vm-guidelines").upload(file_path, file);
  if (upErr) throw upErr;
  const { data, error } = await supabase
    .from("campaigns")
    .update({ file_path, file_type, file_uploaded_by: uploaded_by })
    .eq("id", campaign_id)
    .select("*, uploader:file_uploaded_by(full_name)")
    .single();
  if (error) throw error;
  return {
    ...data,
    file_url: supabase.storage.from("vm-guidelines").getPublicUrl(file_path).data.publicUrl,
  };
}

// ── CAMPAIGN COVER IMAGE (small thumbnail for the banner card) ──
export async function uploadCampaignImage(campaign_id, file) {
  const safeName = Date.now() + "-" + file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
  const image_path = `campaigns/${campaign_id}/cover-${safeName}`;
  const { error: upErr } = await supabase.storage.from("vm-guidelines").upload(image_path, file);
  if (upErr) throw upErr;
  const { data, error } = await supabase
    .from("campaigns")
    .update({ image_path })
    .eq("id", campaign_id)
    .select().single();
  if (error) throw error;
  return {
    ...data,
    image_url: supabase.storage.from("vm-guidelines").getPublicUrl(image_path).data.publicUrl,
  };
}

// ── CAMPAIGN COMMENTS ───────────────────────────────────────────
export async function getCampaignComments(campaign_id) {
  const { data, error } = await supabase
    .from("campaign_comments")
    .select("*, author:author_id(full_name, role, avatar_initials)")
    .eq("campaign_id", campaign_id)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export async function addCampaignComment(campaign_id, author_id, body) {
  const { data, error } = await supabase
    .from("campaign_comments")
    .insert({ campaign_id, author_id, body })
    .select("*, author:author_id(full_name, role, avatar_initials)")
    .single();
  if (error) throw error;
  return data;
}

// Returns every region's pick for the month (one row per region).
export async function getBestBranchesOfMonth(company_id, month) {
  const { data, error } = await supabase
    .from("best_branch_of_month")
    .select("*, branch:branch_id(name), setter:set_by(full_name)")
    .eq("company_id", company_id).eq("month", month);
  if (error) throw error;
  return data ?? [];
}

export async function setBestBranchOfMonth(company_id, month, region, branch_id, note, set_by) {
  const { data, error } = await supabase
    .from("best_branch_of_month")
    .upsert({ company_id, month, region: region || "", branch_id, note: note || null, set_by, updated_at: new Date().toISOString() }, { onConflict: "company_id,month,region" })
    .select("*, branch:branch_id(name), setter:set_by(full_name)")
    .single();
  if (error) throw error;
  return data;
}

export async function getFloorWalkComments(floor_walk_id) {
  const { data, error } = await supabase
    .from("floor_walk_comments")
    .select("*, author:author_id(full_name, role, avatar_initials)")
    .eq("floor_walk_id", floor_walk_id)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export async function getVisitComments(visit_id) {
  const { data, error } = await supabase
    .from("visit_comments")
    .select("*, author:author_id(full_name, role, avatar_initials)")
    .eq("visit_id", visit_id)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return data ?? [];
}

export async function addVisitComment(visit_id, author_id, body) {
  const { data, error } = await supabase
    .from("visit_comments")
    .insert({ visit_id, author_id, body })
    .select("*, author:author_id(full_name, role, avatar_initials)")
    .single();
  if (error) throw error;
  return data;
}

export async function addFloorWalkComment(floor_walk_id, author_id, body) {
  const { data, error } = await supabase
    .from("floor_walk_comments")
    .insert({ floor_walk_id, author_id, body })
    .select("*, author:author_id(full_name, role, avatar_initials)")
    .single();
  if (error) throw error;
  return data;
}
