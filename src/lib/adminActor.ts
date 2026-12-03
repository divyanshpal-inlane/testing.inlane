import { supabase } from "@/lib/supabaseClient";

export interface AdminActorIdentity {
  actorId: string;
  actorName: string | null;
  actorRole: string | null;
}

export interface LearnerLinkInfo {
  learnerId: string;
  enrollmentId?: string;
}

/**
 * Resolves the currently signed-in admin/staff user using the same lookup
 * order as `public.phase0_write_actor()`: `Admin` -> `User` + `user_permissions`.
 */
export async function resolveCurrentAdminActor(): Promise<AdminActorIdentity | null> {
  try {
    const { data: userRes } = await supabase.auth.getUser();
    const user = userRes?.user;
    if (!user) return null;

    const digits = String(user.phone ?? "").replace(/\D/g, "");
    const phone10 = digits.length >= 10 ? digits.slice(-10) : "";

    let actorName: string | null = null;
    let actorRole: string | null = null;

    const { data: adminById } = await supabase
      .from("Admin")
      .select("name")
      .eq("id", user.id)
      .maybeSingle();

    if (adminById?.name) {
      actorName = adminById.name;
      actorRole = "ops";
    } else if (phone10.length === 10) {
      const { data: adminByPhone } = await supabase
        .from("Admin")
        .select("name")
        .ilike("phone", `%${phone10}`)
        .limit(1)
        .maybeSingle();

      if (adminByPhone?.name) {
        actorName = adminByPhone.name;
        actorRole = "ops";
      } else {
        const { data: userRow } = await (supabase as any)
          .from("User")
          .select("id, name")
          .ilike("phone", `%${phone10}`)
          .limit(1)
          .maybeSingle();

        if (userRow?.id) {
          actorName = userRow.name ?? null;
          const { data: perms } = await (supabase as any)
            .from("user_permissions")
            .select("permission")
            .eq("user_id", userRow.id);
          const permSet = new Set((perms ?? []).map((p: any) => p.permission));
          if (
            permSet.has("sales_dashboard") &&
            !permSet.has("schedule_management")
          ) {
            actorRole = "sales";
          } else if (permSet.has("schedule_management")) {
            actorRole = "ops";
          } else {
            actorRole = "staff";
          }
        }
      }
    }

    return {
      actorId: user.id,
      actorName,
      actorRole,
    };
  } catch {
    return null;
  }
}

/**
 * Best-effort lookup to connect tentative holds created without CRM Lead ID
 * to a unique `Learner` row matching the typed name (exact case-insensitive match).
 */
export async function resolveUniqueLearnerLinkByName(
  name?: string | null,
): Promise<LearnerLinkInfo | null> {
  try {
    const trimmed = String(name ?? "").trim();
    if (trimmed.length < 2) return null;

    // Avoid SQL LIKE wildcards matching arbitrary single characters (`_`) or strings (`%`).
    const safePattern = trimmed.replace(/[%_]/g, "\\$&");
    const { data: candidates } = await supabase
      .from("Learner")
      .select("id, name")
      .ilike("name", safePattern)
      .limit(10);

    const exact = (candidates ?? []).filter(
      (row) => String(row.name ?? "").trim().toLowerCase() === trimmed.toLowerCase(),
    );
    if (exact.length !== 1) return null;

    const learnerId = exact[0].id;
    const { data: enrRows } = await (supabase as any)
      .from("enrollment")
      .select("id, case_type, status")
      .eq("learner_id", learnerId)
      .neq("status", "cancelled")
      .order("created_at", { ascending: false })
      .limit(5);

    const nonRto = (enrRows ?? []).filter((e: any) => e.case_type !== "rto_only");
    const chosen = nonRto.length === 1 ? nonRto[0] : (enrRows ?? []).length === 1 ? enrRows[0] : null;

    return {
      learnerId,
      enrollmentId: chosen?.id ? String(chosen.id) : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Enriches tentative schedule metadata with creator identity, source screen,
 * course label fallback, and unique learner/enrollment link (best-effort).
 */
export async function buildInstructorTentativeMetadata({
  customerName,
  leadName,
  source,
  courseName,
}: {
  customerName?: string | null;
  leadName?: string | null;
  source: string;
  courseName?: string | null;
}): Promise<Record<string, unknown>> {
  const [actor, learnerLink] = await Promise.all([
    resolveCurrentAdminActor(),
    resolveUniqueLearnerLinkByName(customerName),
  ]);

  const meta: Record<string, unknown> = {
    created_by_source: source,
  };
  if (actor) {
    meta.created_by_id = actor.actorId;
    if (actor.actorName) meta.created_by_name = actor.actorName;
    if (actor.actorRole) meta.created_by_role = actor.actorRole;
  }
  const cleanLead = String(leadName ?? "").trim();
  if (cleanLead) {
    meta.sales_agent = cleanLead;
  } else if (actor?.actorName) {
    meta.sales_agent = actor.actorName;
  }
  const cleanCourse = String(courseName ?? "").trim();
  if (cleanCourse) {
    meta.course_name = cleanCourse;
  }
  if (learnerLink) {
    meta.learner_id = learnerLink.learnerId;
    if (learnerLink.enrollmentId) {
      meta.enrollment_id = learnerLink.enrollmentId;
    }
  }
  return meta;
}
