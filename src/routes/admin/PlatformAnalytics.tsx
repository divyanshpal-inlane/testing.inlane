import { ArrowLeft, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useCurrentAdmin } from "@/queries/adminPermissions";
import {
  type AnalyticsRange,
  usePlatformAnalytics,
  type VolumeRow,
} from "@/queries/platformAnalytics";
import { useCurrentUser } from "@/queries/userManagement";
import { formatINR } from "@/utils/earnings";

const COLORS = [
  "#2563eb",
  "#16a34a",
  "#f59e0b",
  "#dc2626",
  "#7c3aed",
  "#0891b2",
  "#db2777",
  "#65a30d",
  "#ea580c",
  "#4f46e5",
];

const CASE_TYPE_LABEL: Record<string, string> = {
  classes_only: "Classes only",
  course_rto: "Course + RTO",
  rto_only: "RTO only",
  unknown: "Unknown",
};

const SOURCE_LABEL: Record<string, string> = {
  funnel: "Funnel",
  direct: "Direct",
};

const compactINR = (v: number) => {
  if (v >= 1e7) return `₹${(v / 1e7).toFixed(1)}Cr`;
  if (v >= 1e5) return `₹${(v / 1e5).toFixed(1)}L`;
  if (v >= 1e3) return `₹${Math.round(v / 1e3)}k`;
  return `₹${v}`;
};

