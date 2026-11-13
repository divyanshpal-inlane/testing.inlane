/* eslint-env browser, es2020 */
// Browser-only synthetic transport: no network or mutation implementation.
export const supabase = {
  functions: {
    async invoke(name, { body }) {
      const state = window.__history;
      state.calls.push({ name, body });
      if (name !== "notification-history")
        throw new Error("Unexpected endpoint");
      while (state.hold)
        await new Promise((resolve) => setTimeout(resolve, 10));
      if (state.error)
        return {
          data: null,
          error: { context: new Response("{}", { status: state.error }) },
        };
      const search = body.search.toLowerCase();
      const matches = state.rows
        .filter(
          (row) =>
            (body.recipient === "all" ||
              (body.recipient === "learner"
                ? !!row.learner_id
                : !!row.instructor_id)) &&
            (body.status === "all" || row.status === body.status) &&
            (!search ||
              [
                row.learner_id,
                row.instructor_id,
                row.learner?.name,
                row.instructor?.name,
              ].some((value) => value?.toLowerCase().includes(search))),
        )
        .sort(
          (a, b) =>
            b.created_at.localeCompare(a.created_at) ||
            b.id.localeCompare(a.id),
        );
      return {
        data: {
          rows: matches.slice(body.page * 25, body.page * 25 + 25),
          page: body.page,
          page_size: 25,
          has_next: matches.length > body.page * 25 + 25,
        },
        error: null,
      };
    },
  },
};
