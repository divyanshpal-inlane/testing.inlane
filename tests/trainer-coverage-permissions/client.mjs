/* eslint-env browser, es2020 */
const actor = "00000000-0000-4000-8000-000000000001";
const target = "00000000-0000-4000-8000-000000000002";
const admin = (id, phone, name, superAdmin = false) => ({
  id,
  phone,
  name,
  is_admin: true,
  is_super_admin: superAdmin,
  created_at: "2030-01-01",
  signed_up: null,
});
export const supabase = {
  auth: {
    getSession: async () => ({
      data: { session: { user: { id: actor, phone: "919000000001" } } },
    }),
  },
  from(table) {
    let operation = "select",
      values,
      column,
      value;
    const query = {
      select() {
        return query;
      },
      order() {
        return query;
      },
      eq(key, val) {
        column = key;
        value = val;
        return query;
      },
      delete() {
        operation = "delete";
        return query;
      },
      insert(rows) {
        operation = "insert";
        values = rows;
        return query;
      },
      async then(resolve, reject) {
        try {
          const s = window.__permissions;
          while (s.hold) await new Promise((r) => setTimeout(r, 10));
          s.calls.push({ table, operation, values, column, value });
          if (s.error)
            return resolve({
              data: null,
              error: { message: "Synthetic permission failure" },
            });
          let data;
          if (table === "Admin")
            data = [
              admin(actor, "919000000001", "Synthetic manager", s.superAdmin),
              admin(target, "919000000002", "Synthetic target"),
            ];
          else if (table === "admin_permissions") {
            if (operation === "delete") s.targetPermissions = [];
            else if (operation === "insert")
              s.targetPermissions = values.map((row) => row.permission);
            data = (value === actor ? s.permissions : s.targetPermissions).map(
              (permission) => ({ permission }),
            );
          } else throw new Error("Unexpected test table");
          return resolve({ data, error: null });
        } catch (error) {
          return reject(error);
        }
      },
    };
    return query;
  },
};
