import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

import LessonHistoryView from "@/components/admin/lesson-history/LessonHistoryView";
import {
  fetchLookupMaps,
  type LiveCustomer,
  loadLiveAllChanges,
  loadLiveCalendarSnapshot,
  loadLiveCustomerHistory,
  searchLiveCustomers,
} from "@/components/admin/lesson-history/live-data";
import type {
  HistoryData,
  HistoryEvent,
} from "@/components/admin/lesson-history/model";

const EMPTY_DATA: HistoryData = {
  customers: [],
  purchases: [],
  lessons: [],
  events: [],
};

function errorText(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    const msg = String((err as { message?: unknown }).message ?? "").trim();
    if (msg) return msg;
  }
  return fallback;
}

export default function LessonHistory() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [instructorOptions, setInstructorOptions] = useState<string[]>([]);
  const [searchedQuery, setSearchedQuery] = useState(
    () => searchParams.get("q")?.trim() ?? "",
  );
  const [matches, setMatches] = useState<LiveCustomer[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<LiveCustomer>();
  const selectedCustomerId = selectedCustomer?.id;
  const [liveData, setLiveData] = useState<HistoryData>(EMPTY_DATA);
  const [allChanges, setAllChanges] = useState<{
    events: HistoryEvent[];
    customerNames?: Map<string, string>;
    purchaseLabels?: Map<string, string>;
    lessonLabels?: Map<string, string>;
  }>({ events: [] });
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [calendarLoadingId, setCalendarLoadingId] = useState<string>();
  const [activeResultFilter, setActiveResultFilter] = useState("");
  const initializedFromUrlRef = useRef(false);

  const syncUrlParams = (q: string, customerId?: string) => {
    const next = new URLSearchParams(searchParams);
    if (q) next.set("q", q);
    else next.delete("q");
    if (customerId) next.set("customer", customerId);
    else next.delete("customer");
    setSearchParams(next, { replace: true });
  };

  const phoneLabel = useMemo(
    () => (phone: string) => (phone ? phone : "—"),
    [],
  );

  useEffect(() => {
    let active = true;
    fetchLookupMaps()
      .then((maps) => {
        if (!active) return;
        setInstructorOptions([...maps.instructors.values()].sort());
      })
      .catch(() => {
        // Handled cleanly on user query if auth session isn't ready yet.
      });
    return () => {
      active = false;
    };
  }, []);

  const resolveCalendarsForEvents = async (
    targetEvents: HistoryEvent[],
    target: "liveData" | "allChanges",
  ) => {
    const pending = targetEvents.filter((e) => !e.calendar && e.calendarLookup);
    if (pending.length === 0) return;
    setLoading(true);
    try {
      const resolved = new Map<
        string,
        Awaited<ReturnType<typeof loadLiveCalendarSnapshot>>
      >();
      await Promise.all(
        pending.map(async (ev) => {
          if (!ev.calendarLookup) return;
          const snap = await loadLiveCalendarSnapshot(ev.calendarLookup);
          resolved.set(ev.id, snap);
        }),
      );
      if (target === "liveData") {
        setLiveData((prev) => ({
          ...prev,
          events: prev.events.map((e) =>
            resolved.has(e.id) ? { ...e, calendar: resolved.get(e.id) } : e,
          ),
        }));
      } else {
        setAllChanges((prev) => ({
          ...prev,
          events: prev.events.map((e) =>
            resolved.has(e.id) ? { ...e, calendar: resolved.get(e.id) } : e,
          ),
        }));
      }
    } catch (err) {
      setLoadError(errorText(err, "Failed to resolve calendar results."));
    } finally {
      setLoading(false);
    }
  };

  const selectLiveCustomer = async (
    customer: LiveCustomer,
    queryForUrl?: string,
  ) => {
    setLoading(true);
    setLoadError(null);
    setSelectedCustomer(customer);
    syncUrlParams(queryForUrl ?? searchedQuery, customer.id);
    try {
      const data = await loadLiveCustomerHistory(customer);
      setLiveData(data);
      if (activeResultFilter) {
        await resolveCalendarsForEvents(data.events, "liveData");
      }
    } catch (err) {
      setLoadError(errorText(err, "Failed to load customer history."));
      setLiveData(EMPTY_DATA);
    } finally {
      setLoading(false);
    }
  };

  const handleSearch = async (query: string, preferredCustomerId?: string) => {
    setSearchedQuery(query);
    setSelectedCustomer(undefined);
    setLoadError(null);
    if (!query) {
      syncUrlParams("");
      setMatches([]);
      setLiveData(EMPTY_DATA);
      return;
    }
    syncUrlParams(query, preferredCustomerId);
    setLoading(true);
    try {
      const found = await searchLiveCustomers(query);
      setMatches(found);
      const preferred = preferredCustomerId
        ? found.find((c) => c.id === preferredCustomerId)
        : undefined;
      if (preferred) {
        await selectLiveCustomer(preferred, query);
      } else if (found.length === 1) {
        await selectLiveCustomer(found[0], query);
      } else {
        setLiveData(EMPTY_DATA);
      }
    } catch (err) {
      setLoadError(errorText(err, "Customer search failed."));
      setMatches([]);
      setLiveData(EMPTY_DATA);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (initializedFromUrlRef.current) return;
    initializedFromUrlRef.current = true;
    const initialQ = searchParams.get("q")?.trim() ?? "";
    const initialCustomer = searchParams.get("customer")?.trim() || undefined;
    if (initialQ) {
      void handleSearch(initialQ, initialCustomer);
    }
  }, []);

  const handlePickCustomer = async (id: string) => {
    const picked = matches.find((c) => c.id === id);
    if (picked) {
      await selectLiveCustomer(picked);
    }
  };

  const handleClear = (activeTab?: "lessons" | "changes") => {
    setSearchedQuery("");
    setMatches([]);
    setSelectedCustomer(undefined);
    syncUrlParams("");
    setLiveData(EMPTY_DATA);
    setLoadError(null);
    setActiveResultFilter("");
    if (activeTab === "changes") {
      void handleLoadAllChanges(undefined, true);
    }
  };

  const handleRefresh = async (
    activeTab: "lessons" | "changes",
    currentInstructor: string,
  ) => {
    if (selectedCustomer) {
      await selectLiveCustomer(selectedCustomer);
      return;
    }
    if (searchedQuery) {
      await handleSearch(searchedQuery);
      return;
    }
    if (activeTab === "changes") {
      await handleLoadAllChanges(currentInstructor || undefined, true);
    }
  };

  const handleLoadAllChanges = async (
    instructorName?: string,
    ignoreSelectedCustomer = false,
  ) => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await loadLiveAllChanges({
        instructorName: instructorName || undefined,
        customerId: ignoreSelectedCustomer ? undefined : selectedCustomerId,
      });
      setAllChanges({
        events: res.events,
        customerNames: res.customers,
        purchaseLabels: res.purchaseLabels,
        lessonLabels: res.lessonLabels,
      });
      if (activeResultFilter) {
        await resolveCalendarsForEvents(res.events, "allChanges");
      }
    } catch (err) {
      setLoadError(errorText(err, "Failed to load change log."));
    } finally {
      setLoading(false);
    }
  };

  const handleViewCalendar = async (event: HistoryEvent) => {
    if (!event.calendarLookup) return;
    setCalendarLoadingId(event.id);
    try {
      const calendar = await loadLiveCalendarSnapshot(event.calendarLookup);
      setLiveData((prev) => ({
        ...prev,
        events: prev.events.map((e) =>
          e.id === event.id ? { ...e, calendar } : e,
        ),
      }));
    } catch (err) {
      setLoadError(errorText(err, "Failed to reconstruct calendar snapshot."));
    } finally {
      setCalendarLoadingId(undefined);
    }
  };

  return (
    <LessonHistoryView
      data={liveData}
      phoneLabel={phoneLabel}
      banner={null}
      showSamples={false}
      instructorOptions={instructorOptions}
      customerMatchesOverride={matches}
      selectedCustomerIdOverride={selectedCustomerId}
      searchedOverride={searchedQuery}
      loading={loading}
      loadError={loadError}
      allChangesOverride={allChanges}
      onSearch={handleSearch}
      onPickCustomer={handlePickCustomer}
      onClearAll={handleClear}
      onRefresh={handleRefresh}
      onTabChange={(nextTab, currentInstructor) => {
        if (nextTab === "changes" && !searchedQuery) {
          void handleLoadAllChanges(currentInstructor || undefined, true);
        }
      }}
      onInstructorFilterChange={(instr, activeTab) => {
        if (!searchedQuery && activeTab === "changes") {
          void handleLoadAllChanges(instr || undefined, true);
        }
      }}
      onResultFilterChange={(res, activeTab) => {
        setActiveResultFilter(res);
        if (!res) return;
        if (selectedCustomerId) {
          void resolveCalendarsForEvents(liveData.events, "liveData");
        } else if (activeTab === "changes" && !searchedQuery) {
          void resolveCalendarsForEvents(allChanges.events, "allChanges");
        }
      }}
      onViewCalendar={handleViewCalendar}
      calendarLoadingId={calendarLoadingId}
    />
  );
}
