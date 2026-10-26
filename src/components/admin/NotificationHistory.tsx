import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAuth } from "@/context/auth-context";
import {
  fetchNotificationHistory,
  NotificationHistoryFilters,
  NotificationRecipient,
  NotificationStatus,
} from "@/queries/notificationHistory";

const timestamp = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })
    : "—";
const statusStyle = {
  pending: "bg-amber-100 text-amber-900",
  sent: "bg-emerald-100 text-emerald-900",
  failed: "bg-red-100 text-red-900",
};

export default function NotificationHistory() {
  const { user } = useAuth();
  const [searchInput, setSearchInput] = useState("");
  const [filters, setFilters] = useState<NotificationHistoryFilters>({
    search: "",
    recipient: "all",
    status: "all",
    page: 0,
  });
  const report = useQuery({
    // Never reuse another account's cached notification history after login.
    queryKey: ["notification-history", user?.id, filters],
    queryFn: () => fetchNotificationHistory(filters),
    // Keep rows during filter/page refreshes, but never across accounts.
    placeholderData: (previousData, previousQuery) =>
      previousQuery?.state.status === "success" &&
      previousQuery.queryKey[1] === user?.id
        ? previousData
        : undefined,
    enabled: !!user?.id,
    retry: false,
    staleTime: 0,
  });

  return (
    <div
      className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto"
      aria-label="Notification history viewer"
    >
      {!user?.id ? (
        <p role="alert">Sign in required to view notification history.</p>
      ) : (
        <>
          <form
            className="flex shrink-0 flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              setFilters((old) => ({
                ...old,
                search: searchInput.trim(),
                page: 0,
              }));
            }}
          >
            <label className="grid gap-1 text-sm" htmlFor="recipient-search">
              Learner or instructor name, ID or phone
              <Input
                id="recipient-search"
                value={searchInput}
                maxLength={100}
                onChange={(event) => setSearchInput(event.target.value)}
                placeholder="Search recipients"
              />
            </label>
            <Button type="submit">Search</Button>
            <div className="grid gap-1 text-sm">
              <label htmlFor="recipient-filter">Recipient type</label>
              <select
                id="recipient-filter"
                className="h-10 rounded-md border bg-white px-3"
                value={filters.recipient}
                onChange={(event) =>
                  setFilters((old) => ({
                    ...old,
                    recipient: event.target.value as NotificationRecipient,
                    page: 0,
                  }))
                }
              >
                <option value="all">All recipients</option>
                <option value="learner">Learners</option>
                <option value="instructor">Instructors</option>
              </select>
            </div>
            <div className="grid gap-1 text-sm">
              <label htmlFor="status-filter">Status</label>
              <select
                id="status-filter"
                className="h-10 rounded-md border bg-white px-3"
                value={filters.status}
                onChange={(event) =>
                  setFilters((old) => ({
                    ...old,
                    status: event.target.value as NotificationStatus,
                    page: 0,
                  }))
                }
              >
                <option value="all">All statuses</option>
                <option value="pending">Pending</option>
                <option value="sent">Sent</option>
                <option value="failed">Failed</option>
              </select>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={report.isFetching}
              onClick={() => void report.refetch()}
            >
              Refresh history
            </Button>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setSearchInput("");
                setFilters({
                  search: "",
                  recipient: "all",
                  status: "all",
                  page: 0,
                });
              }}
            >
              Clear filters
            </Button>
          </form>
          <div
            role="status"
            className="h-5 shrink-0 text-xs text-muted-foreground"
          >
            {report.isFetching && !report.isPending && !report.isError
              ? "Updating history…"
              : null}
          </div>
          <div
            role="region"
            aria-label="Notification results"
            aria-busy={report.isFetching}
            className="min-h-40 flex-1 overflow-auto [scrollbar-gutter:stable]"
          >
            {report.isPending ? (
              <p role="status">Loading notification history…</p>
            ) : report.isError ? (
              <p role="alert" className="rounded-md bg-red-50 p-4 text-red-800">
                {report.error.message}
              </p>
            ) : report.data && report.data.rows.length === 0 ? (
              <p role="status">No notifications match these filters.</p>
            ) : report.data ? (
              <div className="overflow-x-auto rounded-lg border bg-white">
                <table className="w-full text-left text-sm">
                  <caption className="sr-only">
                    Notification history (read-only)
                  </caption>
                  <thead className="bg-gray-100">
                    <tr>
                      {[
                        "Message type",
                        "Recipient",
                        "Related class (IST)",
                        "Status",
                        "Created (IST)",
                        "Sent (IST)",
                        "Error",
                        "Provider reference",
                      ].map((label) => (
                        <th
                          key={label}
                          scope="col"
                          className="whitespace-nowrap p-3"
                        >
                          {label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {report.data.rows.map((row) => (
                      <tr key={row.id} className="border-t align-top">
                        <td className="p-3">
                          <span className="break-words">
                            {row.message_type}
                          </span>
                          <div className="text-xs text-gray-500">
                            {row.channel}
                          </div>
                        </td>
                        <td className="p-3">
                          <div>
                            {row.learner?.name ||
                              row.instructor?.name ||
                              row.user?.name ||
                              row.admin?.name ||
                              "Name unavailable"}
                          </div>
                          <div className="text-xs text-gray-500">
                            {row.learner_id
                              ? "Learner"
                              : row.instructor_id
                                ? "Instructor"
                                : row.user_id
                                  ? "User"
                                  : "Admin"}
                          </div>
                          <div className="break-all text-xs">
                            {row.learner_id ||
                              row.instructor_id ||
                              row.user_id ||
                              row.admin_id}
                          </div>
                        </td>
                        <td className="whitespace-nowrap p-3">
                          <div>
                            {row.related_schedule_id !== null
                              ? `#${row.related_schedule_id}`
                              : "—"}
                          </div>
                          {row.schedule && (
                            <div className="text-xs text-gray-600">
                              <div>
                                {row.schedule.date || "Date unavailable"}
                              </div>
                              <div>
                                {row.schedule.start_time?.slice(0, 5) || "—"} –{" "}
                                {row.schedule.end_time?.slice(0, 5) || "—"}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="p-3">
                          <span
                            className={`rounded px-2 py-1 text-xs font-medium ${statusStyle[row.status]}`}
                          >
                            {row.status}
                          </span>
                        </td>
                        <td className="whitespace-nowrap p-3">
                          <time dateTime={row.created_at}>
                            {timestamp(row.created_at)}
                          </time>
                        </td>
                        <td className="whitespace-nowrap p-3">
                          {row.sent_at ? (
                            <time dateTime={row.sent_at}>
                              {timestamp(row.sent_at)}
                            </time>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="min-w-48 max-w-sm whitespace-pre-wrap break-words p-3">
                          {row.error_message || "—"}
                        </td>
                        <td className="min-w-40 max-w-xs break-all p-3">
                          {row.provider_ref || "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
          <div className="min-h-10 shrink-0">
            {report.data && !report.isError && (
              <nav
                aria-label="Notification history pages"
                className="flex items-center gap-3"
              >
                <Button
                  type="button"
                  variant="outline"
                  disabled={report.isFetching || filters.page === 0}
                  onClick={() =>
                    setFilters((old) => ({ ...old, page: old.page - 1 }))
                  }
                >
                  Previous
                </Button>
                <span className="text-sm">
                  Page {report.data.page + 1} · up to {report.data.page_size}{" "}
                  records per page
                </span>
                <Button
                  type="button"
                  variant="outline"
                  disabled={report.isFetching || !report.data.has_next}
                  onClick={() =>
                    setFilters((old) => ({ ...old, page: old.page + 1 }))
                  }
                >
                  Next
                </Button>
              </nav>
            )}
          </div>
        </>
      )}
    </div>
  );
}
