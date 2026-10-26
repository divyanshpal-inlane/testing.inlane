// Read-only Ops projection. Never imports the sender or changes notification_log ACLs.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.47.10?target=denonext&bundle";

import { trainerCoveragePermissions } from "../_shared/trainer-coverage-permissions.ts";

const PAGE_SIZE = 25;
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
  Vary: "Authorization",
};
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
const env = (key: string) =>
  Deno.env.get(key) || Deno.env.get(`MY_${key}`) || "";
const uuid = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

type Filters = {
  recipient: "all" | "learner" | "instructor";
  search: string;
  status: "all" | "pending" | "sent" | "failed";
  page: number;
};
function filters(value: unknown): Filters | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).some(
      (key) => !["recipient", "search", "status", "page"].includes(key),
    )
  )
    return null;
  const result = {
    recipient: input.recipient ?? "all",
    search: input.search ?? "",
    status: input.status ?? "all",
    page: input.page ?? 0,
  };
  if (
    typeof result.recipient !== "string" ||
    !["all", "learner", "instructor"].includes(result.recipient) ||
    typeof result.status !== "string" ||
    !["all", "pending", "sent", "failed"].includes(result.status) ||
    typeof result.search !== "string" ||
    result.search.length > 100 ||
    [...result.search].some((char) => char.charCodeAt(0) < 32) ||
    typeof result.page !== "number" ||
    !Number.isInteger(result.page) ||
    result.page < 0 ||
    result.page > 1000
  )
    return null;
  return { ...result, search: result.search.trim() } as Filters;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return response({});
  if (req.method !== "POST")
    return response({ error: "Method not allowed" }, 405);
  if (!/^Bearer\s+\S+$/i.test(req.headers.get("Authorization") ?? ""))
    return response({ error: "Sign in required" }, 401);
  try {
    const caller = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), {
      global: { headers: { Authorization: req.headers.get("Authorization")! } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: auth, error: authError } = await caller.auth.getUser();
    if (authError || !auth.user)
      return response({ error: "Sign in required" }, 401);
    // Exact same authoritative RBAC as existing Trainer Operations, evaluated
    // with the caller JWT, not the privileged client's identity or browser role.
    const { data: allowed, error: permissionError } = await caller.rpc(
      "can_reallocate_trainers",
    );
    if (permissionError) throw permissionError;
    if (allowed !== true)
      return response({ error: "Trainer Operations access required" }, 403);

    let input: Filters | null;
    try {
      const text = await req.text();
      input = text.length <= 2048 ? filters(JSON.parse(text)) : null;
    } catch {
      input = null;
    }
    if (!input) return response({ error: "Invalid history filters" }, 400);

    const service = createClient(
      env("SUPABASE_URL"),
      env("SUPABASE_SERVICE_ROLE_KEY"),
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const permissions = await trainerCoveragePermissions(service, auth.user);
    if (!permissions.has("trainer_coverage_view"))
      return response(
        { error: "Trainer Coverage view permission required" },
        403,
      );
    // Explicit projection excludes payload, phone, email and unrelated profiles.
    // Recipient/status predicates reuse notification_log's existing indexes.
    let query = service.from("notification_log").select(`
      id,learner_id,instructor_id,user_id,admin_id,message_type,channel,related_schedule_id,
      status,created_at,sent_at,error_message,provider_ref,
      learner:Learner${input.recipient === "learner" ? "!inner" : ""}(id,name),
      instructor:Instructor${input.recipient === "instructor" ? "!inner" : ""}(id_instructor,name),
      user:User(id,name),admin:Admin(id,name),
      schedule:Schedule(id,date,start_time,end_time)
    `);
    if (input.status !== "all") query = query.eq("status", input.status);
    if (input.search) {
      if (uuid(input.search)) {
        query =
          input.recipient === "all"
            ? query.or(
                `learner_id.eq.${input.search},instructor_id.eq.${input.search},user_id.eq.${input.search},admin_id.eq.${input.search}`,
              )
            : query.eq(`${input.recipient}_id`, input.search);
      } else {
        // Same name/phone search pattern as existing admin lists. Digit suffix
        // matches the stored raw / 91 / +91 variants, without returning phones.
        const digits = input.search.replace(/\D/g, "");
        const phone = /^[+\d\s().-]+$/.test(input.search) && digits.length >= 3;
        const column = phone ? "phone" : "name";
        const term = phone ? digits.slice(-10) : input.search;
        // Reuse learner-issue search's escaped literal regex pattern. Separate
        // column filters preserve commas/quotes/wildcards, with no raw .or text.
        const pattern = term.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
        if (input.recipient !== "instructor")
          query = query.filter(`learner.${column}`, "imatch", pattern);
        if (input.recipient !== "learner")
          query = query.filter(`instructor.${column}`, "imatch", pattern);
        if (input.recipient === "all") {
          query = query.filter(`user.${column}`, "imatch", pattern);
          query = query.filter(`admin.${column}`, "imatch", pattern);
          query = query.or(
            "learner.not.is.null,instructor.not.is.null,user.not.is.null,admin.not.is.null",
          );
        }
      }
    }
    // Fixed-size page plus one look-ahead, no full history download or COUNT.
    const { data, error } = await query
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(input.page * PAGE_SIZE, input.page * PAGE_SIZE + PAGE_SIZE)
      .abortSignal(AbortSignal.timeout(15_000));
    if (error) throw error;
    return response({
      rows: (data ?? []).slice(0, PAGE_SIZE),
      page: input.page,
      page_size: PAGE_SIZE,
      has_next: (data?.length ?? 0) > PAGE_SIZE && input.page < 1000,
    });
  } catch {
    // No SQL, configuration, JWT, service key or provider secrets in errors.
    return response({ error: "Notification history is unavailable" }, 503);
  }
});
