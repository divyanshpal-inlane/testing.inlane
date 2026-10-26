// Entirely synthetic transport. Every browser/network request is blocked.
export const supabase = {
  functions: {
    invoke: async (_name, { body }) => {
      const state = window.__queue;
      state.calls.push(body);
      if (state.hold && body.action === "escalationQueue")
        await new Promise((resolve) => {
          state.release = resolve;
        });
      if (state.error)
        return {
          error: {
            context: new Response(
              JSON.stringify({
                error:
                  state.error === 403
                    ? "Trainer Coverage permission required"
                    : "Local queue unavailable",
              }),
              { status: state.error },
            ),
          },
        };
      if (body.action === "escalationQueue") {
        const all = state.rows.filter(
          (r) =>
            body.level === "all" ||
            (body.level === "general"
              ? r.level == null
              : `l${r.level}` === body.level),
        );
        return {
          data: {
            rows: all.slice(body.page * 25, (body.page + 1) * 25),
            page: body.page,
            page_size: 25,
            has_next: all.length > (body.page + 1) * 25,
            level: body.level,
            evaluated_at: "2035-05-15T12:00:00Z",
          },
        };
      }
      if (body.action === "escalationCase") {
        const row = state.rows.find((r) => r.id === body.caseId);
        if (!row)
          return {
            error: {
              context: new Response(
                JSON.stringify({
                  error: "This case is no longer active. Refresh the queue.",
                }),
                { status: 404 },
              ),
            },
          };
        return {
          data: {
            row,
            can_resolve: row.no_replacement,
            schedule: {
              id: row.schedule_id,
              learner_id: row.learner_id,
              instructor_id: row.source_instructor_id,
              date: row.class_date,
              start_time: row.start_time,
              end_time: row.end_time,
              status: "booked",
              isTentative: false,
              started_at: null,
            },
          },
        };
      }
      if (body.action === "overrideSearch")
        return {
          data: {
            candidates: [
              {
                id: "replacement",
                name: "Existing replacement",
                distanceKm: 1,
                address: "Synthetic address",
                slots: [],
                inServiceArea: true,
              },
            ],
            reasons: {},
          },
        };
      if (body.action === "overrideAssign") {
        state.rows = state.rows.filter(
          (r) => r.schedule_id !== body.scheduleId,
        );
        state.resolved = true;
        return { data: { status: "reallocated" } };
      }
      throw new Error(`Unexpected queue UI request: ${body.action}`);
    },
  },
};
