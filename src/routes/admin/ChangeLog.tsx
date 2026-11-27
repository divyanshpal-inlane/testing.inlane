/* eslint-disable @typescript-eslint/no-explicit-any */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  History,
  Loader2,
  RefreshCw,
  Search,
} from "lucide-react";
import { Fragment, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { usePhoneVisibility } from "@/context/phone-visibility-context";
import { useCanSeeCustomerPhone } from "@/hooks/useCanSeeCustomerPhone";
import { supabase } from "@/lib/supabaseClient";
import { cn } from "@/lib/utils";
import { maskPhoneNumber } from "@/utils/phoneMasking";

const PAGE_SIZE = 25;

/**
 * Every table that currently carries an `audit_*` trigger. "All tables" is the
 * default; the list only narrows the filter.
 */
const AUDITED_TABLES = [
  "Learner",
  "enrollment",
  "payment",
  "Schedule",
  "User",
  "Admin",
  "Instructor",
  "instructor_service_zones",
  "service_area_zones",
  "reschedule_requests",
  "ll_applications",
  "ll_documents",
  "support_ticket",
  "safety_incident",
  "schedule_no_show",
  "no_show_fee",
  "no_show_appeal",
  "instructor_leave_request",
  "KAM",
  "kam_instructor",
  "instructor_payout",
  "instructor_earning_adjustment",
  "instructor_earning_settings",
  "earning_program",
  "earning_config",
  "sales_issue_tickets",
  "dl_test_slots",
  "Courses",
  "Lesson",
  "booking",
  "booking_addons",
  "course_addons",
  "enrollment_addons",
  "trainer_reallocation",
];

interface AuditRow {
  id: string;
  admin_phone: string | null;
  admin_name: string | null;
  action: string;
  target_table: string;
  target_id: string | null;
  target_name: string | null;
  old_values: unknown;
  new_values: unknown;
  metadata: unknown;
  created_at: string;
}

const PHONE_LIKE = /^\+?[\d\s()-]{10,16}$/;
const SENSITIVE_KEY = /password|secret|token|api[_-]?key|authorization/i;

function maskDeep(value: unknown, canSee: boolean): unknown {
  if (!canSee && typeof value === "string" && PHONE_LIKE.test(value.trim())) {
    return maskPhoneNumber(value);
  }
  if (Array.isArray(value)) return value.map((v) => maskDeep(v, canSee));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key) && val != null) {
        out[key] = "***redacted***";
      } else if (!canSee && /phone/i.test(key) && val != null) {
        out[key] = maskPhoneNumber(String(val));
      } else {
        out[key] = maskDeep(val, canSee);
      }
    }
    return out;
  }
  return value;
}

function pretty(value: unknown, canSee: boolean): string {
  if (value == null) return "—";
  return JSON.stringify(maskDeep(value, canSee), null, 2);
}

function actionBadge(action: string): string {
  if (action.startsWith("create"))
    return "border-emerald-500/40 bg-emerald-500/10 text-emerald-700";
  if (action.startsWith("delete"))
    return "border-rose-500/40 bg-rose-500/10 text-rose-700";
  return "border-sky-500/40 bg-sky-500/10 text-sky-700";
}

