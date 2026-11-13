// Browser-only synthetic backing store. No network/real clients/providers.
export const supabase = {
  from(table) {
    const s = window.__workflow;
    const filters = [];
    let single = false;
    const q = {
      select() {
        return q;
      },
      eq(k, v) {
        filters.push((r) => r[k] === v);
        return q;
      },
      neq(k, v) {
        filters.push((r) => r[k] !== v);
        return q;
      },
      in(k, vs) {
        filters.push((r) => vs.includes(r[k]));
        return q;
      },
      not(k, op, value) {
        if (op === "in") {
          const vs = value.slice(1, -1).split(",");
          filters.push((r) => !vs.includes(r[k]));
        }
        return q;
      },
      gte() {
        return q;
      },
      lte() {
        return q;
      },
      range() {
        return q;
      },
      order() {
        return q;
      },
      limit() {
        return q;
      },
      abortSignal() {
        return q;
      },
      single() {
        single = true;
        return q;
      },
      maybeSingle() {
        single = true;
        return q;
      },
      update() {
        throw new Error("Direct write forbidden");
      },
      insert() {
        throw new Error("Direct write forbidden");
      },
      delete() {
        throw new Error("Direct write forbidden");
      },
      then(resolve, reject) {
        let rows;
        if (table === "Learner")
          rows = [
            {
              id: s.learnerId,
              name: "Synthetic Ops learner",
              email: "learner@example.invalid",
              phone: "910000000001",
              schedules: s.schedules.map((row) => ({
                ...row,
                Instructor: {
                  name: s.instructors.find(
                    (i) => i.id_instructor === row.instructor_id,
                  )?.name,
                },
                Lesson: { id: row.lesson_id, number: row.id === 101 ? 1 : 2 },
              })),
            },
          ];
        else if (table === "Schedule") rows = s.schedules;
        else if (table === "Instructor") rows = s.instructors;
        else if (table === "cancel_reasons")
          rows = [
            {
              code: "trainer_unavailable",
              display_name: "Trainer unavailable",
              category: "reassignment",
              active: true,
            },
            {
              code: "ops_reschedule",
              display_name: "Operational reschedule",
              category: "reschedule",
              active: true,
            },
          ];
        else if (table === "instructor_leave_request") rows = [s.leave];
        else throw new Error(`Unexpected table ${table}`);
        rows = rows.filter((r) => filters.every((f) => f(r)));
        s.calls.push({ kind: "read", table });
        return Promise.resolve({
          data: single ? (rows[0] ?? null) : structuredClone(rows),
          count: rows.length,
          error: null,
        }).then(resolve, reject);
      },
    };
    return q;
  },
  rpc(name, args) {
    const s = window.__workflow;
    s.calls.push({ kind: "rpc", name, args: structuredClone(args) });
    if (name === "get_leave_requests_paginated") {
      const result = Promise.resolve({ data: [s.leave], error: null });
      result.abortSignal = () => result;
      return result;
    }
    if (name === "get_leave_affected_classes")
      return {
        data: s.schedules
          .filter(
            (row) =>
              row.id === 101 && row.instructor_id === s.leave.instructor_id,
          )
          .map((row) => ({
            ...row,
            Learner: {
              name: "Synthetic Ops learner",
              phone: "910000000001",
              area: "Synthetic area",
            },
            Lesson: { number: 1 },
          })),
        error: null,
      };
    if (name === "get_ops_replacement_context")
      return s.searchFailure
        ? {
            data: null,
            error: {
              message: "Learner decision does not permit replacement search",
            },
          }
        : { data: { context: s.context }, error: null };
    if (name !== "ops_apply_schedule_changes")
      throw new Error(`Unexpected RPC ${name}`);
    if (s.reject)
      return {
        data: null,
        error: { message: "Class changed. Refresh before retrying" },
      };
    const result = args.p_changes.map((change) => {
      const row = s.schedules.find((r) => r.id === change.id);
      const previous_schedule = structuredClone(row);
      for (const k of ["instructor_id", "date", "start_time", "end_time"])
        if (change[k] !== undefined) row[k] = change[k];
      row.calendar_sequence++;
      return { ...row, previous_schedule };
    });
    return { data: result, error: null };
  },
  functions: {
    async invoke(name, args) {
      window.__workflow.calls.push({ kind: "provider", name, args });
      return { data: { success: true }, error: null };
    },
  },
};
