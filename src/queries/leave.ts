import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { findExactSlotReplacements } from "@/lib/sales-dashboard/availability";
import {
  applyScheduleChanges,
  type ChangeReason,
  type ScheduleIdentity,
  scheduleIdentity,
  schedulingQueryKeys,
} from "@/lib/scheduling/operations";
import { supabase } from "@/lib/supabaseClient";
import type { ReallocationContext } from "@/lib/trainer-reallocation/types";
import type { Json } from "@/types/database.types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
export type LeaveType = "planned" | "emergency";
export type LeaveStatus = "pending" | "approved" | "rejected" | "cancelled";

export interface LeaveRequest {
  id: string;
  instructor_id: string;
  leave_type: LeaveType;
  from_date: string;
  to_date: string;
  all_day: boolean;
  start_time: string | null;
  end_time: string | null;
  reason: string | null;
  status: LeaveStatus;
  admin_note: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  unavailability_applied: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export interface LeaveRequestWithInstructor extends LeaveRequest {
  instructorName: string | null;
  instructorPhone: string | null;
}

export interface AffectedLesson {
  scheduleId: number;
  expected: ScheduleIdentity;
  date: string;
  startTime: string | null;
  endTime: string | null;
  status: string | null;
  learnerId: string | null;
  learnerName: string | null;
  learnerPhone: string | null;
  learnerArea: string | null;
  lessonNumber: number | null;
}

export interface ReplacementCandidate {
  id: string;
  name: string | null;
  phone: string | null;
  sameArea: boolean;
}

const first = <T>(v: T | T[] | null | undefined): T | null =>
  Array.isArray(v) ? (v[0] ?? null) : (v ?? null);

// Translate an approved leave request into an Instructor.unavailability entry,
// matching the existing shapes consumed by isTimeUnavailable + the matrix. The
// leave_request_id tag lets us cleanly remove it again if the leave is revoked.
function buildUnavailabilityEntry(req: LeaveRequest): Record<string, unknown> {
  const base: Record<string, unknown> = {
    reason:
      req.reason ??
      (req.leave_type === "emergency" ? "Emergency leave" : "Leave"),
    leave_request_id: req.id,
  };
  const singleDay = req.from_date === req.to_date;
  if (singleDay) {
    return req.all_day
      ? { ...base, booked_date: req.from_date, all_day: true }
      : {
          ...base,
          booked_date: req.from_date,
          all_day: false,
          booked_start_time: req.start_time,
          booked_end_time: req.end_time,
        };
  }
  return req.all_day
    ? {
        ...base,
        start_date: req.from_date,
        end_date: req.to_date,
        range_all_day: true,
      }
    : {
        ...base,
        start_date: req.from_date,
        end_date: req.to_date,
        range_all_day: false,
        range_start_time: req.start_time,
        range_end_time: req.end_time,
      };
}

// ---------------------------------------------------------------------------
// Instructor-facing hooks
// ---------------------------------------------------------------------------
export function useMyLeaveRequests(instructorId: string | undefined) {
  return useQuery({
    queryKey: ["leave_requests", "mine", instructorId],
    enabled: !!instructorId,
    queryFn: async (): Promise<LeaveRequest[]> => {
      const { data, error } = await supabase
        .from("instructor_leave_request")
        .select("*")
        .eq("instructor_id", instructorId!)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return (data ?? []) as LeaveRequest[];
    },
  });
}

export function useCreateLeaveRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      instructorId: string;
      leaveType: LeaveType;
      fromDate: string;
      toDate: string;
      allDay: boolean;
      startTime?: string | null;
      endTime?: string | null;
      reason?: string | null;
    }) => {
      const { error } = await supabase.from("instructor_leave_request").insert({
        instructor_id: input.instructorId,
        leave_type: input.leaveType,
        from_date: input.fromDate,
        to_date: input.toDate,
        all_day: input.allDay,
        start_time: input.allDay ? null : (input.startTime ?? null),
        end_time: input.allDay ? null : (input.endTime ?? null),
        reason: input.reason ?? null,
        status: "pending",
      });
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["leave_requests"] }),
  });
}

export function useCancelLeaveRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      const { error } = await supabase
        .from("instructor_leave_request")
        .update({ status: "cancelled" })
        .eq("id", id)
        .eq("status", "pending");
      if (error) throw error;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["leave_requests"] }),
  });
}

// ---------------------------------------------------------------------------
// Admin-facing hooks
// ---------------------------------------------------------------------------
const LEAVE_REQUEST_BATCH_SIZE = 20;

