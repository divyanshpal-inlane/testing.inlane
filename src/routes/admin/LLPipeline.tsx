import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { addDays, format } from "date-fns";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Clock,
  Download,
  Globe,
  Loader2,
  Plus,
  Search,
  Undo2,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";

import LLDocumentsReview from "@/components/admin/LLDocumentsReview";
import LLPipelineRTODataView from "@/components/admin/LLPipelineRTODataView";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/use-toast";
import {
  calcLLExpiryDate,
  calcLLMaturityDate,
  getLLAdvanceTargets,
  getLLFailureOptions,
  getLLRevertTargets,
  isLLExpiryStatus,
  isLLFailureStatus,
  isLLSegregationRouteCode,
  LL_FAILURE_STAGES,
  LL_PHASES,
  LL_SEGREGATION_ROUTES,
  LL_SERVICES,
  LL_STAGES,
  LLPhaseKey,
  llSegregationRouteChecklist,
  llSegregationRouteLabel,
  llStageLabel,
} from "@/constants/llPipeline";
import { useDebouncedValue } from "@/hooks/useDebouncedValue";
import { useCurrentAdmin } from "@/queries/adminPermissions";
import {
  fetchLLApplicationsForExport,
  LL_PIPELINE_PAGE_SIZE,
  LLApplication,
  llApplicationsToCSV,
  llDocumentUrl,
  LLPipelineFilters,
  normalizeLLPipelineFilters,
  useActiveLLApplication,
  useCreateLLApplication,
  useLLApplication,
  useLLApplicationsPage,
  useLLDocuments,
  useLLLearnerSearch,
  useLLPipelineEvents,
  useLLQueueCounts,
  useLLStageCounts,
  useRevertLLStatus,
  useUpdateLLFields,
  useUpdateLLStatus,
  useUploadLLCard,
} from "@/queries/llApplications";
import { downloadCSV } from "@/queries/lessonsDashboard";
import { useCurrentUser } from "@/queries/userManagement";
import { supabase } from "@/lib/supabaseClient";

interface StageFilterOption {
  key: string;
  label: string;
  phase: LLPhaseKey;
  isFailure: boolean;
}

const LL_BOARD_STAGE_FILTERS: StageFilterOption[] = (() => {
  const seen = new Set<string>();
  const stages: StageFilterOption[] = [];
  for (const stage of LL_STAGES) {
    if (!seen.has(stage.key)) {
      seen.add(stage.key);
      stages.push({
        key: stage.key,
        label: stage.label,
        phase: stage.phase,
        isFailure: isLLFailureStatus(stage.key),
      });
    }
    for (const failure of stage.failures ?? []) {
      if (seen.has(failure.key)) continue;
      seen.add(failure.key);
      stages.push({
        key: failure.key,
        label: failure.label,
        phase: stage.phase,
        isFailure: true,
      });
    }
  }
  return stages;
})();

const ROUTE_FILTER_OPTIONS: { value: string; label: string }[] = [
  { value: "unset", label: "Route not set" },
  ...LL_SEGREGATION_ROUTES.map((r) => ({
    value: r.code,
    label: `${r.code} — ${r.name}`,
  })),
];