const titleCase = (s: string) =>
  (s ?? "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

type RangeKey = "all" | "90d" | "30d" | "ytd" | "month";

const RANGE_OPTIONS: { key: RangeKey; label: string }[] = [
  { key: "all", label: "All time" },
  { key: "month", label: "This month" },
  { key: "30d", label: "Last 30 days" },
  { key: "90d", label: "Last 90 days" },
  { key: "ytd", label: "Year to date" },
];

function rangeFromKey(key: RangeKey): AnalyticsRange {
  const now = new Date();
  const daysAgo = (n: number) =>
    new Date(now.getTime() - n * 86_400_000).toISOString();
  switch (key) {
    case "30d":
      return { from: daysAgo(30), to: null };
    case "90d":
      return { from: daysAgo(90), to: null };
    case "ytd":
      return {
        from: new Date(now.getFullYear(), 0, 1).toISOString(),
        to: null,
      };
    case "month":
      return {
        from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(),
        to: null,
      };
    default:
      return { from: null, to: null };
  }
}

function ChartCard({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium">{title}</CardTitle>
        {subtitle && (
          <p className="text-xs text-muted-foreground">{subtitle}</p>
        )}
      </CardHeader>
      <CardContent className="h-72">{children}</CardContent>
    </Card>
  );
}

function KpiCard({
  label,
  value,
  sub,
}: {
  label: string;
  value: string | number;
  sub?: string;
}) {
  return (
    <Card>
      <CardContent className="p-4">
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="mt-1 text-2xl font-bold tabular-nums">{value}</div>
        {sub && (
          <div className="mt-0.5 text-xs text-muted-foreground">{sub}</div>
        )}
      </CardContent>
    </Card>
  );
}

function PieBlock({
  data,
  nameKey,
  valueKey,
}: {
  data: Array<Record<string, string | number>>;
  nameKey: string;
  valueKey: string;
}) {
  if (!data.length) {
    return (
      <p className="pt-16 text-center text-sm text-muted-foreground">
        No data in range.
      </p>
    );
  }
  return (
    <ResponsiveContainer width="100%" height="100%">
      <PieChart>
        <Pie
          data={data}
          dataKey={valueKey}
          nameKey={nameKey}
          cx="50%"
          cy="50%"
          outerRadius={90}
          innerRadius={45}
        >
          {data.map((_, i) => (
            <Cell key={i} fill={COLORS[i % COLORS.length]} />
          ))}
        </Pie>
        <Tooltip
          formatter={(value) =>
            valueKey === "amount" ? formatINR(Number(value)) : Number(value)
          }
        />
        <Legend />
      </PieChart>
    </ResponsiveContainer>
  );
}

export default function PlatformAnalytics() {
  const { data: admin, isLoading: adminLoading } = useCurrentAdmin();
  const { data: member, isLoading: memberLoading } = useCurrentUser();
  const allowed = member
    ? member.permissions.includes("platform_analytics")
    : !!(
        admin?.is_super_admin ||
        admin?.permissions?.includes("platform_analytics")
      );
  const [rangeKey, setRangeKey] = useState<RangeKey>("all");
  const range = useMemo(() => rangeFromKey(rangeKey), [rangeKey]);
  const { data, isLoading, isError, error, refetch, isFetching } =
    usePlatformAnalytics(range);

  const volume = useMemo(() => {
    const rows = data?.volume_over_time ?? [];
    const months = Array.from(new Set(rows.map((r) => r.month))).sort();
    const caseTypes = Array.from(
      new Set(rows.map((r) => r.caseType ?? "unknown")),
    );
    const pivoted = months.map((month) => {
      const row: Record<string, string | number> = { month };
      for (const ct of caseTypes) row[ct] = 0;
      for (const r of rows as VolumeRow[]) {
        if (r.month !== month) continue;
        const k = r.caseType ?? "unknown";
        row[k] = Number(row[k]) + r.count;
      }
      return row;
    });
    return { caseTypes, pivoted };
  }, [data]);

  const sourceBars = useMemo(() => {
    const rows = data?.source_breakdown ?? [];
    return ["classes", "rto"].map((bucket) => ({
      bucket: titleCase(bucket),
      funnel: rows.find((r) => r.bucket === bucket && r.source === "funnel")
        ?.count,
      direct: rows.find((r) => r.bucket === bucket && r.source === "direct")
        ?.count,
    }));
  }, [data]);

  return (
    <main className="min-h-screen bg-gray-50 p-4 md:p-8">
      <div className="mx-auto max-w-7xl space-y-6">
        <Button asChild variant="ghost">
          <Link to="/admin">
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to Admin
          </Link>
        </Button>

        <header className="flex flex-wrap items-end justify-between gap-3">
          <div className="space-y-1">
            <h1 className="text-2xl font-bold">Analytics</h1>
            <p className="text-sm text-gray-600">
              Bookings, revenue and licence applications — split by funnel vs
              direct and by product.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="flex flex-wrap gap-1" aria-label="Date range">
              {RANGE_OPTIONS.map((opt) => (
                <Button
                  key={opt.key}
                  size="sm"
                  variant={rangeKey === opt.key ? "default" : "outline"}
                  aria-pressed={rangeKey === opt.key}
                  onClick={() => setRangeKey(opt.key)}
                >
                  {opt.label}
                </Button>
              ))}
            </div>
            <Button
              size="sm"
              variant="outline"
              onClick={() => refetch()}
              disabled={isFetching}
            >
              <RefreshCw
                className={`mr-2 h-4 w-4 ${isFetching ? "animate-spin" : ""}`}
              />
              Refresh
            </Button>
          </div>
        </header>

        {adminLoading || memberLoading ? (
          <p role="status">Checking access…</p>
        ) : !allowed ? (
          <p role="alert">
            You need the Analytics permission to view this report.
          </p>
        ) : isLoading ? (
          <p role="status">Loading analytics…</p>
        ) : isError ? (
          <p role="alert" className="text-red-600">
            Could not load analytics: {(error as Error)?.message}
          </p>
        ) : !data ? (
          <p role="status">No analytics returned.</p>
        ) : (
          <div className="space-y-8">
            <section className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-6">
              <KpiCard
                label="Enrollments"
                value={data.kpis.enrollments.toLocaleString()}
                sub={formatINR(data.kpis.enrollmentAmount)}
              />
              <KpiCard
                label="Funnel enrollments"
                value={data.kpis.funnelEnrollments.toLocaleString()}
              />
              <KpiCard
                label="Bookings"
                value={data.kpis.bookings.toLocaleString()}
                sub={`${data.kpis.confirmedBookings} confirmed`}
              />
              <KpiCard
                label="Paid bookings"
                value={data.kpis.paidBookings.toLocaleString()}
              />
              <KpiCard
                label="Revenue (collected)"
                value={formatINR(data.kpis.revenueTotal)}
                sub={`${formatINR(data.kpis.revenueFunnel)} from funnel`}
              />
              <KpiCard
                label="LL applications"
                value={data.kpis.llApplications.toLocaleString()}
                sub={`${data.kpis.llFunnelApplications} from funnel`}
              />
              <KpiCard
                label="Tentative lessons"
                value={data.kpis.tentativeLessons.toLocaleString()}
                sub={`${data.kpis.heldLessons} held`}
              />
              <KpiCard
                label="Funnel bookings"
                value={data.kpis.bookings.toLocaleString()}
                sub="direct booking funnel"
              />
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-semibold">
                Funnel conversion &amp; source
              </h2>
              <div className="grid gap-4 lg:grid-cols-3">
                <ChartCard title="Bookings by status">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.booking_status}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="status" tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar
                        dataKey="count"
                        fill="#2563eb"
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </ChartCard>

                <ChartCard title="Lessons by status">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.lesson_status}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="status" tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Legend />
                      <Bar
                        dataKey="lessons"
                        fill="#16a34a"
                        radius={[4, 4, 0, 0]}
                      />
                      <Bar
                        dataKey="bookings"
                        fill="#f59e0b"
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </ChartCard>

                <ChartCard
                  title="Enrollments: product × source"
                  subtitle="Classes vs RTO, funnel vs direct"
                >
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={sourceBars}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="bucket" tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Legend />
                      <Bar dataKey="funnel" stackId="a" fill="#7c3aed" />
                      <Bar
                        dataKey="direct"
                        stackId="a"
                        fill="#cbd5e1"
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </ChartCard>
              </div>

              <div className="grid gap-4 lg:grid-cols-2">
                <ChartCard
                  title="Funnel bookings over time"
                  subtitle="by package (case type)"
                >
                  {volume.pivoted.length === 0 ? (
                    <p className="pt-16 text-center text-sm text-muted-foreground">
                      No funnel bookings in range.
                    </p>
                  ) : (
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart data={volume.pivoted}>
                        <CartesianGrid strokeDasharray="3 3" vertical={false} />
                        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                        <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                        <Tooltip />
                        <Legend
                          formatter={(v) => CASE_TYPE_LABEL[v] ?? titleCase(v)}
                        />
                        {volume.caseTypes.map((ct, i) => (
                          <Bar
                            key={ct}
                            dataKey={ct}
                            stackId="a"
                            fill={COLORS[i % COLORS.length]}
                            radius={
                              i === volume.caseTypes.length - 1
                                ? [4, 4, 0, 0]
                                : undefined
                            }
                          />
                        ))}
                      </BarChart>
                    </ResponsiveContainer>
                  )}
                </ChartCard>

                <ChartCard title="Bookings by status (share)">
                  <PieBlock
                    data={data.booking_status.map((r) => ({
                      name: r.status,
                      value: r.count,
                    }))}
                    nameKey="name"
                    valueKey="value"
                  />
                </ChartCard>
              </div>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-semibold">Revenue</h2>
              <ChartCard
                title="Collected revenue by month"
                subtitle="completed payments"
              >
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={data.revenue_by_month}>
                    <defs>
                      <linearGradient id="revFill" x1="0" y1="0" x2="0" y2="1">
                        <stop
                          offset="5%"
                          stopColor="#2563eb"
                          stopOpacity={0.6}
                        />
                        <stop
                          offset="95%"
                          stopColor="#2563eb"
                          stopOpacity={0}
                        />
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                    <YAxis
                      tick={{ fontSize: 11 }}
                      tickFormatter={(v) => compactINR(Number(v))}
                    />
                    <Tooltip formatter={(v) => formatINR(Number(v))} />
                    <Area
                      type="monotone"
                      dataKey="amount"
                      stroke="#2563eb"
                      fill="url(#revFill)"
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </ChartCard>

              <div className="grid gap-4 lg:grid-cols-3">
                <ChartCard title="Revenue by source">
                  <PieBlock
                    data={data.revenue_by_source.map((r) => ({
                      name: SOURCE_LABEL[r.source] ?? titleCase(r.source),
                      amount: r.amount,
                    }))}
                    nameKey="name"
                    valueKey="amount"
                  />
                </ChartCard>
                <ChartCard title="Revenue by gateway">
                  <PieBlock
                    data={data.revenue_by_gateway.map((r) => ({
                      name: titleCase(r.gateway),
                      amount: r.amount,
                    }))}
                    nameKey="name"
                    valueKey="amount"
                  />
                </ChartCard>
                <ChartCard title="Revenue by payment type">
                  <PieBlock
                    data={data.revenue_by_type.map((r) => ({
                      name: titleCase(r.type),
                      amount: r.amount,
                    }))}
                    nameKey="name"
                    valueKey="amount"
                  />
                </ChartCard>
              </div>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-semibold">LL / RTO pipeline</h2>
              <div className="grid gap-4 lg:grid-cols-3">
                <ChartCard
                  title="Applications by status"
                  subtitle="funnel portion highlighted"
                >
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.ll_by_status} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                      <XAxis
                        type="number"
                        allowDecimals={false}
                        tick={{ fontSize: 11 }}
                      />
                      <YAxis
                        type="category"
                        dataKey="status"
                        width={120}
                        tick={{ fontSize: 11 }}
                      />
                      <Tooltip />
                      <Legend />
                      <Bar dataKey="count" fill="#0891b2" />
                      <Bar dataKey="funnel" fill="#7c3aed" />
                    </BarChart>
                  </ResponsiveContainer>
                </ChartCard>

                <ChartCard title="Applications by batch/route">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.ll_by_batch}>
                      <CartesianGrid strokeDasharray="3 3" vertical={false} />
                      <XAxis dataKey="batch" tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar
                        dataKey="count"
                        fill="#2563eb"
                        radius={[4, 4, 0, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                </ChartCard>

                <ChartCard title="Applications by source">
                  <PieBlock
                    data={data.ll_by_source.map((r) => ({
                      name: SOURCE_LABEL[r.source] ?? titleCase(r.source),
                      value: r.count,
                    }))}
                    nameKey="name"
                    valueKey="value"
                  />
                </ChartCard>
              </div>
            </section>

            <section className="space-y-3">
              <h2 className="text-lg font-semibold">Breakdowns</h2>
              <div className="grid gap-4 lg:grid-cols-2">
                <ChartCard title="Enrollments by course">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.by_course} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                      <XAxis
                        type="number"
                        allowDecimals={false}
                        tick={{ fontSize: 11 }}
                      />
                      <YAxis
                        type="category"
                        dataKey="course"
                        width={160}
                        tick={{ fontSize: 11 }}
                      />
                      <Tooltip />
                      <Bar dataKey="count" fill="#16a34a" />
                    </BarChart>
                  </ResponsiveContainer>
                </ChartCard>

                <ChartCard title="Enrollments by area (top 30)">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={data.by_area} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" horizontal={false} />
                      <XAxis
                        type="number"
                        allowDecimals={false}
                        tick={{ fontSize: 11 }}
                      />
                      <YAxis
                        type="category"
                        dataKey="area"
                        width={160}
                        tick={{ fontSize: 11 }}
                      />
                      <Tooltip />
                      <Bar dataKey="count" fill="#f59e0b" />
                    </BarChart>
                  </ResponsiveContainer>
                </ChartCard>
              </div>
            </section>
          </div>
        )}
      </div>
    </main>
  );
}