interface LeaveRequestsPage {
  rows: LeaveRequestWithInstructor[];
  hasMore: boolean;
  nextOffset: number;
}

const selectLeaveRequests = (data: { pages: LeaveRequestsPage[] }) => {
  const rows = new Map<string, LeaveRequestWithInstructor>();
  for (const page of data.pages) {
    for (const row of page.rows) rows.set(row.id, row);
  }
  return Array.from(rows.values());
};

export function useAllLeaveRequests(filters?: { status?: LeaveStatus }) {
  return useInfiniteQuery({
    queryKey: ["leave_requests", "all", filters?.status ?? "any"],
    // Opening the page or changing the filter starts with one small batch.
    gcTime: 0,
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }): Promise<LeaveRequestsPage> => {
      const { data, error } = await supabase
        .rpc("get_leave_requests_paginated", {
          p_status: filters?.status ?? "all",
          p_offset: pageParam,
          // One look-ahead row detects the end without an extra empty page.
          p_limit: LEAVE_REQUEST_BATCH_SIZE + 1,
        })
        .abortSignal(signal);
      if (error) throw error;
      const fetched = (data ?? []) as LeaveRequest[];
      const rows = fetched.slice(0, LEAVE_REQUEST_BATCH_SIZE);

      // Resolve instructor names/phones in one batch (no FK relationship typed).
      const ids = Array.from(new Set(rows.map((r) => r.instructor_id)));
      const nameById = new Map<
        string,
        { name: string | null; phone: string | null }
      >();
      if (ids.length) {
        const { data: instrs, error: instructorError } = await supabase
          .from("Instructor")
          .select("id_instructor, name, phone")
          .in("id_instructor", ids)
          .abortSignal(signal);
        if (instructorError) throw instructorError;
        for (const i of instrs ?? [])
          nameById.set(i.id_instructor, { name: i.name, phone: i.phone });
      }
      return {
        rows: rows.map((r) => ({
          ...r,
          instructorName: nameById.get(r.instructor_id)?.name ?? null,
          instructorPhone: nameById.get(r.instructor_id)?.phone ?? null,
        })),
        hasMore: fetched.length > LEAVE_REQUEST_BATCH_SIZE,
        nextOffset: pageParam + LEAVE_REQUEST_BATCH_SIZE,
      };
    },
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? lastPage.nextOffset : undefined,
    select: selectLeaveRequests,
  });
}

export function usePendingLeaveRequestCount() {
  return useQuery({
    queryKey: ["leave_requests", "pending_count"],
    queryFn: async ({ signal }) => {
      const { count, error } = await supabase
        .from("instructor_leave_request")
        .select("id", { count: "exact", head: true })
        .eq("status", "pending")
        .abortSignal(signal);
      if (error) throw error;
      return count ?? 0;
    },
  });
}

// A reviewed row may leave the active status filter; keep its dialog current.
export function useLeaveRequest(id: string | undefined) {
  return useQuery({
    queryKey: ["leave_requests", "detail", id],
    enabled: !!id,
    queryFn: async ({ signal }): Promise<LeaveRequest> => {
      const { data, error } = await supabase
        .from("instructor_leave_request")
        .select("*")
        .eq("id", id!)
        .abortSignal(signal)
        .single();
      if (error) throw error;
      return data as LeaveRequest;
    },
  });
}

// Approve / reject a leave request. Approving also writes the leave into the
// instructor's unavailability so the matrix + calendar reflect it immediately.
export function useReviewLeaveRequest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      request: LeaveRequest;
      action: "approve" | "reject";
      adminNote?: string;
      reviewerName?: string;
    }) => {
      const { request, action, adminNote, reviewerName } = input;
      const reviewed = {
        admin_note: adminNote ?? null,
        reviewed_by: reviewerName ?? null,
        reviewed_at: new Date().toISOString(),
      };

      if (action === "approve") {
        const { data: instr, error: e1 } = await supabase
          .from("Instructor")
          .select("unavailability")
          .eq("id_instructor", request.instructor_id)
          .single();
        if (e1) throw e1;
        const current = Array.isArray(instr?.unavailability)
          ? (instr!.unavailability as unknown[])
          : [];
        const next = [...current, buildUnavailabilityEntry(request)];
        const { error: e2 } = await supabase
          .from("Instructor")
          .update({ unavailability: next as unknown as Json })
          .eq("id_instructor", request.instructor_id);
        if (e2) throw e2;
        const { error: e3 } = await supabase
          .from("instructor_leave_request")
          .update({
            ...reviewed,
            status: "approved",
            unavailability_applied: true,
          })
          .eq("id", request.id);
        if (e3) throw e3;
      } else {
        const { error } = await supabase
          .from("instructor_leave_request")
          .update({ ...reviewed, status: "rejected" })
          .eq("id", request.id);
        if (error) throw error;
      }
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["leave_requests"] }),
  });
}

