import { useQuery } from "@tanstack/react-query";

import { supabase } from "@/lib/supabaseClient";

// Server-side analytics document returned by the SELECT-only RPC
// `get_admin_analytics(p_from, p_to)` (migration 20261013130000). The funnel
// `booking` table is RLS-locked to service_role, so all aggregation happens in
// Postgres and this shape mirrors the jsonb the function builds.

export interface AnalyticsKpis {
  enrollments: number;
  enrollmentAmount: number;
  funnelEnrollments: number;
  bookings: number;
  paidBookings: number;
  confirmedBookings: number;
  heldLessons: number;
  tentativeLessons: number;
  revenueTotal: number;
  revenueFunnel: number;
  llApplications: number;
  llFunnelApplications: number;
}

export interface SourceBreakdownRow {
  bucket: string;
  source: string;
  count: number;
  amount: number;
}

export interface StatusCountRow {
  status: string;
  count: number;
}

export interface LessonStatusRow {
  status: string;
  lessons: number;
  bookings: number;
}

export interface RevenueMonthRow {
  month: string;
  amount: number;
  count: number;
}

export interface RevenueSourceRow {
  source: string;
  amount: number;
  count: number;
}

export interface RevenueGatewayRow {
  gateway: string;
  amount: number;
  count: number;
}

export interface RevenueTypeRow {
  type: string;
  amount: number;
  count: number;
}

export interface LLStatusRow {
  status: string;
  count: number;
  funnel: number;
}

export interface LLBatchRow {
  batch: string;
  count: number;
}

export interface LLSourceRow {
  source: string;
  count: number;
}

export interface CourseRow {
  courseId: string | null;
  course: string;
  count: number;
  amount: number;
}

export interface AreaRow {
  area: string;
  count: number;
  amount: number;
}

export interface VolumeRow {
  month: string;
  caseType: string;
  count: number;
}

export interface AdminAnalytics {
  range: { from: string; to: string };
  kpis: AnalyticsKpis;
  source_breakdown: SourceBreakdownRow[];
  booking_status: StatusCountRow[];
  lesson_status: LessonStatusRow[];
  revenue_by_month: RevenueMonthRow[];
  revenue_by_source: RevenueSourceRow[];
  revenue_by_gateway: RevenueGatewayRow[];
  revenue_by_type: RevenueTypeRow[];
  ll_by_status: LLStatusRow[];
  ll_by_batch: LLBatchRow[];
  ll_by_source: LLSourceRow[];
  by_course: CourseRow[];
  by_area: AreaRow[];
  volume_over_time: VolumeRow[];
}

export interface AnalyticsRange {
  from: string | null;
  to: string | null;
}

export function usePlatformAnalytics(range: AnalyticsRange) {
  return useQuery({
    queryKey: ["platformAnalytics", range.from, range.to],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("get_admin_analytics", {
        p_from: range.from,
        p_to: range.to,
      });
      if (error) throw error;
      return data as unknown as AdminAnalytics;
    },
    staleTime: 60_000,
  });
}