function parseStagesFromSearchParams(params: URLSearchParams): string[] {
  const multi = params.get("stages");
  if (multi) {
    return multi
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const single = params.get("stage");
  if (single && single !== "all") return [single];
  return [];
}

function parseRoutesFromSearchParams(params: URLSearchParams): string[] {
  const multi = params.get("routes");
  if (multi) {
    return multi
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const single = params.get("route");
  if (single && single !== "all") return [single];
  return [];
}

function parsePhasesFromSearchParams(params: URLSearchParams): LLPhaseKey[] {
  const multi = params.get("phases");
  if (multi) {
    return multi
      .split(",")
      .map((s) => s.trim())
      .filter((p): p is LLPhaseKey =>
        LL_PHASES.some((phase) => phase.key === p),
      );
  }
  const q = params.get("queue");
  if (
    q &&
    q !== "all" &&
    q !== "escalations" &&
    LL_PHASES.some((phase) => phase.key === q)
  ) {
    return [q as LLPhaseKey];
  }
  return [];
}

function parseEscalationsFromSearchParams(params: URLSearchParams): boolean {
  if (params.get("escalations") === "1") return true;
  if (params.get("queue") === "escalations" && !params.get("phases")) {
    return true;
  }
  return false;
}

export default function LLPipeline() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { toast } = useToast();
  const { data: currentAdmin } = useCurrentAdmin();
  const { data: currentUser } = useCurrentUser();
  // Go-authenticated admins can have a session that `useCurrentUser()`'s
  // getUser() lookup cannot resolve. Prefer the Admin row, whose hook reads
  // the session directly, and fall back to a team-member User row.
  const actorName = currentAdmin?.name ?? currentUser?.name ?? null;
  const actorId = currentAdmin?.id ?? currentUser?.id ?? null;
  const actorPhone = currentAdmin?.phone ?? currentUser?.phone ?? null;

  const [selectedPhases, setSelectedPhases] = useState<LLPhaseKey[]>(() =>
    parsePhasesFromSearchParams(searchParams),
  );
  const [escalationsOnly, setEscalationsOnly] = useState(() =>
    parseEscalationsFromSearchParams(searchParams),
  );
  const [listPage, setListPage] = useState(1);
  const [selectedStages, setSelectedStages] = useState<string[]>(() =>
    parseStagesFromSearchParams(searchParams),
  );
  const [searchTerm, setSearchTerm] = useState(
    () => searchParams.get("q") ?? "",
  );
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    searchParams.get("id"),
  );
  const [dateField, setDateField] = useState<"created_at" | "updated_at">(() =>
    searchParams.get("dateField") === "created_at"
      ? "created_at"
      : "updated_at",
  );
  const [dateFrom, setDateFrom] = useState(
    () => searchParams.get("from") ?? "",
  );
  const [dateTo, setDateTo] = useState(() => searchParams.get("to") ?? "");
  const [selectedRoutes, setSelectedRoutes] = useState<string[]>(() =>
    parseRoutesFromSearchParams(searchParams),
  );
  const [isExporting, setIsExporting] = useState(false);
  const [viewMode, setViewMode] = useState<"pipeline" | "rto-data">("pipeline");

  const updateStatus = useUpdateLLStatus();
  const revertStatus = useRevertLLStatus();
  const updateFields = useUpdateLLFields();

  // Debounced search: each keystroke must not fire its own DB request.
  const debouncedSearch = useDebouncedValue(searchTerm, 300);
  const isSearchPending = searchTerm !== debouncedSearch;

  // Queue/search/route/date filters are applied in the DB (PostgREST WHERE),
  // never client-side. Tabs retain separate pages; filter changes reset them.
  const filters = useMemo<LLPipelineFilters>(
    () =>
      normalizeLLPipelineFilters({
        phases: selectedPhases,
        escalationsOnly,
        stages: selectedStages,
        search: debouncedSearch,
        routes: selectedRoutes,
        dateField,
        dateFrom,
        dateTo,
      }),
    [
      selectedPhases,
      escalationsOnly,
      selectedStages,
      debouncedSearch,
      selectedRoutes,
      dateField,
      dateFrom,
      dateTo,
    ],
  );

  const resetListPage = () => setListPage(1);

  const togglePhase = (phase: LLPhaseKey) => {
    setSelectedPhases((prev) =>
      prev.includes(phase) ? prev.filter((p) => p !== phase) : [...prev, phase],
    );
    resetListPage();
  };

  const toggleEscalations = () => {
    setEscalationsOnly((prev) => !prev);
    resetListPage();
  };

  const showAllPhases = () => {
    setSelectedPhases([]);
    setEscalationsOnly(false);
    resetListPage();
  };

  const toggleStage = (stageKey: string) => {
    setSelectedStages((prev) =>
      prev.includes(stageKey)
        ? prev.filter((k) => k !== stageKey)
        : [...prev, stageKey],
    );
    resetListPage();
  };

  const toggleRoute = (routeValue: string) => {
    setSelectedRoutes((prev) =>
      prev.includes(routeValue)
        ? prev.filter((r) => r !== routeValue)
        : [...prev, routeValue],
    );
    resetListPage();
  };

  const dateRangeInverted = !!dateFrom && !!dateTo && dateFrom > dateTo;

  const hasListFilters =
    selectedPhases.length > 0 ||
    escalationsOnly ||
    selectedStages.length > 0 ||
    selectedRoutes.length > 0 ||
    !!dateFrom ||
    !!dateTo ||
    !!searchTerm.trim();

  const clearAllListFilters = () => {
    showAllPhases();
    setSelectedStages([]);
    setSelectedRoutes([]);
    setDateFrom("");
    setDateTo("");
    setDateField("updated_at");
    setSearchTerm("");
  };

  useEffect(() => {
    const params = new URLSearchParams();
    if (selectedPhases.length > 0) {
      params.set("phases", selectedPhases.join(","));
    }
    if (escalationsOnly) params.set("escalations", "1");
    if (selectedStages.length > 0) {
      params.set("stages", selectedStages.join(","));
    }
    if (selectedRoutes.length > 0) {
      params.set("routes", selectedRoutes.join(","));
    }
    if (dateField !== "updated_at") params.set("dateField", dateField);
    if (dateFrom) params.set("from", dateFrom);
    if (dateTo) params.set("to", dateTo);
    const q = searchTerm.trim();
    if (q) params.set("q", q);
    if (selectedId) params.set("id", selectedId);
    const next = params.toString();
    if (next !== searchParams.toString()) {
      setSearchParams(params, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-way sync to URL
  }, [
    selectedPhases,
    escalationsOnly,
    selectedStages,
    selectedRoutes,
    dateField,
    dateFrom,
    dateTo,
    searchTerm,
    selectedId,
    setSearchParams,
  ]);

  // While typing, don't request page 1 with the OLD search term. Fetch once
  // the debounce settles, using the new search and already-reset page.
  const pipeline = useLLApplicationsPage(filters, listPage, !isSearchPending);
  const applications = pipeline.data?.data ?? [];
  const totalRecords = pipeline.data?.total ?? 0;
  const handleExport = async () => {
    if (isExporting || isSearchPending || pipeline.isFetching) return;

    setIsExporting(true);
    try {
      const exported = await fetchLLApplicationsForExport(filters);
      if (exported.length === 0) {
        toast({ title: "No applications to export" });
        return;
      }

      const filename = `ll_dl_pipeline_${format(new Date(), "yyyy-MM-dd")}.csv`;
      downloadCSV(filename, llApplicationsToCSV(exported));
      toast({
        title: "Export complete",
        description: `Exported ${exported.length} applications.`,
      });
    } catch (error) {
      toast({
        title: "Export failed",
        description:
          error instanceof Error
            ? error.message
            : "Could not export pipeline applications.",
        variant: "destructive",
      });
    } finally {
      setIsExporting(false);
    }
  };
  const totalPages = Math.max(
    1,
    Math.ceil(totalRecords / LL_PIPELINE_PAGE_SIZE),
  );
  const { data: queueCountsData } = useLLQueueCounts();
  const queueCounts: Record<string, number> = queueCountsData ?? {};
  const { data: stageCountsData, isLoading: stageCountsLoading } =
    useLLStageCounts(selectedPhases, escalationsOnly);
  const stageCounts = stageCountsData ?? {};
  const handleExcelExport = async (escalationsOnly = false) => {
    if (isExporting) return;
    setIsExporting(true);
    try {
      const { default: ExcelJS } = await import("exceljs");
      const exportFilters = escalationsOnly
        ? { ...filters, phases: [], escalationsOnly: true, stages: [], routes: [], search: "", dateFrom: "", dateTo: "" }
        : filters;
      const rows = await fetchLLApplicationsForExport(exportFilters);
      if (!rows.length) {
        toast({ title: "No applications to export" });
        return;
      }
      const workbook = new ExcelJS.Workbook();
      const sheet = workbook.addWorksheet(escalationsOnly ? "Escalations" : "LL-DL Pipeline");
      const headers = ["Application ID", "Learner ID", "Learner Name", "Phone", "Email", "Area", "Current Stage", "Current Phase", "Stage Entered At", "Services", "LL Type", "Route", "Escalated", "Escalation Reason", "Application Number", "Application Date", "Scrutiny Approved Date", "Scrutiny Expiry Date", "LL Number", "LL Issue Date", "LL Expiry Date", "LL Maturity Date", "DL Application Number", "DL Application Date", "DL Preferred Date", "DL Preferred RTO", "DL Test Date", "DL Test Time", "DL Test RTO", "DL Test RTO Address", "DL Number", "DL Expiry Date", "DL Dispatch ETA", "DL Tracking Reference", "Rejection Reason", "Created At", "Last Updated At"];
      sheet.addRow(headers);
      sheet.getRow(1).font = { bold: true };
      for (const a of rows) sheet.addRow([
        a.id, a.learner_id, a.Learner?.name, a.Learner?.phone, a.Learner?.email, a.Learner?.area,
        llStageLabel(a.status), LL_PHASES.find((p) => p.key === (LL_STAGES.find((s) => s.key === a.status)?.phase))?.label,
        a.status_changed_at, a.services?.join("; "), a.ll_type, llSegregationRouteLabel(a.batch_code),
        a.escalated ? "Yes" : "No", a.escalation_reason, a.application_number, a.application_date,
        a.scrutiny_approved_date, a.scrutiny_expiry_date, a.ll_number, a.ll_issue_date, a.ll_expiry_date,
        a.ll_matures_at, a.dl_application_number, a.dl_application_date, a.dl_preferred_date,
        a.dl_preferred_rto, a.dl_test_date, a.dl_test_time, a.dl_test_rto, a.dl_test_rto_address,
        a.dl_number, a.dl_expiry_date, a.dl_dispatch_eta, a.dl_tracking_ref, a.rejection_reason,
        a.created_at, a.updated_at,
      ]);
      sheet.views = [{ state: "frozen", ySplit: 1 }];
      sheet.columns.forEach((column) => { column.width = 20; });
      const buffer = await workbook.xlsx.writeBuffer();
      const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${escalationsOnly ? "ll_dl_escalations" : "ll_dl_pipeline"}_${format(new Date(), "yyyy-MM-dd")}.xlsx`;
      link.click();
      URL.revokeObjectURL(url);
      toast({ title: "Excel export complete", description: `Exported ${rows.length} applications.` });
    } catch (error) {
      toast({ title: "Export failed", description: error instanceof Error ? error.message : "Could not create Excel export.", variant: "destructive" });
    } finally {
      setIsExporting(false);
    }
  };
  const visibleStageFilters = useMemo(() => {
    if (selectedPhases.length === 0) {
      return LL_BOARD_STAGE_FILTERS;
    }
    return LL_BOARD_STAGE_FILTERS.filter((stage) =>
      selectedPhases.includes(stage.phase as LLPhaseKey),
    );
  }, [selectedPhases]);

  const visibleStageKeys = useMemo(
    () => new Set(visibleStageFilters.map((s) => s.key)),
    [visibleStageFilters],
  );

  useEffect(() => {
    setSelectedStages((prev) => {
      const next = prev.filter((key) => visibleStageKeys.has(key));
      return next.length === prev.length ? prev : next;
    });
  }, [visibleStageKeys]);

  const selectAllVisibleStages = () => {
    setSelectedStages(visibleStageFilters.map((s) => s.key));
    resetListPage();
  };

  const clearStageFilter = () => {
    setSelectedStages([]);
    resetListPage();
  };

  const phaseScopeLabel = useMemo(() => {
    if (escalationsOnly && selectedPhases.length === 0) {
      return "escalations";
    }
    if (selectedPhases.length === 0) {
      return "all phases";
    }
    if (selectedPhases.length === 1) {
      return LL_PHASES.find((p) => p.key === selectedPhases[0])?.label ?? "";
    }
    return `${selectedPhases.length} phases`;
  }, [selectedPhases, escalationsOnly]);

  const pageApplication = applications.find((a) => a.id === selectedId);
  const { data: selectedApplication } = useLLApplication(
    selectedId,
    pageApplication,
  );
  const selected = pageApplication ?? selectedApplication ?? null;
  const selectedHiddenFromList = !!selectedId && !!selected && !pageApplication;

  // A status change/deletion may remove the last row of the last page.
  useEffect(() => {
    if (pipeline.data && !isSearchPending && listPage > totalPages) {
      setListPage(totalPages);
    }
  }, [pipeline.data, isSearchPending, listPage, totalPages]);

  return (
    <div
      className="flex min-h-screen flex-col bg-white p-4"
      style={{
        backgroundImage: 'url("/assets/bg_pattern.svg")',
        backgroundRepeat: "repeat",
        backgroundSize: "cover",
      }}
    >
      <div className="border-b bg-white px-4 py-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => navigate("/admin")}
              className="h-10 w-10"
            >
              <ArrowLeft className="h-5 w-5" />
            </Button>
            <h1 className="text-2xl font-bold">LL → DL Pipeline</h1>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={handleExport}
              disabled={
                isExporting ||
                pipeline.isFetching ||
                isSearchPending ||
                totalRecords === 0
              }
            >
              {isExporting ? (
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
              ) : (
                <Download className="mr-1 h-4 w-4" />
              )}
              {isExporting ? "Exporting…" : "Export CSV"}
            </Button>
            <Button variant="outline" size="sm" disabled={isExporting} onClick={() => handleExcelExport(false)}>
              Export Excel
            </Button>
            <Button variant="outline" size="sm" disabled={isExporting} onClick={() => handleExcelExport(true)}>
              Export Escalations
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate("/admin/dl-test-slots")}
            >
              DL test dates
            </Button>
            <Button variant="outline" size="sm" onClick={() => navigate("/admin/ll-pipeline-operations")}>
              Operations
            </Button>
            <NewApplicationButton
              actorName={actorName}
              actorId={actorId}
              actorPhone={actorPhone}
              onOpenApplication={(application) => {
                // Open an existing journey without inserting it into an
                // unrelated page or changing the database's list ordering.
                queryClient.setQueryData(
                  ["ll-applications", "detail", application.id],
                  application,
                );
                showAllPhases();
                setSelectedStages([]);
                setSelectedRoutes([]);
                setDateFrom("");
                setDateTo("");
                setDateField("updated_at");
                setSearchTerm("");
                setSelectedId(application.id);
              }}
            />
          </div>
        </div>
      </div>

      <div
        className="flex gap-1 border-b bg-white px-4 py-2"
        role="tablist"
        aria-label="LL to DL pipeline views"
      >
        <Button
          type="button"
          role="tab"
          aria-selected={viewMode === "pipeline"}
          variant={viewMode === "pipeline" ? "default" : "ghost"}
          size="sm"
          onClick={() => setViewMode("pipeline")}
        >
          Pipeline
        </Button>
        <Button
          type="button"
          role="tab"
          aria-selected={viewMode === "rto-data"}
          variant={viewMode === "rto-data" ? "default" : "ghost"}
          size="sm"
          onClick={() => setViewMode("rto-data")}
        >
          RTO Data
        </Button>
      </div>

      {/* Phase queue (multi-select) */}
      <div className="flex flex-wrap gap-1 border-b bg-white px-4 py-2">
        <button
          type="button"
          onClick={() => {
            showAllPhases();
            setSelectedId(null);
          }}
          className={`rounded-full px-3 py-1 text-xs font-medium transition ${
            selectedPhases.length === 0 && !escalationsOnly
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground hover:bg-muted/70"
          }`}
          aria-pressed={selectedPhases.length === 0 && !escalationsOnly}
        >
          All {queueCounts.all ?? 0}
        </button>
        {LL_PHASES.map((p) => {
          const active = selectedPhases.includes(p.key);
          return (
            <button
              key={p.key}
              type="button"
              onClick={() => togglePhase(p.key)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                active
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-muted-foreground hover:bg-muted/70"
              }`}
              aria-pressed={active}
            >
              {p.label} {queueCounts[p.key] ?? 0}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => {
            toggleEscalations();
            setSelectedId(null);
          }}
          className={`rounded-full px-3 py-1 text-xs font-medium transition ${
            escalationsOnly
              ? "bg-red-600 text-white"
              : "bg-muted text-muted-foreground hover:bg-muted/70"
          }`}
          aria-pressed={escalationsOnly}
        >
          ⚠ Escalations {queueCounts.escalations ?? 0}
        </button>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="h-7 gap-1 px-2 text-xs font-normal"
              >
                Routes
                {selectedRoutes.length > 0 && (
                  <Badge
                    variant="secondary"
                    className="h-4 px-1 text-[10px] tabular-nums"
                  >
                    {selectedRoutes.length}
                  </Badge>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-56 p-2">
              <p className="mb-2 text-[11px] font-medium text-muted-foreground">
                Segregation routes (multi-select)
              </p>
              <div className="max-h-48 space-y-1 overflow-y-auto">
                {ROUTE_FILTER_OPTIONS.map((opt) => (
                  <label
                    key={opt.value}
                    className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-xs hover:bg-muted"
                  >
                    <Checkbox
                      checked={selectedRoutes.includes(opt.value)}
                      onCheckedChange={() => toggleRoute(opt.value)}
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>
              {selectedRoutes.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-2 h-7 w-full text-xs"
                  onClick={() => {
                    setSelectedRoutes([]);
                    resetListPage();
                  }}
                >
                  Clear routes
                </Button>
              )}
            </PopoverContent>
          </Popover>
          <Select
            value={dateField}
            onValueChange={(v) => {
              setDateField(v as "created_at" | "updated_at");
              resetListPage();
            }}
          >
            <SelectTrigger className="h-7 w-28 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="updated_at">Updated</SelectItem>
              <SelectItem value="created_at">Created</SelectItem>
            </SelectContent>
          </Select>
          <Input
            type="date"
            className="h-7 w-32 text-xs"
            value={dateFrom}
            onChange={(e) => {
              setDateFrom(e.target.value);
              resetListPage();
            }}
          />
          <span className="text-xs text-gray-400">–</span>
          <Input
            type="date"
            className="h-7 w-32 text-xs"
            value={dateTo}
            onChange={(e) => {
              setDateTo(e.target.value);
              resetListPage();
            }}
          />
          {(dateFrom || dateTo || dateRangeInverted) && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setDateFrom("");
                setDateTo("");
                resetListPage();
              }}
            >
              Clear dates
            </Button>
          )}
          {hasListFilters && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => {
                clearAllListFilters();
                setSelectedId(null);
              }}
            >
              Clear all
            </Button>
          )}
        </div>
      </div>

      {/* Board-stage counts and multi-select stage filter */}
      <div className="border-b bg-slate-50 px-4 py-2.5">
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-slate-600">
            Stage filter
          </span>
          <Badge variant="outline" className="bg-white text-[10px]">
            Multi-select
          </Badge>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="h-6 gap-1 px-2 text-[11px] font-normal"
              >
                Pick stages
                {selectedStages.length > 0 && (
                  <Badge
                    variant="secondary"
                    className="h-4 px-1 text-[10px] tabular-nums"
                  >
                    {selectedStages.length}
                  </Badge>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-72 p-2">
              <p className="mb-2 text-[11px] font-medium text-muted-foreground">
                Filter list by status (OR across selected stages)
              </p>
              <div className="max-h-56 space-y-1 overflow-y-auto">
                {visibleStageFilters.map((stage) => (
                  <label
                    key={stage.key}
                    className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-xs hover:bg-muted"
                  >
                    <Checkbox
                      checked={selectedStages.includes(stage.key)}
                      onCheckedChange={() => toggleStage(stage.key)}
                    />
                    <span className={stage.isFailure ? "text-red-700" : ""}>
                      {stage.label}
                    </span>
                    <span className="ml-auto tabular-nums text-muted-foreground">
                      {stageCountsLoading ? "…" : (stageCounts[stage.key] ?? 0)}
                    </span>
                  </label>
                ))}
              </div>
              <div className="mt-2 flex gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 flex-1 text-xs"
                  onClick={selectAllVisibleStages}
                >
                  All visible
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 flex-1 text-xs"
                  onClick={clearStageFilter}
                  disabled={selectedStages.length === 0}
                >
                  Clear
                </Button>
              </div>
            </PopoverContent>
          </Popover>
          <Badge variant="outline" className="bg-white text-[10px]">
            {visibleStageFilters.length} in scope
          </Badge>
          <span className="text-xs text-slate-500">
            {pipeline.data && !isSearchPending ? totalRecords : "…"}{" "}
            applications · {phaseScopeLabel}
            {selectedStages.length > 0 && (
              <span className="ml-1 font-medium text-slate-700">
                · {selectedStages.length} stage
                {selectedStages.length === 1 ? "" : "s"} filtering
              </span>
            )}
          </span>
          {selectedStages.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-6 px-2 text-xs"
              onClick={clearStageFilter}
            >
              Clear stage filter
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={clearStageFilter}
            className={`rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              selectedStages.length === 0
                ? "border-primary bg-primary text-primary-foreground"
                : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-100"
            }`}
            aria-pressed={selectedStages.length === 0}
          >
            All stages
          </button>
          {visibleStageFilters.map((stage) => {
            const active = selectedStages.includes(stage.key);
            return (
              <button
                key={stage.key}
                type="button"
                onClick={() => toggleStage(stage.key)}
                className={`rounded-md border px-2 py-1 text-left text-[11px] transition ${
                  active
                    ? stage.isFailure
                      ? "border-red-600 bg-red-600 text-white"
                      : "border-primary bg-primary text-primary-foreground"
                    : stage.isFailure
                      ? "border-red-200 bg-red-50 text-red-700 hover:bg-red-100"
                      : "border-slate-200 bg-white text-slate-700 hover:border-slate-300 hover:bg-slate-100"
                }`}
                aria-pressed={active}
              >
                <span>{stage.label}</span>
                <span
                  className={`ml-1 font-semibold ${
                    active ? "text-current" : "text-slate-900"
                  }`}
                >
                  {stageCountsLoading ? "…" : (stageCounts[stage.key] ?? 0)}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {viewMode === "rto-data" && (
        <div className="flex flex-1 flex-col p-4">
          <LLPipelineRTODataView
            applications={applications}
            loading={pipeline.isLoading || isSearchPending}
            errorMessage={pipeline.isError ? pipeline.error.message : undefined}
            searchTerm={searchTerm}
            onSearchChange={(value) => {
              setSearchTerm(value);
              resetListPage();
            }}
            onOpenApplication={(applicationId) => {
              setSelectedId(applicationId);
              setViewMode("pipeline");
            }}
            page={listPage}
            totalPages={totalPages}
            totalRecords={totalRecords}
            onPageChange={setListPage}
            pagingDisabled={
              pipeline.isFetching || pipeline.isError || isSearchPending
            }
          />
        </div>
      )}
      <div
        className={`${
          viewMode === "pipeline" ? "grid" : "hidden"
        } flex-1 grid-cols-1 gap-2 p-4 md:grid-cols-3`}
      >
        {/* Application list */}
        <Card className="md:col-span-1">
          <CardHeader className="p-3 pb-2">
            <CardTitle className="text-sm">
              Applications
              {pipeline.data ? (
                <span className="ml-1 font-normal text-gray-500">
                  · {totalRecords}
                </span>
              ) : null}
            </CardTitle>
            <div className="relative mt-1">
              <Search className="absolute left-2 top-2 h-4 w-4 text-gray-500" />
              <Input
                placeholder="Search name, phone, LL/DL no., stage…"
                className="h-8 pl-8 pr-8 text-sm"
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  resetListPage();
                }}
              />
              {searchTerm.trim() && (
                <button
                  type="button"
                  className="absolute right-2 top-2 text-gray-400 hover:text-gray-600"
                  aria-label="Clear search"
                  onClick={() => {
                    setSearchTerm("");
                    resetListPage();
                  }}
                >
                  <XCircle className="h-4 w-4" />
                </button>
              )}
            </div>
            {selectedHiddenFromList && (
              <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1 text-[11px] text-amber-900">
                Selected case is hidden by filters.{" "}
                <button
                  type="button"
                  className="font-medium underline"
                  onClick={clearAllListFilters}
                >
                  Reset filters
                </button>
              </p>
            )}
          </CardHeader>
          <CardContent className="p-3 pt-0">
            <ScrollArea className="h-[calc(100vh-300px)]">
              {pipeline.isLoading || isSearchPending ? (
                <div className="py-10 text-center text-sm text-gray-500">
                  Loading…
                </div>
              ) : pipeline.isError ? (
                <div className="py-10 text-center text-sm text-red-500">
                  <p>{pipeline.error.message}</p>
                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={() => void pipeline.refetch()}
                    disabled={pipeline.isFetching}
                  >
                    Retry
                  </Button>
                </div>
              ) : applications.length === 0 ? (
                <div className="space-y-2 py-10 text-center text-sm text-gray-500">
                  <p>No applications match these filters.</p>
                  {hasListFilters && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        clearAllListFilters();
                        setSelectedId(null);
                      }}
                    >
                      Clear all filters
                    </Button>
                  )}
                </div>
              ) : (
                applications.map((a) => (
                  <button
                    key={a.id}
                    onClick={() => setSelectedId(a.id)}
                    className={`mb-2 block w-full rounded-md border p-2 text-left transition hover:bg-gray-50 ${
                      selectedId === a.id
                        ? "border-indigo-500 bg-indigo-50"
                        : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-sm font-medium">
                        {a.Learner?.name ?? "Unknown learner"}
                      </span>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {a.acquired_via_funnel && (
                          <Badge className="gap-1 border-sky-200 bg-sky-50 px-1.5 py-0 text-[10px] font-medium leading-4 text-sky-700 hover:bg-sky-50">
                            <Globe className="h-2.5 w-2.5" />
                            Website
                          </Badge>
                        )}
                        {(a.escalated || isLLFailureStatus(a.status)) && (
                          <AlertTriangle className="h-4 w-4 text-red-500" />
                        )}
                      </div>
                    </div>
                    <div className="text-xs text-gray-500">
                      {a.Learner?.phone}
                      {a.batch_code ? (
                        <span className="ml-1 text-gray-400">
                          · {llSegregationRouteLabel(a.batch_code)}
                        </span>
                      ) : null}
                    </div>
                    <StatusBadge status={a.status} />
                  </button>
                ))
              )}
            </ScrollArea>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setListPage((p) => Math.max(1, p - 1))}
                disabled={
                  listPage <= 1 || pipeline.isFetching || isSearchPending
                }
              >
                Previous
              </Button>
              <div
                className="text-center text-xs text-gray-500"
                aria-live="polite"
              >
                <div>
                  Page {listPage}
                  {pipeline.data && !isSearchPending && ` of ${totalPages}`}
                </div>
                <div>
                  {pipeline.data && !isSearchPending
                    ? `${totalRecords} records`
                    : "Loading…"}
                </div>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setListPage((p) => Math.min(totalPages, p + 1))}
                disabled={
                  !pipeline.data ||
                  listPage >= totalPages ||
                  pipeline.isFetching ||
                  pipeline.isError ||
                  isSearchPending
                }
              >
                Next
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Detail panel */}
        <div className="md:col-span-2">
          {selected ? (
            <ApplicationDetail
              application={selected}
              actorName={actorName}
              actorId={actorId}
              actorPhone={actorPhone}
              onTransition={(toStatus, note, extraFields) =>
                updateStatus.mutate(
                  {
                    application: selected,
                    toStatus,
                    note,
                    actorName,
                    actorId,
                    actorPhone,
                    extraFields,
                  },
                  {
                    onSuccess: () =>
                      toast({
                        title: "Status updated",
                        description: `${selected.Learner?.name ?? "Application"} → ${llStageLabel(toStatus)}`,
                      }),
                    onError: (e: Error) =>
                      toast({
                        title: "Error",
                        description: e.message,
                        variant: "destructive",
                      }),
                  },
                )
              }
              onRevert={(toStatus, reason) =>
                revertStatus.mutate(
                  {
                    application: selected,
                    toStatus,
                    reason,
                    actorName,
                    actorId,
                    actorPhone,
                  },
                  {
                    onSuccess: () =>
                      toast({
                        title: "Stage reverted",
                        description: `${selected.Learner?.name ?? "Application"} → ${llStageLabel(toStatus)}`,
                      }),
                    onError: (e: Error) =>
                      toast({
                        title: "Revert failed",
                        description: e.message,
                        variant: "destructive",
                      }),
                  },
                )
              }
              onSaveFields={(fields) =>
                updateFields.mutate(
                  {
                    application: selected,
                    fields,
                    actorName,
                    actorId,
                    actorPhone,
                  },
                  {
                    onSuccess: () => toast({ title: "Details saved" }),
                    onError: (e: Error) =>
                      toast({
                        title: "Error",
                        description: e.message,
                        variant: "destructive",
                      }),
                  },
                )
              }
              isBusy={
                updateStatus.isPending ||
                revertStatus.isPending ||
                updateFields.isPending
              }
            />
          ) : (
            <Card className="h-full border-dashed">
              <CardContent className="flex h-full items-center justify-center py-20 text-gray-400">
                Select an application to see its journey, update its status, and
                enter RTO details.
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}

function LLPaymentHistory({ applicationId, learnerId }: { applicationId: string; learnerId: string }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [drafts, setDrafts] = useState<Record<string, { agent_name: string; package_label: string }>>({});
  const [entry, setEntry] = useState({ amount: "", payment_date: "", reference: "", package_label: "", agent_name: "", payment_origin: "rto_fee", payment_status: "pending" });
  const { data: payments = [], isLoading } = useQuery({
    queryKey: ["ll-payment-history", learnerId],
    queryFn: async () => {
      const { data, error } = await (supabase as any)
        .from("payment")
        .select("id, amount, total_amount, status, payment_type, created_at, gateway_reference, installment_type, installment1_amount, installment2_amount, agent_name, package_label, payment_origin")
        .eq("learner_id", learnerId)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });
  const save = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await (supabase as any).from("payment").update(drafts[id]).eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["ll-payment-history", learnerId] });
      toast({ title: "Payment details saved" });
    },
    onError: (error: Error) => toast({ title: "Could not save payment details", description: error.message, variant: "destructive" }),
  });
  const manualPayments = useQuery({
    queryKey: ["ll-payment-records", applicationId],
    queryFn: async () => {
      const { data, error } = await (supabase as any).from("ll_payment_records").select("*").eq("application_id", applicationId).order("created_at", { ascending: false });
      if (error) throw error;
      return data ?? [];
    },
  });
  const createPayment = useMutation({
    mutationFn: async () => {
      const { error } = await (supabase as any).from("ll_payment_records").insert({
        application_id: applicationId,
        learner_id: learnerId,
        amount: Number(entry.amount || 0),
        payment_date: entry.payment_date ? new Date(entry.payment_date).toISOString() : null,
        transaction_details: entry.reference ? { reference: entry.reference } : {},
        package_label: entry.package_label || null,
        agent_name: entry.agent_name || null,
        payment_origin: entry.payment_origin,
        payment_status: entry.payment_status,
      });
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["ll-payment-records", applicationId] });
      setEntry({ amount: "", payment_date: "", reference: "", package_label: "", agent_name: "", payment_origin: "rto_fee", payment_status: "pending" });
      toast({ title: "Payment record added" });
    },
    onError: (error: Error) => toast({ title: "Could not add payment", description: error.message, variant: "destructive" }),
  });
  const updateManualPayment = useMutation({
    mutationFn: async ({ id, payment_status }: { id: string; payment_status: string }) => {
      const { error } = await (supabase as any).from("ll_payment_records").update({ payment_status, updated_at: new Date().toISOString() }).eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["ll-payment-records", applicationId] }),
    onError: (error: Error) => toast({ title: "Could not update payment status", description: error.message, variant: "destructive" }),
  });

  return (
    <div className="rounded-md border p-3">
      <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">Payment profile</div>
      {isLoading ? <p className="text-sm text-gray-500">Loading payments…</p> : payments.length === 0 ? <p className="text-sm text-gray-500">No payment records linked to this learner.</p> : (
        <div className="space-y-3">
          {payments.map((payment: any) => {
            const draft = drafts[payment.id] ?? { agent_name: payment.agent_name ?? "", package_label: payment.package_label ?? "" };
            return <div key={payment.id} className="rounded border p-2 text-sm">
              <div className="grid gap-1 sm:grid-cols-3">
                <span>Amount: ₹{Number(payment.amount ?? 0).toLocaleString("en-IN")}{payment.total_amount ? ` / ₹${Number(payment.total_amount).toLocaleString("en-IN")} total` : ""}</span>
                <span>Status: {payment.status} · {payment.payment_type}</span>
                <span>Date: {format(new Date(payment.created_at), "dd MMM yyyy, HH:mm")}</span>
                <span className="sm:col-span-3">Transaction: {payment.gateway_reference || "Not recorded"}{payment.installment_type ? ` · ${payment.installment_type}` : ""}</span>
              </div>
              <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]">
                <Input className="h-8 text-sm" placeholder="Package/course" value={draft.package_label} onChange={(e) => setDrafts((v) => ({ ...v, [payment.id]: { ...draft, package_label: e.target.value } }))} />
                <Input className="h-8 text-sm" placeholder="Agent name" value={draft.agent_name} onChange={(e) => setDrafts((v) => ({ ...v, [payment.id]: { ...draft, agent_name: e.target.value } }))} />
                <Button size="sm" variant="outline" disabled={save.isPending || !drafts[payment.id]} onClick={() => save.mutate(payment.id)}>Save metadata</Button>
              </div>
            </div>;
          })}
        </div>
      )}
      <div className="mt-4 rounded border bg-gray-50 p-3">
        <div className="mb-2 text-sm font-medium">Record a course or RTO payment</div>
        <div className="grid gap-2 sm:grid-cols-3">
          <Input type="number" min="0" placeholder="Amount (₹)" value={entry.amount} onChange={(e) => setEntry({ ...entry, amount: e.target.value })} />
          <Input type="datetime-local" aria-label="Payment date" value={entry.payment_date} onChange={(e) => setEntry({ ...entry, payment_date: e.target.value })} />
          <Input placeholder="Transaction reference" value={entry.reference} onChange={(e) => setEntry({ ...entry, reference: e.target.value })} />
          <Input placeholder="Package / course" value={entry.package_label} onChange={(e) => setEntry({ ...entry, package_label: e.target.value })} />
          <Input placeholder="Agent name" value={entry.agent_name} onChange={(e) => setEntry({ ...entry, agent_name: e.target.value })} />
          <div className="flex gap-2">
            <select className="min-w-0 flex-1 rounded-md border bg-background px-2 text-sm" value={entry.payment_origin} onChange={(e) => setEntry({ ...entry, payment_origin: e.target.value })}><option value="course">Course</option><option value="rto_fee">RTO fee</option><option value="other">Other</option></select>
            <select className="min-w-0 flex-1 rounded-md border bg-background px-2 text-sm" value={entry.payment_status} onChange={(e) => setEntry({ ...entry, payment_status: e.target.value })}><option value="received">Received</option><option value="pending">Pending</option><option value="failed">Failed</option><option value="refunded">Refunded</option></select>
          </div>
        </div>
        <Button className="mt-2" size="sm" disabled={createPayment.isPending || !entry.amount} onClick={() => createPayment.mutate()}>Add payment record</Button>
      </div>
      {manualPayments.data?.length > 0 && <div className="mt-3 space-y-2">{manualPayments.data.map((p: any) => <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-2 text-sm"><span><b>₹{Number(p.amount).toLocaleString("en-IN")}</b> · {p.payment_origin} · {p.payment_date ? format(new Date(p.payment_date), "dd MMM yyyy") : "Date not recorded"}<span className="block text-xs text-muted-foreground">{p.package_label ?? "No package"} · Agent: {p.agent_name ?? "Not recorded"} · Ref: {p.transaction_details?.reference ?? "Not recorded"}</span></span><select aria-label="Payment status" className="rounded-md border bg-background px-2 py-1" value={p.payment_status} disabled={updateManualPayment.isPending} onChange={(e) => updateManualPayment.mutate({ id: p.id, payment_status: e.target.value })}><option value="received">Received</option><option value="pending">Pending</option><option value="failed">Failed</option><option value="refunded">Refunded</option></select></div>)}</div>}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const failure = isLLFailureStatus(status);
  const done = status === "dl_delivered";
  return (
    <Badge
      variant="outline"
      className={`mt-1 text-[10px] ${
        failure
          ? "border-red-300 bg-red-50 text-red-700"
          : done
            ? "border-green-300 bg-green-50 text-green-700"
            : "border-blue-200 bg-blue-50 text-blue-700"
      }`}
    >
      {llStageLabel(status)}
    </Badge>
  );
}

function ApplicationDetail({
  application,
  actorName,
  actorId,
  actorPhone,
  onTransition,
  onRevert,
  onSaveFields,
  isBusy,
}: {
  application: LLApplication;
  actorName: string | null;
  actorId: string | null;
  actorPhone: string | null;
  onTransition: (
    toStatus: string,
    note?: string,
    extraFields?: Partial<LLApplication>,
  ) => void;
  onRevert: (toStatus: string, reason: string) => void;
  onSaveFields: (fields: Partial<LLApplication>) => void;
  isBusy: boolean;
}) {
  const failure = LL_FAILURE_STAGES[application.status];
  const { data: events } = useLLPipelineEvents(application.id);
  const [note, setNote] = useState("");
  const [revertTarget, setRevertTarget] = useState<string>("");
  const [revertReason, setRevertReason] = useState("");
  const [revertOpen, setRevertOpen] = useState(false);

  const revertTargets = useMemo(
    () => getLLRevertTargets(application.status, application.batch_code),
    [application.status, application.batch_code],
  );

  // Editable Ops fields (draft state, saved together)
  const [draft, setDraft] = useState<Partial<LLApplication>>({});
  // Drop local edits when the server row moves (advance / revert / external update).
  useEffect(() => {
    setDraft({});
  }, [application.id, application.status, application.updated_at]);
  const value = (k: keyof LLApplication) =>
    (draft[k] ?? application[k] ?? "") as string;
  const setValue = (k: keyof LLApplication, v: string | null) =>
    setDraft((p) => ({ ...p, [k]: v === "" ? null : v }));

  /** Issue date drives Valid Till (+6mo −1d) and Maturity (+1mo). */
  const setLLIssueDate = (raw: string) => {
    if (!raw) {
      setDraft((p) => ({
        ...p,
        ll_issue_date: null,
        ll_expiry_date: null,
        ll_matures_at: null,
      }));
      return;
    }
    setDraft((p) => ({
      ...p,
      ll_issue_date: raw,
      ll_expiry_date: calcLLExpiryDate(raw),
      ll_matures_at: calcLLMaturityDate(raw),
    }));
  };

  const issueDate = value("ll_issue_date");
  const derivedExpiry = issueDate ? calcLLExpiryDate(issueDate) : "";
  const derivedMaturity = issueDate ? calcLLMaturityDate(issueDate) : "";

  const services: string[] = Array.isArray(draft.services)
    ? (draft.services as string[])
    : (application.services ?? []);

  const effectiveBatchCode =
    (draft.batch_code as string | null | undefined) ?? application.batch_code;
  const advanceTargets = getLLAdvanceTargets(
    application.status,
    effectiveBatchCode,
  );
  const failureOptions = getLLFailureOptions(
    application.status,
    effectiveBatchCode,
    {
      ll_test_passed_achieved: application.ll_test_passed_achieved ?? false,
      dl_test_passed_achieved: application.dl_test_passed_achieved ?? false,
    },
  );
  const needsRouteToAdvance =
    application.status === "application_ready" &&
    !isLLSegregationRouteCode(effectiveBatchCode);

  return (
    <div className="space-y-2">
      <Card>
        <CardHeader className="p-3">
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2 text-base">
              {application.Learner?.name}{" "}
              <span className="text-sm font-normal text-gray-500">
                {application.Learner?.phone} · {application.Learner?.area}
              </span>
              {application.acquired_via_funnel && (
                <Badge className="gap-1 border-sky-200 bg-sky-50 px-1.5 py-0 text-[10px] font-medium leading-4 text-sky-700 hover:bg-sky-50">
                  <Globe className="h-2.5 w-2.5" />
                  Website
                </Badge>
              )}
            </CardTitle>
            <StatusBadge status={application.status} />
          </div>
        </CardHeader>
        <CardContent className="space-y-4 p-3 pt-0">
          {/* Transition controls */}
          <div className="rounded-md border p-3">
            <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
              Move this application
              {isLLSegregationRouteCode(effectiveBatchCode) && (
                <span className="ml-2 font-normal normal-case text-gray-400">
                  ({llSegregationRouteLabel(effectiveBatchCode)})
                </span>
              )}
            </div>
            {needsRouteToAdvance && (
              <p className="mb-2 rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
                Select a segregation route (A–D) under RTO details and Save
                before advancing. Route decides scrutiny vs LL-test vs approval
                path.
              </p>
            )}
            <Textarea
              placeholder="Optional note for the timeline (reason, remarks…)"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="mb-2 h-16 text-sm"
            />
            <div className="flex flex-wrap gap-2">
              {failure && !isLLExpiryStatus(application.status) ? (
                <Button
                  size="sm"
                  disabled={isBusy}
                  onClick={() => {
                    onTransition(
                      failure.recoverTo,
                      note || "Recovered from failure",
                    );
                    setNote("");
                  }}
                >
                  <ArrowRight className="mr-1 h-4 w-4" />
                  Resume: {llStageLabel(failure.recoverTo)}
                </Button>
              ) : (
                advanceTargets.map((t) => (
                  <Button
                    key={t}
                    size="sm"
                    disabled={isBusy || needsRouteToAdvance}
                    onClick={() => {
                      const extra: Partial<LLApplication> = {};
                      if (t === "ob_form_enabled") {
                        extra.ll_type = "with_classes";
                      } else if (t === "ll_maturing") {
                        extra.ll_type = "direct_dl";
                      }
                      // Keep expiry / maturity in sync whenever we know the
                      // issue date (draft takes precedence over saved value).
                      const issue =
                        (draft.ll_issue_date as string | null | undefined) ??
                        application.ll_issue_date;
                      if (issue) {
                        extra.ll_expiry_date = calcLLExpiryDate(issue);
                        extra.ll_matures_at = calcLLMaturityDate(issue);
                      }
                      if (
                        draft.batch_code &&
                        isLLSegregationRouteCode(String(draft.batch_code))
                      ) {
                        extra.batch_code = draft.batch_code as string;
                      }
                      onTransition(
                        t,
                        note || undefined,
                        Object.keys(extra).length ? extra : undefined,
                      );
                      setNote("");
                    }}
                  >
                    <CheckCircle2 className="mr-1 h-4 w-4" />
                    {llStageLabel(t)}
                  </Button>
                ))
              )}
              {isLLExpiryStatus(application.status) && (
                <p className="w-full rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                  This expiry stage has no forward action. Use Revert stage to
                  restart the application from the appropriate point.
                </p>
              )}
              {failureOptions.map((f) => (
                <Button
                  key={f.key}
                  size="sm"
                  variant="outline"
                  className="border-red-300 text-red-600 hover:bg-red-50"
                  disabled={isBusy}
                  onClick={() => {
                    const extra: Partial<LLApplication> | undefined =
                      f.key === "call_missed"
                        ? {
                            call_missed_count:
                              (application.call_missed_count ?? 0) + 1,
                          }
                        : undefined;
                    onTransition(f.key, note || undefined, extra);
                    setNote("");
                  }}
                >
                  <XCircle className="mr-1 h-4 w-4" />
                  {f.label}
                  {f.key === "call_missed" &&
                    (application.call_missed_count ?? 0) > 0 &&
                    ` (${application.call_missed_count} so far)`}
                </Button>
              ))}
              <Button
                size="sm"
                variant="outline"
                className={
                  application.escalated
                    ? "border-green-400 text-green-700 hover:bg-green-50"
                    : "border-amber-400 text-amber-700 hover:bg-amber-50"
                }
                disabled={isBusy}
                onClick={() =>
                  onSaveFields({
                    escalated: !application.escalated,
                    escalation_reason: application.escalated
                      ? null
                      : note || "Escalated by Ops",
                  })
                }
              >
                <AlertTriangle className="mr-1 h-4 w-4" />
                {application.escalated ? "Clear escalation" : "Escalate"}
              </Button>
              {revertTargets.length > 0 && (
                <Button
                  size="sm"
                  variant="outline"
                  className="border-slate-400 text-slate-700 hover:bg-slate-50"
                  disabled={isBusy}
                  onClick={() => {
                    setRevertTarget(
                      revertTargets[revertTargets.length - 1] ?? "",
                    );
                    setRevertReason("");
                    setRevertOpen(true);
                  }}
                >
                  <Undo2 className="mr-1 h-4 w-4" />
                  Revert stage
                </Button>
              )}
            </div>
            {application.escalated && (
              <p className="mt-2 text-xs text-amber-700">
                Escalated:{" "}
                {application.escalation_reason || "no reason recorded"}
              </p>
            )}
          </div>

          <Dialog
            open={revertOpen}
            onOpenChange={(open) => {
              setRevertOpen(open);
              if (!open) {
                setRevertReason("");
                setRevertTarget("");
              }
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Revert application stage</DialogTitle>
                <DialogDescription>
                  Move this application back to an earlier stage to fix a
                  mistaken promotion. A reason is required and will be stored on
                  the timeline. The customer will not get a WhatsApp for this
                  change.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3">
                <div>
                  <label className="mb-1 block text-xs text-gray-600">
                    Current stage
                  </label>
                  <Input
                    className="h-8 bg-gray-50 text-sm"
                    readOnly
                    value={llStageLabel(application.status)}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-gray-600">
                    Revert to
                  </label>
                  <Select
                    value={revertTarget || undefined}
                    onValueChange={setRevertTarget}
                  >
                    <SelectTrigger className="h-9 text-sm">
                      <SelectValue placeholder="Pick an earlier stage" />
                    </SelectTrigger>
                    <SelectContent>
                      {revertTargets.map((t) => (
                        <SelectItem key={t} value={t}>
                          {llStageLabel(t)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-gray-600">
                    Reason (required)
                  </label>
                  <Textarea
                    placeholder="Why is this stage being reverted?"
                    value={revertReason}
                    onChange={(e) => setRevertReason(e.target.value)}
                    className="h-20 text-sm"
                  />
                </div>
                <p className="text-xs text-gray-500">
                  Fields that only apply after the target stage (LL/DL numbers,
                  test dates, etc.) will be cleared automatically.
                </p>
                <div className="flex justify-end gap-2">
                  <Button
                    variant="outline"
                    onClick={() => setRevertOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    disabled={isBusy || !revertTarget || !revertReason.trim()}
                    onClick={() => {
                      onRevert(revertTarget, revertReason.trim());
                      setRevertOpen(false);
                      setRevertReason("");
                      setRevertTarget("");
                    }}
                  >
                    <Undo2 className="mr-1 h-4 w-4" />
                    Confirm revert
                  </Button>
                </div>
              </div>
            </DialogContent>
          </Dialog>

          {/* Customer's form submission + uploaded documents */}
          <LLDocumentsReview
            application={application}
            actorName={actorName}
            actorId={actorId}
            actorPhone={actorPhone}
          />
          <LLPaymentHistory applicationId={application.id} learnerId={application.learner_id} />

          {/* Issued licence uploads — power the customer's download buttons */}
          <LLCardUpload
            application={application}
            actorName={actorName}
            actorId={actorId}
            actorPhone={actorPhone}
            docType="ll_card"
          />
          <LLCardUpload
            application={application}
            actorName={actorName}
            actorId={actorId}
            actorPhone={actorPhone}
            docType="dl_card"
          />

          {/* Ops data entry */}
          <div className="rounded-md border p-3">
            <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
              RTO details
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              <Field label="Case state">
                <Select value={value("lifecycle_state") || "active"} onValueChange={(v) => setValue("lifecycle_state", v)}>
                  <SelectTrigger className="h-8 text-sm"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {[["active", "Active"], ["on_hold", "On Hold"], ["cx_dropped_off", "CX Dropped Off"], ["refunded", "Refunded"], ["closed_lost", "Closed Lost"], ["cancelled", "Cancelled"]].map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Contact suppression reason">
                <Input className="h-8 text-sm" placeholder="Opt-out or case reason" value={value("contact_suppression_reason")} onChange={(e) => setValue("contact_suppression_reason", e.target.value)} />
              </Field>
              <label className="flex items-center gap-2 self-end pb-1 text-sm">
                <Checkbox checked={draft.do_not_contact ?? application.do_not_contact} onCheckedChange={(checked) => setDraft((p) => ({ ...p, do_not_contact: checked === true }))} />
                Customer opted out of contact
              </label>
              <Field label="RTO service required">
                <Select
                  value={value("service_required") || undefined}
                  onValueChange={(v) => setValue("service_required", v)}
                >
                  <SelectTrigger className="h-8 text-sm"><SelectValue placeholder="Select service" /></SelectTrigger>
                  <SelectContent>
                    {[["ll_only", "LL only"], ["dl_only", "DL only"], ["ll_dl", "LL + DL"], ["other", "Other RTO services"]].map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Vehicle type">
                <Select
                  value={value("vehicle_type") || undefined}
                  onValueChange={(v) => setValue("vehicle_type", v)}
                >
                  <SelectTrigger className="h-8 text-sm"><SelectValue placeholder="Select vehicle" /></SelectTrigger>
                  <SelectContent>
                    {[["2w", "2W"], ["4w", "4W"], ["2w_4w", "2W + 4W"]].map(([k, label]) => <SelectItem key={k} value={k}>{label}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Field>
              {value("service_required") === "other" && (
                <Field label="Other RTO service" className="col-span-2">
                  <Input className="h-8 text-sm" placeholder="DL renewal, transfer, or describe service" value={value("other_service_details")} onChange={(e) => setValue("other_service_details", e.target.value)} />
                </Field>
              )}
              <Field label="LL Application Number">
                <Input
                  className="h-8 text-sm"
                  value={value("application_number")}
                  onChange={(e) =>
                    setValue("application_number", e.target.value)
                  }
                />
              </Field>
              <Field label="Date of Birth">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("date_of_birth")}
                  onChange={(e) => setValue("date_of_birth", e.target.value)}
                />
              </Field>
              <Field label="LL Application Date">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("application_date")}
                  onChange={(e) => setValue("application_date", e.target.value)}
                />
              </Field>
              <Field
                label="Segregation route"
                className="col-span-2 md:col-span-3"
              >
                <Select
                  value={
                    isLLSegregationRouteCode(value("batch_code"))
                      ? value("batch_code")
                      : undefined
                  }
                  onValueChange={(v) => setValue("batch_code", v)}
                >
                  <SelectTrigger className="h-8 text-sm">
                    <SelectValue placeholder="Pick route A / B / C / D" />
                  </SelectTrigger>
                  <SelectContent>
                    {LL_SEGREGATION_ROUTES.map((r) => (
                      <SelectItem key={r.code} value={r.code}>
                        {r.code} — {r.name} ({r.namingSchema})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {value("batch_code") &&
                  !isLLSegregationRouteCode(value("batch_code")) && (
                    <p className="mt-1 text-xs text-amber-700">
                      Legacy batch code “{value("batch_code")}” — re-select a
                      route A–D and save.
                    </p>
                  )}
                {isLLSegregationRouteCode(value("batch_code")) && (
                  <div className="mt-2 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700">
                    <p className="mb-1 font-medium text-gray-800">
                      {llSegregationRouteLabel(value("batch_code"))}
                    </p>
                    <p className="mb-2 text-gray-600">
                      {
                        LL_SEGREGATION_ROUTES.find(
                          (r) => r.code === value("batch_code"),
                        )?.who
                      }
                    </p>
                    <ul className="grid gap-0.5 sm:grid-cols-2">
                      {llSegregationRouteChecklist(value("batch_code")).map(
                        (line) => (
                          <li key={line}>• {line}</li>
                        ),
                      )}
                    </ul>
                  </div>
                )}
              </Field>
              <Field label="Scrutiny Approved Date">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("scrutiny_approved_date")}
                  onChange={(e) =>
                    setValue("scrutiny_approved_date", e.target.value)
                  }
                />
              </Field>
              <Field label="Scrutiny Expiry Date (auto: +7 days)">
                <Input
                  className="h-8 bg-gray-50 text-sm"
                  readOnly
                  tabIndex={-1}
                  value={
                    value("scrutiny_approved_date")
                      ? format(
                          addDays(new Date(value("scrutiny_approved_date")), 7),
                          "dd-MM-yyyy",
                        )
                      : "—"
                  }
                />
              </Field>
              <Field label="LL Number">
                <Input
                  className="h-8 text-sm"
                  value={value("ll_number")}
                  onChange={(e) => setValue("ll_number", e.target.value)}
                />
              </Field>
              <Field label="LL Issue Date">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("ll_issue_date")}
                  onChange={(e) => setLLIssueDate(e.target.value)}
                />
              </Field>
              <Field label="LL Valid Till (auto: +6 months − 1 day)">
                <Input
                  type="date"
                  className="h-8 bg-gray-50 text-sm"
                  readOnly
                  tabIndex={-1}
                  value={derivedExpiry}
                />
              </Field>
              <Field label="Reapply Govt Fee (Rs.)">
                <Input
                  type="number"
                  className="h-8 text-sm"
                  placeholder="Quoted when scrutiny expires"
                  value={value("reapply_fee")}
                  onChange={(e) => setValue("reapply_fee", e.target.value)}
                />
              </Field>
              <Field label="LL Matures On (auto: +1 month)">
                <Input
                  type="date"
                  className="h-8 bg-gray-50 text-sm"
                  readOnly
                  tabIndex={-1}
                  value={derivedMaturity}
                />
              </Field>
              <Field label="DL Test Application Number">
                <Input
                  className="h-8 text-sm"
                  value={value("dl_application_number")}
                  onChange={(e) =>
                    setValue("dl_application_number", e.target.value)
                  }
                />
              </Field>
              <Field label="DL Test Application Date">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("dl_application_date")}
                  onChange={(e) =>
                    setValue("dl_application_date", e.target.value)
                  }
                />
              </Field>
              <Field label="Customer's Preferred DL Slot">
                <Input
                  className="h-8 bg-gray-50 text-sm"
                  readOnly
                  tabIndex={-1}
                  value={
                    application.dl_preferred_date
                      ? `${format(
                          new Date(application.dl_preferred_date),
                          "dd-MM-yyyy",
                        )} · ${application.dl_preferred_rto ?? ""}`
                      : "— not picked yet —"
                  }
                />
              </Field>
              <Field label="DL Test Date">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("dl_test_date")}
                  onChange={(e) => setValue("dl_test_date", e.target.value)}
                />
              </Field>
              <Field label="DL Test Time">
                <Input
                  className="h-8 text-sm"
                  placeholder="e.g. 10:30 AM"
                  value={value("dl_test_time")}
                  onChange={(e) => setValue("dl_test_time", e.target.value)}
                />
              </Field>
              <Field label="DL Test RTO">
                <Input
                  className="h-8 text-sm"
                  value={value("dl_test_rto")}
                  onChange={(e) => setValue("dl_test_rto", e.target.value)}
                />
              </Field>
              <Field label="DL Test RTO Address" className="col-span-2">
                <Input
                  className="h-8 text-sm"
                  placeholder="Shown on the customer's Get Directions button"
                  value={value("dl_test_rto_address")}
                  onChange={(e) =>
                    setValue("dl_test_rto_address", e.target.value)
                  }
                />
              </Field>
              <Field label="DL Retest Fee (Rs.)">
                <Input
                  type="number"
                  className="h-8 text-sm"
                  placeholder="Quoted if the test is failed"
                  value={value("dl_retest_fee")}
                  onChange={(e) => setValue("dl_retest_fee", e.target.value)}
                />
              </Field>
              <Field label="DL Number">
                <Input
                  className="h-8 text-sm"
                  value={value("dl_number")}
                  onChange={(e) => setValue("dl_number", e.target.value)}
                />
              </Field>
              <Field label="DL Valid Till">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("dl_expiry_date")}
                  onChange={(e) => setValue("dl_expiry_date", e.target.value)}
                />
              </Field>
              <Field label="DL Card Expected Delivery">
                <Input
                  type="date"
                  className="h-8 text-sm"
                  value={value("dl_dispatch_eta")}
                  onChange={(e) => setValue("dl_dispatch_eta", e.target.value)}
                />
              </Field>
              <Field label="DL Card Tracking Ref">
                <Input
                  className="h-8 text-sm"
                  placeholder="Courier / Speed Post reference"
                  value={value("dl_tracking_ref")}
                  onChange={(e) => setValue("dl_tracking_ref", e.target.value)}
                />
              </Field>
              <Field
                label="Rejection Reason"
                className="col-span-2 md:col-span-3"
              >
                <Input
                  className="h-8 text-sm"
                  placeholder="Latest scrutiny / approval rejection reason"
                  value={value("rejection_reason")}
                  onChange={(e) => setValue("rejection_reason", e.target.value)}
                />
              </Field>
            </div>

            {/* Services */}
            <div className="mt-3">
              <div className="mb-1 text-xs font-medium text-gray-500">
                Services on this application
              </div>
              <div className="flex flex-wrap gap-1">
                {LL_SERVICES.map((s) => {
                  const active = services.includes(s.key);
                  return (
                    <button
                      key={s.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() =>
                        setDraft((p) => ({
                          ...p,
                          services: active
                            ? services.filter((k) => k !== s.key)
                            : [...services, s.key],
                        }))
                      }
                      className={`rounded-full border px-2 py-0.5 text-[11px] transition ${
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-gray-300 bg-white text-gray-600 hover:bg-gray-50"
                      }`}
                    >
                      {s.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="mt-3 flex justify-end">
              <Button
                size="sm"
                disabled={isBusy || Object.keys(draft).length === 0}
                onClick={() => {
                  const fields: Partial<LLApplication> = { ...draft };
                  const issue =
                    (fields.ll_issue_date as string | null | undefined) ??
                    application.ll_issue_date;
                  if (issue) {
                    fields.ll_expiry_date = calcLLExpiryDate(issue);
                    fields.ll_matures_at = calcLLMaturityDate(issue);
                  }
                  onSaveFields(fields);
                  setDraft({});
                }}
              >
                Save details
              </Button>
            </div>
          </div>

          {/* Timeline */}
          <div className="rounded-md border p-3">
            <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
              Timeline
            </div>
            <ScrollArea className="max-h-64">
              {(events ?? []).length === 0 ? (
                <p className="text-sm text-gray-400">No events yet.</p>
              ) : (
                <ul className="space-y-2">
                  {(events ?? []).map((e) => (
                    <li key={e.id} className="flex gap-2 text-sm">
                      {e.event_type === "status_reversal" ? (
                        <Undo2 className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
                      ) : (
                        <Clock className="mt-0.5 h-4 w-4 shrink-0 text-gray-400" />
                      )}
                      <div>
                        <div>
                          {e.event_type === "status_change" ||
                          e.event_type === "status_reversal" ? (
                            <>
                              {e.event_type === "status_reversal" && (
                                <span className="mr-1 font-medium text-amber-700">
                                  Reverted:
                                </span>
                              )}
                              {e.from_status ? (
                                <>
                                  <span className="text-gray-500">
                                    {llStageLabel(e.from_status)}
                                  </span>{" "}
                                  →{" "}
                                </>
                              ) : null}
                              <span className="font-medium">
                                {e.to_status ? llStageLabel(e.to_status) : ""}
                              </span>
                            </>
                          ) : e.event_type === "field_update" ? (
                            <span>
                              {e.changes
                                .map(
                                  (c) =>
                                    `${c.label}: ${c.old ?? "—"} → ${
                                      Array.isArray(c.new)
                                        ? c.new.join(", ")
                                        : (c.new ?? "—")
                                    }`,
                                )
                                .join("; ")}
                            </span>
                          ) : (
                            <span>{e.note}</span>
                          )}
                        </div>
                        <div className="text-xs text-gray-400">
                          {format(new Date(e.created_at), "dd MMM yyyy, HH:mm")}
                          {` · ${e.actor_name || "System / customer"} has done the `}
                          {e.event_type === "field_update"
                            ? e.changes.map((change) => change.label).join(", ")
                            : e.event_type === "status_change" ||
                                e.event_type === "status_reversal"
                              ? "stage status"
                              : e.note || "pipeline"}
                          {" changes"}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </ScrollArea>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * Upload (or replace) the issued LL / DL PDF-image. The customer homepage
 * shows the matching "Download LL"/"Download DL" button as soon as one
 * exists.
 */
function LLCardUpload({
  application,
  actorName,
  actorId,
  actorPhone,
  docType,
}: {
  application: LLApplication;
  actorName: string | null;
  actorId: string | null;
  actorPhone: string | null;
  docType: "ll_card" | "dl_card";
}) {
  const { toast } = useToast();
  const { data: documents } = useLLDocuments(application.id);
  const upload = useUploadLLCard();
  const card = (documents ?? []).find((d) => d.doc_type === docType);
  const label = docType === "dl_card" ? "DL" : "LL";

  return (
    <div className="rounded-md border p-3">
      <div className="mb-2 text-xs font-medium uppercase tracking-wide text-gray-500">
        Issued {label} (customer download)
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {card ? (
          <a
            href={llDocumentUrl(card)}
            target="_blank"
            rel="noreferrer"
            className="text-sm text-primary underline"
          >
            {card.file_name ?? `${label} card`}
          </a>
        ) : (
          <span className="text-sm text-gray-400">
            No {label} uploaded yet — the customer&apos;s Download {label}{" "}
            button stays hidden.
          </span>
        )}
        <label className="cursor-pointer rounded-md border px-3 py-1.5 text-sm hover:bg-gray-50">
          {upload.isPending
            ? "Uploading…"
            : card
              ? "Replace file"
              : `Upload ${label} PDF/image`}
          <input
            type="file"
            accept="image/*,.pdf"
            className="hidden"
            disabled={upload.isPending}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              upload.mutate(
                { application, file, actorName, actorId, actorPhone, docType },
                {
                  onSuccess: () => toast({ title: `${label} uploaded` }),
                  onError: (err: Error) =>
                    toast({
                      title: "Upload failed",
                      description: err.message,
                      variant: "destructive",
                    }),
                },
              );
              e.target.value = "";
            }}
          />
        </label>
      </div>
    </div>
  );
}

function Field({
  label,
  children,
  className = "",
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={className}>
      <label className="mb-1 block text-xs text-gray-600">{label}</label>
      {children}
    </div>
  );
}

function NewApplicationButton({
  actorName,
  actorId,
  actorPhone,
  onOpenApplication,
}: {
  actorName: string | null;
  actorId: string | null;
  actorPhone: string | null;
  onOpenApplication: (application: LLApplication) => void;
}) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [selectedLearnerId, setSelectedLearnerId] = useState<string | null>(
    null,
  );
  const [services, setServices] = useState<string[]>(["ll"]);
  const { data: results } = useLLLearnerSearch(term);
  const createMutation = useCreateLLApplication();
  const {
    data: activeApplication,
    isPending: isCheckingApplication,
    isFetching: isRefreshingApplication,
    isError: applicationCheckFailed,
    refetch: recheckApplication,
  } = useActiveLLApplication(open ? selectedLearnerId : null);

  const resetDialog = () => {
    setOpen(false);
    setTerm("");
    setSelectedLearnerId(null);
    setServices(["ll"]);
  };

  const create = () => {
    if (!selectedLearnerId) return;
    createMutation.mutate(
      {
        learnerId: selectedLearnerId,
        services,
        actorName,
        actorId,
        actorPhone,
      },
      {
        onSuccess: (result) => {
          if (result.kind === "existing") {
            toast({
              title: "An active journey already exists",
              description: "Open the existing journey to continue.",
            });
            return;
          }
          toast({ title: "Application created" });
          resetDialog();
        },
        onError: (e: Error) =>
          toast({
            title: "Error",
            description: e.message.includes(
              "idx_ll_applications_learner_active",
            )
              ? "This learner already has an active LL application."
              : e.message,
            variant: "destructive",
          }),
      },
    );
  };

  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>
        <Plus className="mr-1 h-4 w-4" /> New Application
      </Button>
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (!createMutation.isPending) {
            if (nextOpen) setOpen(true);
            else resetDialog();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Start an LL → DL journey</DialogTitle>
            <DialogDescription>
              Pick the learner and the services sold. The application starts at
              “Payment Received”.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input
              placeholder="Search learner by name / phone / email (min 3 chars)"
              value={term}
              disabled={createMutation.isPending}
              onChange={(e) => {
                setTerm(e.target.value);
                setSelectedLearnerId(null);
              }}
            />
            {term.trim().length >= 3 && (
              <div className="max-h-40 overflow-y-auto rounded-md border">
                {(results ?? []).map(
                  (l: {
                    id: string;
                    name: string | null;
                    phone: string | null;
                  }) => (
                    <button
                      key={l.id}
                      disabled={createMutation.isPending}
                      onClick={() => setSelectedLearnerId(l.id)}
                      className={`block w-full px-3 py-2 text-left text-sm hover:bg-gray-50 ${
                        selectedLearnerId === l.id ? "bg-indigo-50" : ""
                      }`}
                    >
                      <span className="font-medium">{l.name}</span>{" "}
                      <span className="text-gray-500">{l.phone}</span>
                    </button>
                  ),
                )}
                {(results ?? []).length === 0 && (
                  <p className="px-3 py-2 text-sm text-gray-400">No matches.</p>
                )}
              </div>
            )}
            {selectedLearnerId && (
              <div className="rounded-md border p-3 text-sm" role="status">
                {isCheckingApplication || isRefreshingApplication ? (
                  <p>Checking for an active journey…</p>
                ) : applicationCheckFailed ? (
                  <div>
                    <p>
                      Could not check for an existing journey. Please retry.
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => recheckApplication()}
                    >
                      Retry
                    </Button>
                  </div>
                ) : activeApplication ? (
                  <div>
                    <p className="font-medium">
                      This learner already has an active journey.
                    </p>
                    <p>
                      Current stage: {llStageLabel(activeApplication.status)}
                    </p>
                    <p className="mt-1 text-gray-500">
                      Open it to continue with its existing progress, documents,
                      and services.
                    </p>
                  </div>
                ) : (
                  <p>No active journey. You can create a new application.</p>
                )}
              </div>
            )}
            {!activeApplication && (
              <div>
                <div className="mb-1 text-xs font-medium text-gray-500">
                  Services
                </div>
                <div className="flex flex-wrap gap-1">
                  {LL_SERVICES.map((s) => {
                    const active = services.includes(s.key);
                    return (
                      <button
                        key={s.key}
                        onClick={() =>
                          setServices((prev) =>
                            active
                              ? prev.filter((k) => k !== s.key)
                              : [...prev, s.key],
                          )
                        }
                        className={`rounded-full border px-2 py-0.5 text-[11px] transition ${
                          active
                            ? "border-primary bg-primary text-primary-foreground"
                            : "border-gray-300 bg-white text-gray-600 hover:bg-gray-50"
                        }`}
                      >
                        {s.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="outline"
                disabled={createMutation.isPending}
                onClick={resetDialog}
              >
                Cancel
              </Button>
              <Button
                onClick={() => {
                  if (activeApplication) {
                    onOpenApplication(activeApplication);
                    resetDialog();
                  } else create();
                }}
                disabled={
                  !selectedLearnerId ||
                  createMutation.isPending ||
                  isCheckingApplication ||
                  isRefreshingApplication ||
                  applicationCheckFailed
                }
              >
                {createMutation.isPending
                  ? "Creating…"
                  : activeApplication
                    ? "Open existing journey"
                    : "Create"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