// Revoke an already-approved leave: remove its unavailability entry and cancel.
export function useRevokeLeave() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (request: LeaveRequest) => {
      if (request.unavailability_applied) {
        const { data: instr, error: e1 } = await supabase
          .from("Instructor")
          .select("unavailability")
          .eq("id_instructor", request.instructor_id)
          .single();
        if (e1) throw e1;
        const current = Array.isArray(instr?.unavailability)
          ? (instr!.unavailability as Array<Record<string, unknown>>)
          : [];
        const next = current.filter((u) => u?.leave_request_id !== request.id);
        const { error: e2 } = await supabase
          .from("Instructor")
          .update({ unavailability: next as unknown as Json })
          .eq("id_instructor", request.instructor_id);
        if (e2) throw e2;
      }
      const { error: e3 } = await supabase
        .from("instructor_leave_request")
        .update({ status: "cancelled", unavailability_applied: false })
        .eq("id", request.id);
      if (e3) throw e3;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["leave_requests"] }),
  });
}

// Booked lessons that fall inside a leave window (need a replacement).
export function useLeaveAffectedLessons(request: LeaveRequest | null) {
  return useQuery({
    queryKey: ["leave_affected", request?.id],
    enabled: !!request,
    queryFn: async (): Promise<AffectedLesson[]> => {
      const { data, error } = await supabase.rpc("get_leave_affected_classes", {
        p_leave_id: request!.id,
      });
      if (error) throw error;
      const rows = data as unknown as (ScheduleIdentity & {
        learner_id: string;
        Learner: {
          name: string | null;
          phone: string | null;
          area: string | null;
        };
        Lesson: { number: number | null };
      })[];
      return (rows ?? []).map((s) => {
        const learner = first<{
          name: string | null;
          phone: string | null;
          area: string | null;
        }>(s.Learner as never);
        const lesson = first<{ number: number | null }>(s.Lesson as never);
        return {
          scheduleId: s.id,
          expected: scheduleIdentity(s),
          date: s.date,
          startTime: s.start_time,
          endTime: s.end_time,
          status: s.status,
          learnerId: s.learner_id,
          learnerName: learner?.name ?? null,
          learnerPhone: learner?.phone ?? null,
          learnerArea: learner?.area ?? null,
          lessonNumber: lesson?.number ?? null,
        };
      });
    },
  });
}

// Ranked free instructors for a specific affected lesson (same-area first).
export function useReplacementCandidates(
  lesson: {
    scheduleId: number;
    date: string;
    startTime: string | null;
    endTime: string | null;
    learnerArea: string | null;
    onLeaveInstructorId: string;
  } | null,
) {
  return useQuery({
    queryKey: ["replacement_candidates", lesson?.scheduleId],
    enabled: !!lesson,
    queryFn: async (): Promise<ReplacementCandidate[]> => {
      const { data, error } = await supabase.rpc(
        "get_ops_replacement_context",
        { p_schedule_id: lesson!.scheduleId },
      );
      if (error) throw error;
      const context = (data as unknown as { context: ReallocationContext })
        .context;
      const matches = findExactSlotReplacements(context).candidates;
      if (!matches.length) return [];
      const phones = await supabase
        .from("Instructor")
        .select("id_instructor,phone")
        .in(
          "id_instructor",
          matches.map((c) => c.id),
        );
      if (phones.error) throw phones.error;
      return matches.map((c) => ({
        id: c.id,
        name: c.name,
        phone: phones.data.find((i) => i.id_instructor === c.id)?.phone ?? null,
        sameArea: true,
      }));
    },
  });
}

export function useReassignLesson() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      scheduleId: number;
      newInstructorId: string;
      expected: ScheduleIdentity;
      reason: ChangeReason;
    }) => {
      await applyScheduleChanges(
        [
          {
            id: input.scheduleId,
            instructor_id: input.newInstructorId,
            expected: input.expected,
          },
        ],
        input.reason,
        true,
      );
    },
    onSuccess: async () => {
      await Promise.all(
        schedulingQueryKeys.map((key) =>
          qc.invalidateQueries({ queryKey: [key] }),
        ),
      );
    },
  });
}