export default function ChangeLog() {
  const canSeeCustomerPhone = useCanSeeCustomerPhone();
  const { canViewUnmaskedPhoneNumbers } = usePhoneVisibility();
  const canSeePhones = canSeeCustomerPhone || canViewUnmaskedPhoneNumbers;

  const [page, setPage] = useState(1);
  const [search, setSearch] = useState("");
  const [table, setTable] = useState("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const { data, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["admin-audit-log", page, search, table, from, to],
    queryFn: async () => {
      let query: any = supabase
        .from("admin_audit_log" as any)
        .select("*", { count: "exact" });

      if (table !== "all") query = query.eq("target_table", table);
      if (search.trim()) {
        const safe = search.trim().replace(/[,()]/g, " ");
        query = query.or(
          `admin_name.ilike.%${safe}%,action.ilike.%${safe}%,target_name.ilike.%${safe}%`,
        );
      }
      if (from) {
        query = query.gte(
          "created_at",
          new Date(`${from}T00:00:00`).toISOString(),
        );
      }
      if (to) {
        query = query.lte(
          "created_at",
          new Date(`${to}T23:59:59.999`).toISOString(),
        );
      }

      const start = (page - 1) * PAGE_SIZE;
      const {
        data: rows,
        error: queryError,
        count,
      } = await query
        .order("created_at", { ascending: false })
        .range(start, start + PAGE_SIZE - 1);
      if (queryError) throw queryError;
      return { rows: (rows ?? []) as AuditRow[], total: count ?? 0 };
    },
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });

  const rows = data?.rows ?? [];
  const total = data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hasFilters = !!search.trim() || table !== "all" || !!from || !!to;

  return (
    <div className="min-h-screen bg-white p-6">
      <div className="mx-auto max-w-6xl space-y-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
              <History className="h-6 w-6 text-slate-500" />
              Change Log
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Every change made through the app by an admin or team member,
              newest first. Super admins see all entries; other accounts see
              their own.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            disabled={isFetching}
          >
            <RefreshCw
              className={cn("mr-1.5 h-3.5 w-3.5", isFetching && "animate-spin")}
            />
            Refresh
          </Button>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          <div className="relative min-w-[16rem] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Search admin, action or target"
              className="pl-8"
              aria-label="Search change log"
            />
          </div>

          <Select
            value={table}
            onValueChange={(v) => {
              setTable(v);
              setPage(1);
            }}
          >
            <SelectTrigger className="w-[220px]" aria-label="Filter by table">
              <SelectValue placeholder="All tables" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All tables</SelectItem>
              {AUDITED_TABLES.map((t) => (
                <SelectItem key={t} value={t}>
                  {t}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <label
            htmlFor="changelog-from"
            className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground"
          >
            From
            <Input
              id="changelog-from"
              type="date"
              value={from}
              max={to || undefined}
              onChange={(e) => {
                setFrom(e.target.value);
                setPage(1);
              }}
              className="h-9 w-36 text-xs"
              aria-label="From date"
            />
          </label>
          <label
            htmlFor="changelog-to"
            className="flex flex-col gap-1 text-[11px] font-medium text-muted-foreground"
          >
            To
            <Input
              id="changelog-to"
              type="date"
              value={to}
              min={from || undefined}
              onChange={(e) => {
                setTo(e.target.value);
                setPage(1);
              }}
              className="h-9 w-36 text-xs"
              aria-label="To date"
            />
          </label>

          {hasFilters ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearch("");
                setTable("all");
                setFrom("");
                setTo("");
                setPage(1);
              }}
            >
              Clear
            </Button>
          ) : null}
        </div>

        <Card>
          <CardContent className="p-0">
            {error ? (
              <p className="p-6 text-sm text-destructive">
                Could not load the change log:{" "}
                {error instanceof Error ? error.message : String(error)}
              </p>
            ) : isLoading ? (
              <p className="flex items-center gap-2 p-6 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading changes…
              </p>
            ) : rows.length === 0 ? (
              <p className="p-6 text-sm text-muted-foreground">
                No changes match these filters.
              </p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[60rem] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b text-[10px] uppercase tracking-wide text-muted-foreground">
                      <th className="px-4 py-2 font-medium">When</th>
                      <th className="px-3 py-2 font-medium">By</th>
                      <th className="px-3 py-2 font-medium">Action</th>
                      <th className="px-3 py-2 font-medium">Table</th>
                      <th className="px-3 py-2 font-medium">Target</th>
                      <th className="px-3 py-2 font-medium" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => {
                      const expanded = expandedId === row.id;
                      return (
                        <Fragment key={row.id}>
                          <tr
                            key={row.id}
                            className="border-b align-top hover:bg-accent/30"
                          >
                            <td className="whitespace-nowrap px-4 py-2">
                              <div className="font-medium">
                                {formatDistanceToNow(new Date(row.created_at), {
                                  addSuffix: true,
                                })}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {format(
                                  new Date(row.created_at),
                                  "dd MMM yyyy, HH:mm",
                                )}
                              </div>
                            </td>
                            <td className="max-w-[12rem] px-3 py-2">
                              <div className="truncate font-medium">
                                {row.admin_name || "Unknown"}
                              </div>
                              <div className="text-[11px] text-muted-foreground">
                                {row.admin_phone
                                  ? canViewUnmaskedPhoneNumbers
                                    ? row.admin_phone
                                    : maskPhoneNumber(row.admin_phone)
                                  : ""}
                              </div>
                            </td>
                            <td className="px-3 py-2">
                              <Badge
                                variant="outline"
                                className={cn(
                                  "text-[10px]",
                                  actionBadge(row.action),
                                )}
                              >
                                {row.action}
                              </Badge>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px]">
                              {row.target_table}
                            </td>
                            <td className="max-w-[16rem] px-3 py-2">
                              <div className="truncate">
                                {row.target_name || "—"}
                              </div>
                              {row.target_id ? (
                                <div
                                  className="truncate font-mono text-[10px] text-muted-foreground"
                                  title={row.target_id}
                                >
                                  {row.target_id}
                                </div>
                              ) : null}
                            </td>
                            <td className="px-2 py-2">
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7"
                                aria-label={
                                  expanded ? "Hide details" : "Show details"
                                }
                                onClick={() =>
                                  setExpandedId(expanded ? null : row.id)
                                }
                              >
                                <ChevronDown
                                  className={cn(
                                    "h-4 w-4 transition-transform",
                                    expanded && "rotate-180",
                                  )}
                                />
                              </Button>
                            </td>
                          </tr>
                          {expanded ? (
                            <tr key={`${row.id}-details`} className="border-b">
                              <td colSpan={6} className="bg-muted/20 px-4 py-3">
                                <div className="grid gap-3 md:grid-cols-2">
                                  <div>
                                    <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                                      Before
                                    </p>
                                    <pre className="max-h-60 overflow-auto rounded border bg-background p-2 text-[11px]">
                                      {pretty(row.old_values, canSeePhones)}
                                    </pre>
                                  </div>
                                  <div>
                                    <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                                      After
                                    </p>
                                    <pre className="max-h-60 overflow-auto rounded border bg-background p-2 text-[11px]">
                                      {pretty(row.new_values, canSeePhones)}
                                    </pre>
                                  </div>
                                </div>
                                {row.metadata ? (
                                  <p className="mt-2 truncate text-[11px] text-muted-foreground">
                                    Metadata:{" "}
                                    {JSON.stringify(
                                      maskDeep(row.metadata, canSeePhones),
                                    )}
                                  </p>
                                ) : null}
                              </td>
                            </tr>
                          ) : null}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-muted-foreground">
            {total === 0
              ? "No changes"
              : `Showing ${(page - 1) * PAGE_SIZE + 1}–${Math.min(
                  page * PAGE_SIZE,
                  total,
                )} of ${total.toLocaleString()}`}
          </span>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1 || isFetching}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Prev
            </Button>
            <span className="px-1 text-muted-foreground">
              Page {page} / {pageCount}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= pageCount || isFetching}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
