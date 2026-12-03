import "./lesson-history.css";

import {
  ArrowLeft,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  History,
  RefreshCw,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import CalendarSnapshot from "./CalendarSnapshot";
import {
  type CalendarResult,
  changeCounts,
  dateLabel,
  type HistoryData,
  type HistoryEvent,
  type Lesson,
  personName,
  purchaseLabel,
  slotLabel,
  timestampLabel,
} from "./model";

const money = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const resultOptions: CalendarResult[] = [
  "Free",
  "Blocked",
  "Double booked",
  "We can't confirm",
];
function Badge({ value }: { value: string }) {
  return (
    <span
      className={`lh-badge ${value.toLowerCase().replace(/[^a-z]+/g, "-")}`}
    >
      {value}
    </span>
  );
}
function SlotChange({ event }: { event: HistoryEvent }) {
  const before = slotLabel(event.before),
    after = slotLabel(event.after);
  return (
    <>
      {event.slotLabel ||
        (event.before && event.after && before !== after ? (
          <>
            <span className="lh-old">{before}</span>
            <span className="lh-new">→ {after}</span>
          </>
        ) : (
          slotLabel(event.after ?? event.before)
        ))}
    </>
  );
}
function InstructorChange({ event }: { event: HistoryEvent }) {
  return (
    <>
      {event.before &&
      event.after &&
      event.before.instructor !== event.after.instructor ? (
        <>
          <span className="lh-old">{event.before.instructor}</span>
          <span className="lh-new">→ {event.after.instructor}</span>
        </>
      ) : (
        (event.after ?? event.before)?.instructor || "—"
      )}
    </>
  );
}

export default function LessonHistoryView({
  data,
  phoneLabel,
  banner,
  showSamples = true,
  instructorOptions,
  customerMatchesOverride,
  selectedCustomerIdOverride,
  searchedOverride,
  loading = false,
  loadError,
  allChangesOverride,
  onSearch,
  onPickCustomer,
  onClearAll,
  onRefresh,
  onTabChange,
  onInstructorFilterChange,
  onResultFilterChange,
  onViewCalendar,
  calendarLoadingId,
}: {
  data: HistoryData;
  phoneLabel: (phone: string) => string;
  banner?: ReactNode;
  showSamples?: boolean;
  instructorOptions?: string[];
  customerMatchesOverride?: { id: string; name: string; phone: string }[];
  selectedCustomerIdOverride?: string;
  searchedOverride?: string;
  loading?: boolean;
  loadError?: string | null;
  allChangesOverride?: {
    events: HistoryEvent[];
    customerNames?: Map<string, string>;
    purchaseLabels?: Map<string, string>;
    lessonLabels?: Map<string, string>;
  };
  onSearch?: (query: string) => void | Promise<void>;
  onPickCustomer?: (id: string) => void | Promise<void>;
  onClearAll?: (activeTab: "lessons" | "changes") => void;
  onRefresh?: (
    activeTab: "lessons" | "changes",
    currentInstructor: string,
  ) => void | Promise<void>;
  onTabChange?: (tab: "lessons" | "changes", currentInstructor: string) => void;
  onInstructorFilterChange?: (
    instructor: string,
    activeTab: "lessons" | "changes",
  ) => void;
  onResultFilterChange?: (
    result: string,
    activeTab: "lessons" | "changes",
  ) => void;
  onViewCalendar?: (event: HistoryEvent) => Promise<void> | void;
  calendarLoadingId?: string;
}) {
  const [query, setQuery] = useState(searchedOverride ?? "");
  const [localSearched, setLocalSearched] = useState("");
  const [localCustomerId, setLocalCustomerId] = useState<string>();
  const [validation, setValidation] = useState("");
  const [instructor, setInstructor] = useState("");
  const [status, setStatus] = useState("");
  const [result, setResult] = useState("");
  const [tab, setTab] = useState<"lessons" | "changes">("lessons");
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [openCalendar, setOpenCalendar] = useState<string>();
  useEffect(() => {
    if (searchedOverride !== undefined) {
      setQuery(searchedOverride);
    }
  }, [searchedOverride]);
  const searched = searchedOverride ?? localSearched;
  const customerId = onSearch ? selectedCustomerIdOverride : localCustomerId;
  const toggle = (id: string) =>
    setOpened((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const matches =
    customerMatchesOverride ??
    (searched
      ? data.customers.filter(
          (c) =>
            c.name.toLowerCase().includes(searched.toLowerCase()) ||
            c.phone
              .replace(/\D/g, "")
              .includes(searched.replace(/\D/g, "") || "no-phone"),
        )
      : []);
  const customer = data.customers.find((c) => c.id === customerId);
  const lessonsForCustomer = data.lessons.filter(
    (l) => l.customerId === customerId,
  );
  const eventsFor = (id: string) =>
    data.events
      .filter((e) => e.lessonId === id)
      .sort((a, b) => a.at.localeCompare(b.at));
  const instructors = [
    ...new Set(
      [
        ...(instructorOptions ?? []),
        ...data.lessons.map((l) => l.slot?.instructor),
        ...data.events.flatMap((e) => [
          e.before?.instructor,
          e.after?.instructor,
        ]),
      ].filter((s): s is string => !!s),
    ),
  ].sort();
  const statuses = [
    ...new Set([
      "upcoming",
      "completed",
      "paused",
      "hold",
      "hold removed",
      "ongoing",
      "cancelled",
      "missed",
      "no-show",
      "deleted",
      "not scheduled",
      ...data.lessons.map((l) => l.status),
    ]),
  ].sort();
  const filteredLessons = lessonsForCustomer
    .filter(
      (l) =>
        (!instructor || l.slot?.instructor === instructor) &&
        (!status || l.status === status) &&
        (!result || eventsFor(l.id).some((e) => e.calendar?.result === result)),
    )
    .sort((a, b) =>
      `${a.slot?.date ?? "9999"}${a.slot?.start ?? ""}`.localeCompare(
        `${b.slot?.date ?? "9999"}${b.slot?.start ?? ""}`,
      ),
    );
  const allChangesSource =
    !searched && allChangesOverride ? allChangesOverride.events : data.events;
  const filteredEvents = allChangesSource
    .filter((e) => {
      const lesson = data.lessons.find((l) => l.id === e.lessonId);
      return (
        (!searched || (!!customerId && e.customerId === customerId)) &&
        (!instructor ||
          [
            e.before?.instructor,
            e.after?.instructor,
            lesson?.slot?.instructor,
          ].includes(instructor)) &&
        (!status || lesson?.status === status) &&
        (!result || e.calendar?.result === result)
      );
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  const groups = new Map<string, HistoryEvent[]>();
  filteredEvents.forEach((e) => {
    const key = e.operationId ?? e.id;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  });
  const search = (value: string) => {
    const q = value.trim();
    if (/^[\d\s+()-]+$/.test(q) && q.replace(/\D/g, "").length < 3) {
      setValidation("Enter at least 3 phone digits, or part of a name.");
      return;
    }
    setValidation("");
    setOpened(new Set());
    setOpenCalendar(undefined);
    if (onSearch) {
      void onSearch(q);
      return;
    }
    setLocalSearched(q);
    const found = q
      ? data.customers.filter(
          (c) =>
            c.name.toLowerCase().includes(q.toLowerCase()) ||
            c.phone
              .replace(/\D/g, "")
              .includes(q.replace(/\D/g, "") || "no-phone"),
        )
      : [];
    setLocalCustomerId(found.length === 1 ? found[0].id : undefined);
  };
  const clear = () => {
    setQuery("");
    setLocalSearched("");
    setLocalCustomerId(undefined);
    setInstructor("");
    setStatus("");
    setResult("");
    setValidation("");
    setOpened(new Set());
    setOpenCalendar(undefined);
    onClearAll?.(tab);
  };
  const personCell = (
    person: Lesson["heldBy"],
    source?: string,
    absent = false,
  ) =>
    absent ? (
      "—"
    ) : (
      <>
        <strong>{personName(person)}</strong>
        <small>{source || "Not identified"}</small>
      </>
    );
  const batchOthers = (event: HistoryEvent) =>
    event.operationId
      ? new Set(
          data.events
            .filter(
              (e) =>
                e.operationId === event.operationId &&
                e.lessonId &&
                e.lessonId !== event.lessonId,
            )
            .map((e) => e.lessonId),
        ).size
      : 0;
  const eventRow = (event: HistoryEvent) => (
    <Fragment key={event.id}>
      <tr>
        <td>
          {timestampLabel(event.at)}
          <small>IST</small>
        </td>
        <td>
          <strong>{event.event}</strong>
          {event.legacy && <small>Recorded before history started</small>}
        </td>
        <td>
          <SlotChange event={event} />
        </td>
        <td>
          <InstructorChange event={event} />
        </td>
        <td>{personName(event.actor)}</td>
        <td>{event.source || "Not identified"}</td>
        <td>{event.reason || "—"}</td>
        <td>{event.additionalContext || "—"}</td>
        <td>{event.causedBy || "—"}</td>
        <td>
          {event.calendar || event.calendarLookup ? (
            <>
              {event.calendar && <Badge value={event.calendar.result} />}
              <button
                className="lh-link lh-calendar-button"
                type="button"
                aria-expanded={openCalendar === event.id}
                disabled={calendarLoadingId === event.id}
                onClick={async () => {
                  if (openCalendar === event.id) {
                    setOpenCalendar(undefined);
                    return;
                  }
                  if (!event.calendar && onViewCalendar) {
                    await onViewCalendar(event);
                  }
                  setOpenCalendar(event.id);
                }}
              >
                {calendarLoadingId === event.id
                  ? "Loading calendar..."
                  : openCalendar === event.id
                    ? "Hide calendar"
                    : "View calendar"}
              </button>
            </>
          ) : (
            "—"
          )}
        </td>
        <td>
          {batchOthers(event) ? `${batchOthers(event)} other classes` : "—"}
        </td>
      </tr>
      {openCalendar === event.id && (
        <tr>
          <td colSpan={11} className="lh-calendar-cell">
            <CalendarSnapshot event={event} />
          </td>
        </tr>
      )}
    </Fragment>
  );
  const changeRow = (
    event: HistoryEvent,
    key: string,
    grouped?: HistoryEvent[],
  ) => {
    const people = [
      ...new Set((grouped ?? [event]).map((e) => e.customerId).filter(Boolean)),
    ];
    const purchases = [
      ...new Set(
        (grouped ?? [event]).map((e) => {
          const fromOverride =
            allChangesOverride?.purchaseLabels?.get(e.purchaseId ?? "") ||
            allChangesOverride?.purchaseLabels?.get(e.lessonId ?? "");
          return fromOverride || purchaseLabel(data, e.purchaseId);
        }),
      ),
    ];
    const lesson = data.lessons.find((l) => l.id === event.lessonId);
    const singleLessonLabel =
      lesson?.number ||
      (lesson ? "Hold" : allChangesOverride?.lessonLabels?.get(event.lessonId ?? "")) ||
      "—";
    return (
      <tr key={key}>
        <td>
          {grouped ? (
            <button
              type="button"
              className="lh-expand"
              aria-expanded={opened.has(key)}
              onClick={() => toggle(key)}
            >
              {opened.has(key) ? (
                <ChevronDown size={16} />
              ) : (
                <ChevronRight size={16} />
              )}
              <span>{timestampLabel(event.at)}</span>
            </button>
          ) : (
            timestampLabel(event.at)
          )}
        </td>
        <td>
          <strong>{event.event}</strong>
        </td>
        <td>
          {people.length > 1
            ? `${people.length} customers`
            : allChangesOverride?.customerNames?.get(event.customerId ?? "") ||
              data.customers.find((c) => c.id === event.customerId)?.name ||
              "—"}
        </td>
        <td>
          {purchases.length > 1
            ? `${purchases.length} purchases`
            : purchases[0]}
        </td>
        <td>
          {grouped
            ? `${new Set(grouped.map((e) => e.lessonId).filter(Boolean)).size} classes`
            : singleLessonLabel}
        </td>
        <td>
          {grouped ? "Open to see each slot" : <SlotChange event={event} />}
        </td>
        <td>
          {grouped &&
          new Set(
            grouped.map(
              (e) => `${e.before?.instructor}|${e.after?.instructor}`,
            ),
          ).size > 1 ? (
            "Multiple instructors"
          ) : (
            <InstructorChange event={event} />
          )}
        </td>
        <td>{personName(event.actor)}</td>
        <td>{event.source || "Not identified"}</td>
        <td>{event.reason || "—"}</td>
        <td>{event.additionalContext || "—"}</td>
      </tr>
    );
  };
  return (
    <main className="lh-page">
      <header className="lh-header">
        <div>
          <Link className="lh-back" to="/admin">
            <ArrowLeft size={16} /> Admin console
          </Link>
          <div className="lh-title">
            <span className="lh-title-icon">
              <History size={24} />
            </span>
            <h1>Lesson History</h1>
          </div>
          <p>
            The full story of a lesson, from its first hold to its last change.
          </p>
        </div>
      </header>
      {banner === undefined ? (
        <aside className="lh-preview">
          <strong>Design preview · sample data</strong>
          <span>
            Explore the layout with fictional customers. Live history will be
            connected after the data work is ready.
          </span>
        </aside>
      ) : (
        banner
      )}
      <form
        className="lh-filters"
        onSubmit={(e) => {
          e.preventDefault();
          search(query);
        }}
      >
        <label className="lh-search-label">
          Phone or customer name
          <div className="lh-search-input">
            <Search size={18} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search name or phone"
            />
          </div>
        </label>
        <label>
          Instructor
          <select
            value={instructor}
            onChange={(e) => {
              setInstructor(e.target.value);
              onInstructorFilterChange?.(e.target.value, tab);
            }}
          >
            <option value="">Any instructor</option>
            {instructors.map((i) => (
              <option key={i}>{i}</option>
            ))}
          </select>
        </label>
        <label>
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">Any status</option>
            {statuses.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Calendar result
          <select
            value={result}
            onChange={(e) => {
              setResult(e.target.value);
              onResultFilterChange?.(e.target.value, tab);
            }}
          >
            <option value="">Any result</option>
            {resultOptions.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        <button className="lh-primary" type="submit">
          Search
        </button>
        <button className="lh-secondary" type="button" onClick={clear}>
          Clear
        </button>
        {onRefresh && (
          <button
            className="lh-secondary lh-refresh"
            type="button"
            disabled={loading || (!customer && !searched && tab !== "changes")}
            onClick={() => void onRefresh(tab, instructor)}
            title="Reload latest schedule & change history"
          >
            <RefreshCw size={15} className={loading ? "lh-spin" : undefined} />
            Refresh
          </button>
        )}
      </form>
      {validation && (
        <p role="alert" className="lh-error">
          {validation}
        </p>
      )}
      {loadError && (
        <p role="alert" className="lh-error">
          {loadError}
        </p>
      )}
      {showSamples && (
        <div className="lh-samples">
          <span>Try a sample:</span>
          {data.customers.map((c) => (
            <button
              type="button"
              key={c.id}
              onClick={() => {
                setQuery(c.name);
                search(c.name);
              }}
            >
              {c.name}
              <ArrowUpRight size={12} />
            </button>
          ))}
          <span>
            Anita: lesson history · Meera: multiple purchases · Ravi: calendar
            disputes
          </span>
        </div>
      )}
      {loading && (
        <section className="lh-empty" role="status">
          <h2>Loading lesson history…</h2>
          <p>Fetching customer purchases, events, and logs.</p>
        </section>
      )}
      {!loading && searched && !customer && (
        <section className="lh-empty" role="status">
          <h2>
            {matches.length
              ? "More than one customer matches. Choose one."
              : "No customer found. Check the phone number or name."}
          </h2>
          {matches.map((c) => (
            <button
              className="lh-secondary"
              type="button"
              key={c.id}
              onClick={() => {
                if (onPickCustomer) {
                  void onPickCustomer(c.id);
                } else {
                  setLocalCustomerId(c.id);
                }
              }}
            >
              {c.name} · {phoneLabel(c.phone)}
            </button>
          ))}
        </section>
      )}
      {customer && (
        <CustomerSummary
          data={data}
          customerId={customer.id}
          phone={phoneLabel(customer.phone)}
        />
      )}
      <div className="lh-tabs" role="tablist" aria-label="History view">
        <button
          role="tab"
          type="button"
          aria-selected={tab === "lessons"}
          aria-controls="lesson-history-panel"
          id="lessons-tab"
          onClick={() => {
            setTab("lessons");
            setOpenCalendar(undefined);
            onTabChange?.("lessons", instructor);
          }}
        >
          Lessons {customer && <span>{lessonsForCustomer.length}</span>}
        </button>
        <button
          role="tab"
          type="button"
          aria-selected={tab === "changes"}
          aria-controls="lesson-history-panel"
          id="changes-tab"
          onClick={() => {
            setTab("changes");
            setOpenCalendar(undefined);
            onTabChange?.("changes", instructor);
          }}
        >
          All changes
        </button>
        <span>
          <SlidersHorizontal size={14} /> Filters apply to this view
        </span>
      </div>
      <section
        id="lesson-history-panel"
        role="tabpanel"
        aria-labelledby={tab === "lessons" ? "lessons-tab" : "changes-tab"}
      >
        {searched && !customer ? (
          <div className="lh-empty" role="status">
            {matches.length > 1
              ? "Choose a customer above to see their history."
              : "Search for another customer to see their history."}
          </div>
        ) : tab === "lessons" ? (
          !customer ? (
            <div className="lh-empty">
              <History size={32} />
              <h2>Start with a customer</h2>
              <p>
                Enter a phone number or name to see all lessons for that
                customer.
              </p>
              <p>
                Or open All changes to investigate an instructor’s activity.
              </p>
            </div>
          ) : (
            <div className="lh-table-card">
              <div className="lh-table-caption">
                Showing {filteredLessons.length} of {lessonsForCustomer.length}{" "}
                lessons and holds<span>Open a row to see its full history</span>
              </div>
              {!filteredLessons.length ? (
                <div className="lh-empty">No lessons match these filters.</div>
              ) : (
                <div className="lh-table-scroll">
                  <table className="lh-lessons">
                    <thead>
                      <tr>
                        {[
                          "",
                          "Date",
                          "Time",
                          "Course",
                          "Class",
                          "KAM",
                          "Status",
                          "Pickup",
                          "Held by",
                          "Confirmed by",
                          "Changes",
                        ].map((h, i) => (
                          <th
                            key={i}
                            scope="col"
                            className={
                              h === "Changes" ? "lh-changes-head" : undefined
                            }
                          >
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredLessons.map((lesson) => {
                        const history = eventsFor(lesson.id),
                          counts = changeCounts(history),
                          expanded = opened.has(lesson.id);
                        return (
                          <Fragment key={lesson.id}>
                            <tr
                              className={`lh-lesson-row ${expanded ? "is-open" : ""}`}
                              onClick={() => toggle(lesson.id)}
                            >
                              <td>
                                <button
                                  type="button"
                                  aria-label={`${expanded ? "Close" : "Open"} ${purchaseLabel(data, lesson.purchaseId)} ${lesson.number || "hold"} history`}
                                  aria-expanded={expanded}
                                  aria-controls={`log-${lesson.id}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    toggle(lesson.id);
                                  }}
                                >
                                  {expanded ? (
                                    <ChevronDown size={18} />
                                  ) : (
                                    <ChevronRight size={18} />
                                  )}
                                </button>
                              </td>
                              <td>
                                <strong>
                                  {lesson.slot
                                    ? dateLabel(lesson.slot.date)
                                    : "Not scheduled"}
                                </strong>
                              </td>
                              <td>
                                <strong>
                                  {lesson.slot
                                    ? `${lesson.slot.start}–${lesson.slot.end}`
                                    : "—"}
                                </strong>
                              </td>
                              <td>
                                <strong>
                                  {lesson.purchaseId
                                    ? purchaseLabel(data, lesson.purchaseId)
                                    : lesson.courseName || "—"}
                                </strong>
                              </td>
                              <td>
                                <strong>{lesson.number || "—"}</strong>
                              </td>
                              <td>
                                <strong>{lesson.kam || "—"}</strong>
                              </td>
                              <td>
                                <Badge value={lesson.status} />
                              </td>
                              <td>{lesson.pickup || "—"}</td>
                              <td>
                                {personCell(
                                  lesson.heldBy,
                                  lesson.heldSource,
                                  lesson.neverHeld,
                                )}
                              </td>
                              <td>
                                {personCell(
                                  lesson.confirmedBy,
                                  lesson.confirmedSource,
                                  [
                                    "hold",
                                    "hold removed",
                                    "not scheduled",
                                  ].includes(lesson.status),
                                )}
                              </td>
                              <td className="lh-changes-cell">
                                {counts.reschedules > 0 && (
                                  <span>
                                    Rescheduled <b>{counts.reschedules}</b>
                                  </span>
                                )}
                                {counts.instructors > 0 && (
                                  <span>
                                    Instructor changed{" "}
                                    <b>{counts.instructors}</b>
                                  </span>
                                )}
                                {!counts.reschedules &&
                                  !counts.instructors &&
                                  "—"}
                              </td>
                            </tr>
                            {expanded && (
                              <tr>
                                <td colSpan={11} className="lh-log-cell">
                                  <div
                                    id={`log-${lesson.id}`}
                                    className="lh-log"
                                  >
                                    <h3>
                                      {lesson.number
                                        ? `${purchaseLabel(data, lesson.purchaseId)} · ${lesson.number}`
                                        : "Hold"}{" "}
                                      · full log <span>Oldest first · IST</span>
                                    </h3>
                                    {lesson.legacy && (
                                      <p className="lh-history-note">
                                        Recorded before history started. Some
                                        details are not identified.
                                      </p>
                                    )}
                                    {!history.length ? (
                                      <p>
                                        No history available for this lesson
                                        yet.
                                      </p>
                                    ) : (
                                      <div className="lh-table-scroll">
                                        <table className="lh-event-table">
                                          <thead>
                                            <tr>
                                              {[
                                                "When",
                                                "Event",
                                                "Class slot",
                                                "Instructor",
                                                "Done by",
                                                "From where",
                                                "Reason",
                                                "Additional context",
                                                "Caused by",
                                                "Calendar at that time",
                                                "Changed along with",
                                              ].map((h) => (
                                                <th key={h} scope="col">
                                                  {h}
                                                </th>
                                              ))}
                                            </tr>
                                          </thead>
                                          <tbody>{history.map(eventRow)}</tbody>
                                        </table>
                                      </div>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )
        ) : (
          <div className="lh-table-card">
            <div className="lh-table-caption">
              Showing {groups.size} changes, newest first
              <span>Actions affecting several classes are grouped</span>
            </div>
            {!groups.size ? (
              <div className="lh-empty">
                No changes found. Try different filters.
              </div>
            ) : (
              <div className="lh-table-scroll">
                <table className="lh-all-changes">
                  <thead>
                    <tr>
                      {[
                        "When",
                        "Event",
                        "Customer",
                        "Course",
                        "Classes",
                        "Class slot",
                        "Instructor",
                        "Done by",
                        "From where",
                        "Reason",
                        "Additional context",
                      ].map((h) => (
                        <th key={h} scope="col">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {[...groups.entries()].map(([key, group]) => (
                      <Fragment key={key}>
                        {changeRow(
                          group[0],
                          key,
                          group.length > 1 ? group : undefined,
                        )}
                        {group.length > 1 && opened.has(key) && (
                          <tr>
                            <td colSpan={11} className="lh-group-cell">
                              <table className="lh-all-changes">
                                <caption>
                                  Classes in this action matching the current
                                  filters
                                </caption>
                                <thead>
                                  <tr>
                                    {[
                                      "When",
                                      "Event",
                                      "Customer",
                                      "Course",
                                      "Class",
                                      "Class slot",
                                      "Instructor",
                                      "Done by",
                                      "From where",
                                      "Reason",
                                      "Additional context",
                                    ].map((h) => (
                                      <th key={h}>{h}</th>
                                    ))}
                                  </tr>
                                </thead>
                                <tbody>
                                  {group.map((e) => changeRow(e, e.id))}
                                </tbody>
                              </table>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </section>
      <footer className="lh-footer">
        {showSamples
          ? "Read-only history · Sample dates are in November 2026 · All times are IST"
          : "Read-only history · Connected to Supabase · All times are IST"}
      </footer>
    </main>
  );
}

function CustomerSummary({
  data,
  customerId,
  phone,
}: {
  data: HistoryData;
  customerId: string;
  phone: string;
}) {
  const customer = data.customers.find((c) => c.id === customerId)!;
  const purchases = data.purchases.filter((p) => p.customerId === customerId);
  const lessons = data.lessons.filter((l) => l.customerId === customerId);
  const events = data.events.filter((e) => e.customerId === customerId);
  const counts = changeCounts(events);
  const bought = purchases
    .filter((p) => !p.excludedFromBought)
    .reduce((n, p) => n + p.bought, 0);
  // Upgraded demo lessons remain visible, but are excluded from aggregate
  // lesson counts alongside their purchase to avoid counting a credited lesson twice.
  const excludedPurchases = new Set(
    purchases.filter((p) => p.excludedFromBought).map((p) => p.id),
  );
  const count = (status: string) =>
    lessons.filter(
      (l) => !excludedPurchases.has(l.purchaseId ?? "") && l.status === status,
    ).length;
  const notScheduled = Math.max(
    0,
    bought -
      count("completed") -
      count("upcoming") -
      count("ongoing") -
      count("paused"),
  );
  const totals = purchases.reduce(
    (a, p) => ({ agreed: a.agreed + p.agreed, paid: a.paid + p.paid }),
    { agreed: 0, paid: 0 },
  );
  return (
    <section className="lh-summary" aria-label="Customer summary">
      <div className="lh-summary-heading">
        <div className="lh-customer">
          <span className="lh-avatar">
            {customer.name
              .replace(/\([^)]*\)/g, " ")
              .trim()
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 3)
              .map((s) => s[0].toUpperCase())
              .join("") || "?"}
          </span>
          <div>
            <h2>
              {customer.name} <span>{phone}</span>
            </h2>
            <p>
              {purchases.length === 1
                ? `${purchases[0].name} · sold by ${personName(purchases[0].soldBy)}, ${dateLabel(purchases[0].soldAt)}`
                : `${purchases.length} purchases · totals across all lessons and holds`}
            </p>
          </div>
        </div>
        <div className="lh-money">
          <span>
            {money(totals.agreed)} <small>agreed</small>
          </span>
          <span>
            {money(totals.paid)} <small>paid</small>
          </span>
          <span className={totals.agreed > totals.paid ? "lh-due" : ""}>
            {money(Math.max(0, totals.agreed - totals.paid))} <small>due</small>
          </span>
        </div>
      </div>
      {purchases.length > 1 && (
        <div className="lh-table-scroll">
          <table className="lh-purchases">
            <caption>
              Purchase breakdown — upgraded demos remain visible; their lessons
              are counted in the course totals only.
            </caption>
            <thead>
              <tr>
                {[
                  "Course",
                  "Sold by",
                  "Agreed",
                  "Paid",
                  "Due",
                  "Bought",
                  "Completed",
                  "Upcoming",
                  "Paused",
                  "Not scheduled",
                  "Open holds",
                  "Reschedules",
                  "Instructor changes",
                ].map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {purchases.map((p) => {
                const pl = lessons.filter((l) => l.purchaseId === p.id),
                  pe = events.filter((e) => e.purchaseId === p.id),
                  pc = changeCounts(pe),
                  c = (s: string) => pl.filter((l) => l.status === s).length;
                return (
                  <tr key={p.id}>
                    <td>
                      <strong>{purchaseLabel(data, p.id)}</strong>
                      {p.excludedFromBought && (
                        <>
                          <Badge value="Upgraded" />
                          <small>Included in course lesson totals</small>
                        </>
                      )}
                    </td>
                    <td>
                      {personName(p.soldBy)}
                      <small>{dateLabel(p.soldAt)}</small>
                    </td>
                    <td>{money(p.agreed)}</td>
                    <td>{money(p.paid)}</td>
                    <td>{money(Math.max(0, p.agreed - p.paid))}</td>
                    <td>{p.bought}</td>
                    <td>{c("completed")}</td>
                    <td>{c("upcoming")}</td>
                    <td>{c("paused")}</td>
                    <td>
                      {Math.max(
                        0,
                        p.bought -
                          c("completed") -
                          c("upcoming") -
                          c("paused") -
                          c("ongoing"),
                      )}
                    </td>
                    <td>{c("hold")}</td>
                    <td>{pc.reschedules}</td>
                    <td>{pc.instructors}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th colSpan={2}>Total</th>
                <td>{money(totals.agreed)}</td>
                <td>{money(totals.paid)}</td>
                <td>{money(Math.max(0, totals.agreed - totals.paid))}</td>
                <td>{bought}</td>
                <td>{count("completed")}</td>
                <td>{count("upcoming")}</td>
                <td>{count("paused")}</td>
                <td>{notScheduled}</td>
                <td>{count("hold")}</td>
                <td>{counts.reschedules}</td>
                <td>{counts.instructors}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      <div className="lh-stats">
        {[
          [bought, "Bought"],
          [count("completed"), "Completed"],
          [count("upcoming"), "Upcoming"],
          [count("paused"), "Paused"],
          [notScheduled, "Not scheduled"],
          [count("hold"), "Open holds"],
          [counts.reschedules, "Reschedules"],
          [counts.instructors, "Instructor changes"],
        ].map(([n, label]) => (
          <div key={label}>
            <strong>{n}</strong>
            <span>{label}</span>
          </div>
        ))}
      </div>
      {purchases.length === 1 && counts.reschedules > 0 && (
        <p className="lh-summary-note">
          Reschedules by cause:{" "}
          {["Customer", "Instructor", "Ops", "System"]
            .map(
              (cause) =>
                `${events.filter((e) => ["Rescheduled", "Slot and instructor changed"].includes(e.event) && e.causedBy === cause).length} ${cause.toLowerCase()}`,
            )
            .join(" · ")}
        </p>
      )}
    </section>
  );
}
