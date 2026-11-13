// Tiny SDK transport adapter for the existing network=none PostgREST sandbox.
// It does not fake database rows/RPCs: every query goes to that isolated DB.
export function reassignmentDbClient(sandbox, token, options = {}) {
  const tables = new Set([
    "Schedule",
    "Learner",
    "Instructor",
    "trainer_reallocation",
    "trainer_reallocation_event",
    "trainer_reallocation_notification",
    "schedule_change_event",
    "cancel_reasons",
    "notification_log",
    "app_settings",
    "Admin",
    "admin_permissions",
    "User",
    "user_permissions",
  ]);
  const decode = (response) => {
    const body = response.text ? JSON.parse(response.text) : null;
    return response.status >= 200 && response.status < 300
      ? { data: body, error: null }
      : { data: null, error: body };
  };
  return {
    auth: {
      getUser: async () => ({
        data: { user: { id: options.actorId } },
        error: null,
      }),
    },
    rpc: async (name, args) => {
      options.calls?.push({ kind: "rpc", name, args });
      // Synthetic transport/database failure for one RPC (crash simulation).
      const fault = options.rpcFault?.(name, args);
      if (fault)
        return {
          data: null,
          error: { code: "SYNTHETIC", message: "Synthetic RPC failure" },
        };
      return decode(
        sandbox.request(`/rest/v1/rpc/${name}`, {
          method: "POST",
          body: args,
          token,
        }),
      );
    },
    from(table) {
      if (!tables.has(table)) throw new Error("Unexpected sandbox table");
      const params = new URLSearchParams();
      let method = "GET",
        body,
        single = false,
        optional = false,
        representation = false;
      const execute = async () => {
        const fault = options.fault?.({ table, method, body });
        if (fault)
          return {
            data: null,
            error: { code: "SYNTHETIC", message: "Synthetic DB failure" },
          };
        options.calls?.push({ kind: "table", table, method });
        const result = decode(
          sandbox.request(`/rest/v1/${table}?${params}`, {
            method,
            body,
            token,
            headers:
              method === "GET"
                ? {}
                : {
                    Prefer: representation
                      ? "return=representation"
                      : "return=minimal",
                  },
          }),
        );
        if (!result.error && single) {
          const rows = result.data ?? [];
          if (rows.length === 1) result.data = rows[0];
          else if (optional && rows.length === 0) result.data = null;
          else
            return {
              data: null,
              error: { code: "PGRST116", message: "Expected one sandbox row" },
            };
        }
        return result;
      };
      const query = {
        select(columns) {
          params.set("select", columns);
          representation = true;
          return query;
        },
        eq(key, value) {
          params.set(key, `eq.${value}`);
          return query;
        },
        is(key, value) {
          params.set(key, `is.${value}`);
          return query;
        },
        in(key, values) {
          params.set(key, `in.(${values.join(",")})`);
          return query;
        },
        order(key, order) {
          params.set(
            "order",
            `${key}.${order?.ascending === false ? "desc" : "asc"}`,
          );
          return query;
        },
        limit(value) {
          params.set("limit", String(value));
          return query;
        },
        insert(value) {
          method = "POST";
          body = value;
          return query;
        },
        update(value) {
          method = "PATCH";
          body = value;
          return query;
        },
        single() {
          single = true;
          return query;
        },
        maybeSingle() {
          single = true;
          optional = true;
          return query;
        },
        then(resolve, reject) {
          return execute().then(resolve, reject);
        },
      };
      return query;
    },
  };
}
