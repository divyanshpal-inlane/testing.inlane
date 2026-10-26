// Read-only additions to the existing authenticated trainer-reallocation API.
// Caller must already have Operations + View + Escalations stored permissions.
import { isOpenNoReplacementCase } from "./rules.generated.mjs";

type ReadQueue = (args: {
  p_level: string;
  p_page: number;
  p_case: string | null;
}) => Promise<unknown>;
type ReadContext = (scheduleId: number) => Promise<unknown>;
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export async function escalationQueueReply(
  input: Record<string, unknown>,
  readQueue: ReadQueue,
  readContext: ReadContext,
): Promise<{ body: unknown; status: number }> {
  const detail = input.action === "escalationCase";
  const keys = detail ? ["action", "caseId"] : ["action", "level", "page"];
  const level = input.level === undefined ? "all" : input.level;
  const page = input.page === undefined ? 0 : input.page;
  if (
    Object.keys(input).some((key) => !keys.includes(key)) ||
    (detail
      ? !uuid(input.caseId)
      : typeof level !== "string" ||
        !["all", "general", "l1", "l2", "l3"].includes(level) ||
        !Number.isInteger(page) ||
        Number(page) < 0 ||
        Number(page) > 1000)
  )
    return { status: 400, body: { error: "Invalid escalation queue request" } };
  try {
    const data = (await readQueue({
      p_level: detail ? "all" : String(level),
      p_page: detail ? 0 : Number(page),
      p_case: detail ? String(input.caseId) : null,
    })) as { rows: Record<string, unknown>[] };
    if (!data || !Array.isArray(data.rows))
      throw new Error("Invalid queue response");
    if (!detail) return { status: 200, body: data };
    const row = data.rows[0];
    if (!row)
      return {
        status: 404,
        body: {
          error:
            "This case is no longer an active unresolved escalation. Refresh the queue.",
        },
      };
    let schedule = null;
    let canResolve = false;
    if (typeof row.schedule_id === "number") {
      const snapshot = (await readContext(row.schedule_id)) as {
        context: {
          active_case?: {
            id: string;
            status: string;
            escalation_reason: string | null;
          };
          schedule?: Record<string, unknown>;
        };
      };
      const context = snapshot?.context;
      if (
        context?.active_case?.id !== row.id ||
        context.schedule?.id !== row.schedule_id
      )
        return {
          status: 404,
          body: {
            error: "This escalation case changed or closed. Refresh the queue.",
          },
        };
      {
        const s = context.schedule;
        // Only the existing resolution component's class identity, no contact,
        // policy, polygons, conflicts, profile lists or raw context download.
        schedule = {
          id: s.id,
          learner_id: s.learner_id,
          instructor_id: s.instructor_id,
          course_id: s.course_id,
          lesson_id: s.lesson_id,
          enrollment_id: s.enrollment_id,
          date: s.date,
          start_time: s.start_time,
          end_time: s.end_time,
          status: s.status,
          isTentative: s.isTentative,
          started_at: s.started_at,
        };
        canResolve = isOpenNoReplacementCase(context.active_case);
      }
    }
    return { status: 200, body: { row, schedule, can_resolve: canResolve } };
  } catch {
    // Do not disclose SQL details, routing credentials, contact data or keys.
    return {
      status: 503,
      body: {
        error:
          "Unable to load escalation queue. Check local backend setup and access, then retry.",
      },
    };
  }
}
