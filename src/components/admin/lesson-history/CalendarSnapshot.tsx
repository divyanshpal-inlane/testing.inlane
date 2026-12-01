import { useState } from "react";

import {
  type CalendarBlock,
  type HistoryEvent,
  intervalPosition,
  minuteOfDay,
  personName,
  slotLabel,
  timestampLabel,
} from "./model";

export default function CalendarSnapshot({ event }: { event: HistoryEvent }) {
  const [wholeDay, setWholeDay] = useState(false);
  const snapshot = event.calendar;
  const target = event.after ?? event.before;
  if (!snapshot || !target) return null;
  if (snapshot.result === "We can't confirm")
    return (
      <section
        className="lh-calendar lh-unknown"
        aria-label="Calendar history unavailable"
      >
        <strong>We can’t confirm this calendar</strong>
        <p>
          {snapshot.note ||
            "There is not enough history to reconstruct this day."}
        </p>
        <p>
          {target.instructor} · {slotLabel(target)} · as of{" "}
          {timestampLabel(event.at)} IST
        </p>
      </section>
    );
  const outside =
    minuteOfDay(target.start) < 300 || minuteOfDay(target.end) > 1200;
  const from = wholeDay || outside ? 0 : 300,
    to = wholeDay || outside ? 1440 : 1200;
  const ticks = Array.from(
    { length: (to - from) / 60 + 1 },
    (_, i) => from + i * 60,
  );
  const atTime = snapshot.blocks.filter((b) => b.timing !== "after");
  const later = snapshot.blocks.filter((b) => b.timing === "after");
  const entries: CalendarBlock[] = [
    {
      id: "this-class",
      label: "This class",
      start: target.start,
      end: target.end,
      kind: "booked",
    },
    ...atTime,
  ];
  const clock = (minute: number) =>
    minute === 1440
      ? "12 AM (+1d)"
      : `${Math.floor(minute / 60) % 12 || 12} ${minute < 720 ? "AM" : "PM"}`;
  return (
    <section
      className="lh-calendar"
      aria-label="Calendar at the time of this event"
    >
      <div className="lh-calendar-heading">
        <div>
          <strong>
            {target.instructor} · {slotLabel(target)}
          </strong>
          <p>As it looked on {timestampLabel(event.at)} IST</p>
        </div>
        <button
          type="button"
          className="lh-link"
          onClick={() => setWholeDay(!wholeDay)}
          disabled={outside}
        >
          {wholeDay || outside ? "Show 5 AM–8 PM" : "Show full day"}
        </button>
      </div>
      <div className="lh-legend">
        <span>
          <i className="lh-dot target" />
          This class
        </span>
        <span>
          <i className="lh-dot booked" />
          Booked
        </span>
        <span>
          <i className="lh-dot hold" />
          Hold
        </span>
        <span>
          <i className="lh-dot unavailable" />
          Unavailable
        </span>
        <span>All times IST · scroll for the full timeline</span>
      </div>
      <div
        className="lh-timeline-scroll"
        // Keyboard users need to focus this scrollable timeline to pan it.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        tabIndex={0}
        role="region"
        aria-label="Hourly calendar timeline"
      >
        <div
          className="lh-timeline"
          style={{ minWidth: ((to - from) / 60) * 78 + 190 }}
        >
          <div className="lh-timeline-axis">
            <span>Time (IST)</span>
            <div>
              {ticks.map((t) => (
                <span
                  key={t}
                  style={{ left: `${((t - from) / (to - from)) * 100}%` }}
                >
                  {clock(t)}
                </span>
              ))}
            </div>
          </div>
          {entries.map((block, i) => {
            const position = intervalPosition(block.start, block.end, from, to);
            return (
              <div className="lh-timeline-row" key={block.id}>
                <div className="lh-lane-label">
                  <strong>{block.label}</strong>
                  <span>
                    {block.start}–{block.end}
                  </span>
                </div>
                <div className="lh-track">
                  {ticks.map((t) => (
                    <i
                      key={t}
                      className="lh-gridline"
                      style={{ left: `${((t - from) / (to - from)) * 100}%` }}
                    />
                  ))}
                  {position ? (
                    <div
                      data-start={block.start}
                      data-end={block.end}
                      className={`lh-time-block ${i === 0 ? "target" : block.kind}`}
                      style={{
                        left: `${position.left}%`,
                        width: `${position.width}%`,
                      }}
                      title={`${block.label}: ${block.start}–${block.end} IST`}
                    >
                      <span>{block.start}</span>
                      <span>{block.end}</span>
                    </div>
                  ) : (
                    <span className="lh-outside">
                      Outside this view · select Show full day
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <p className="lh-calendar-note">
        Each block uses its exact time and duration. Other time was open in this
        snapshot; this class is shown separately from existing bookings.
      </p>
      {atTime
        .filter((b) => b.kind === "unavailable")
        .map((b) => (
          <p className="lh-block-note" key={b.id}>
            <strong>
              {b.label} · {b.start}–{b.end}
            </strong>{" "}
            — added{" "}
            {b.addedAt ? timestampLabel(b.addedAt) : "at an unknown time"} by{" "}
            {personName(b.addedBy)}.{" "}
            {b.timing === "before"
              ? "Before this booking or move."
              : "Timing relative to this action is not identified."}
          </p>
        ))}
      {later.map((b) => (
        <p className="lh-block-note lh-later" key={b.id}>
          <strong>
            Added later: {b.label} · {b.start}–{b.end}
          </strong>{" "}
          — {b.addedAt ? timestampLabel(b.addedAt) : "Time not identified"},{" "}
          {personName(b.addedBy)}. This block was added after this action and is
          not drawn as a block that existed then.
        </p>
      ))}
    </section>
  );
}
