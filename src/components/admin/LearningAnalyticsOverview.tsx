import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { fetchLearningAnalyticsOverview } from "@/queries/learningAnalytics";

const ranges = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 0, label: "All time" },
];

const formatActiveTime = (milliseconds: number) => {
  const minutes = Math.round(milliseconds / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes
    ? `${hours} hr ${remainingMinutes} min`
    : `${hours} hr`;
};

export default function LearningAnalyticsOverview({
  cacheKey,
  course,
  lesson,
}: {
  cacheKey: string;
  course: string;
  lesson: string;
}) {
  const [days, setDays] = useState(30);
  const overview = useQuery({
    queryKey: ["learningAnalyticsOverview", cacheKey, days, course, lesson],
    queryFn: () => fetchLearningAnalyticsOverview(days, course, lesson),
    retry: false,
  });
  const data = overview.data;
  const maxDaily = Math.max(
    1,
    ...(data?.daily.map((item) => item.video_sessions + item.quiz_sessions) ??
      []),
  );
  const linePoints = (kind: "video_sessions" | "quiz_sessions") =>
    (data?.daily ?? [])
      .map((item, index) => {
        const x =
          data!.daily.length < 2
            ? 55
            : 10 + (index / (data!.daily.length - 1)) * 90;
        const y = 92 - (item[kind] / maxDaily) * 82;
        return `${x},${y}`;
      })
      .join(" ");
  const maxContent = Math.max(
    1,
    ...(data?.content.map((item) => item.sessions) ?? []),
  );
  const quizOutcomeTotal = data ? data.correct + data.wrong + data.timeouts : 0;

  return (
    <section className="space-y-4" aria-label="Learning usage overview">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">Learning activity</h2>
          <p className="text-sm text-gray-600">
            Recorded video and quiz sessions. A session is one visit; returning
            to the same item creates another session.
          </p>
          <p className="text-xs text-gray-500">
            All time includes every recorded session; its trend chart shows the
            latest 30 days. Choose a course or lesson below to narrow this view.
          </p>
          <p className="text-xs text-gray-500">
            Activity metrics count sessions started in the selected date range.
          </p>
        </div>
        <div className="flex flex-wrap gap-2" aria-label="Date range">
          {ranges.map((range) => (
            <button
              key={range.days}
              type="button"
              aria-pressed={days === range.days}
              onClick={() => setDays(range.days)}
              className={`rounded-md border px-3 py-2 text-sm ${days === range.days ? "border-violet-600 bg-violet-600 text-white" : "bg-white hover:bg-gray-50"}`}
            >
              {range.label}
            </button>
          ))}
        </div>
      </div>

      {overview.isPending ? (
        <p role="status">Loading learning overview…</p>
      ) : overview.isError ? (
        <p role="alert" className="rounded-lg bg-red-50 p-4 text-red-800">
          Unable to load the learning overview. Apply the latest learning
          analytics migration, then refresh.
        </p>
      ) : data ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
            {[
              {
                label: "Recorded sessions",
                value: data.total_sessions,
                note: "Video and quiz visits",
              },
              {
                label: "Active learners",
                value: data.active_learners,
                note: "Distinct learners with a session",
              },
              {
                label: "Video sessions",
                value: data.video_sessions,
                note: "Visits to lesson videos",
              },
              {
                label: "Quiz sessions",
                value: data.quiz_sessions,
                note: "Visits to lesson quizzes",
              },
              {
                label: "Completed sessions",
                value: data.completed_sessions,
                note: "Video 90% watched in one visit or quiz finished",
              },
              {
                label: "First try accuracy",
                value: data.first_total
                  ? `${Math.round((data.first_correct / data.first_total) * 100)}%`
                  : "—",
                note: `${data.first_correct} correct out of ${data.first_total} first answers`,
              },
              {
                label: "Active learning time",
                value: formatActiveTime(data.active_ms),
                note: "Visible, active time in video and quiz sessions",
              },
              {
                label: "Video plays",
                value: data.video_plays,
                note: "Play or resume actions",
              },
              {
                label: "Pauses · seeks · errors",
                value: `${data.video_pauses} · ${data.video_seeks} · ${data.video_errors}`,
                note: "Video counts in that order",
              },
              {
                label: "Average video watched",
                value: `${Math.round(data.avg_video_coverage * 100)}%`,
                note: "Average per video visit; visits are not combined",
              },
            ].map((item) => (
              <div key={item.label} className="rounded-xl border bg-white p-4">
                <p className="text-sm text-gray-600">{item.label}</p>
                <p className="mt-1 text-3xl font-semibold">
                  {item.value.toLocaleString()}
                </p>
                <p className="mt-1 text-xs text-gray-500">{item.note}</p>
              </div>
            ))}
          </div>
          <article className="rounded-xl border bg-white p-5">
            <h3 className="font-semibold">
              Completion across enrolled learners
            </h3>
            <p className="mt-1 text-xs text-gray-500">
              Current enrollments and all recorded history; these bars are not
              limited by the activity date range.
            </p>
            <div className="mt-4 space-y-4">
              {[
                {
                  label: "Videos watched at least 90%",
                  completed: data.completed_videos,
                  assigned: data.assigned_videos,
                  color: "bg-violet-600",
                },
                {
                  label: "Quizzes finished",
                  completed: data.completed_quizzes,
                  assigned: data.assigned_quizzes,
                  color: "bg-teal-600",
                },
              ].map((item) => {
                const percent = item.assigned
                  ? Math.round((item.completed / item.assigned) * 100)
                  : 0;
                return (
                  <div key={item.label}>
                    <div className="mb-1 flex flex-wrap justify-between gap-2 text-sm">
                      <span>{item.label}</span>
                      <span className="text-gray-600">
                        {item.completed.toLocaleString()} /{" "}
                        {item.assigned.toLocaleString()} assigned · {percent}%
                      </span>
                    </div>
                    <div
                      className="h-3 overflow-hidden rounded-full bg-gray-100"
                      role="progressbar"
                      aria-label={item.label}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                    >
                      <div
                        className={`h-full ${item.color}`}
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </article>
          <div className="grid gap-4 lg:grid-cols-2">
            <article className="rounded-xl border bg-white p-5">
              <h3 className="font-semibold">Daily learning sessions</h3>
              <div
                className="mt-3 h-48 w-full"
                role="img"
                aria-label={`Daily video and quiz session counts, from 0 to ${maxDaily} sessions per day`}
              >
                <svg
                  viewBox="0 0 110 100"
                  preserveAspectRatio="none"
                  className="h-full w-full overflow-visible"
                >
                  {[10, 38, 66, 92].map((y, index) => {
                    const value = Math.round(maxDaily * (1 - index / 3));
                    return (
                      <g key={y}>
                        <line
                          x1="10"
                          x2="100"
                          y1={y}
                          y2={y}
                          stroke="#e5e7eb"
                          strokeWidth="0.5"
                        />
                        <text x="0" y={y + 1.5} fontSize="3" fill="#6b7280">
                          {value}
                        </text>
                      </g>
                    );
                  })}
                  {data.daily.length > 1 && (
                    <>
                      <polyline
                        points={linePoints("video_sessions")}
                        fill="none"
                        stroke="#7c3aed"
                        strokeWidth="1.8"
                        vectorEffect="non-scaling-stroke"
                      />
                      <polyline
                        points={linePoints("quiz_sessions")}
                        fill="none"
                        stroke="#0d9488"
                        strokeWidth="1.8"
                        vectorEffect="non-scaling-stroke"
                      />
                    </>
                  )}
                  {data.daily.map((item, index) => {
                    const x =
                      data.daily.length < 2
                        ? 55
                        : 10 + (index / (data.daily.length - 1)) * 90;
                    return (
                      <g key={item.day}>
                        <circle
                          cx={x}
                          cy={92 - (item.video_sessions / maxDaily) * 82}
                          r="1.2"
                          fill="#7c3aed"
                        />
                        <circle
                          cx={x}
                          cy={92 - (item.quiz_sessions / maxDaily) * 82}
                          r="1.2"
                          fill="#0d9488"
                        >
                          <title>
                            {item.day}: {item.video_sessions} videos,{" "}
                            {item.quiz_sessions} quizzes, {item.learners}{" "}
                            learners
                          </title>
                        </circle>
                      </g>
                    );
                  })}
                </svg>
              </div>
              <p className="mt-2 text-xs text-gray-500">
                Vertical scale: visits per day. Hover a point for exact video,
                quiz, and learner counts.
              </p>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500">
                <span>{data.daily[0]?.day}</span>
                <span className="flex gap-4">
                  <span className="text-violet-700">● Videos</span>
                  <span className="text-teal-700">● Quizzes</span>
                </span>
                <span>{data.daily[data.daily.length - 1]?.day}</span>
              </div>
              {data.total_sessions === 0 && (
                <p className="mt-3 text-sm text-gray-500">
                  No recorded sessions in this range.
                </p>
              )}
            </article>
            <article className="rounded-xl border bg-white p-5">
              <h3 className="font-semibold">Quiz answer outcomes</h3>
              <p className="mt-1 text-xs text-gray-500">
                Counts include answers from quiz sessions started in the
                selected date range, including retries.
              </p>
              <div className="mt-4 space-y-4">
                {[
                  {
                    label: "Correct",
                    value: data.correct,
                    color: "bg-green-600",
                  },
                  {
                    label: "Wrong",
                    value: data.wrong,
                    color: "bg-red-500",
                  },
                  {
                    label: "Timed out",
                    value: data.timeouts,
                    color: "bg-amber-500",
                  },
                ].map((item) => (
                  <div key={item.label}>
                    <div className="mb-1 flex justify-between text-sm">
                      <span>{item.label}</span>
                      <span className="text-gray-600">
                        {item.value.toLocaleString()}
                        {quizOutcomeTotal > 0 && (
                          <>
                            {" "}
                            ·{" "}
                            {Math.round((item.value / quizOutcomeTotal) * 100)}%
                          </>
                        )}
                      </span>
                    </div>
                    <div
                      className="h-3 overflow-hidden rounded-full bg-gray-100"
                      role="img"
                      aria-label={`${item.label}: ${item.value} answers`}
                    >
                      <div
                        className={`h-full ${item.color}`}
                        style={{
                          width: `${quizOutcomeTotal ? (item.value / quizOutcomeTotal) * 100 : 0}%`,
                        }}
                      />
                    </div>
                  </div>
                ))}
                {quizOutcomeTotal === 0 && (
                  <p className="text-sm text-gray-500">
                    No quiz answers recorded in this range.
                  </p>
                )}
              </div>
            </article>
            <article className="rounded-xl border bg-white p-5">
              <h3 className="font-semibold">Content with the most sessions</h3>
              <p className="mt-1 text-xs text-gray-500">
                Top 8 items by recorded visits in the selected range. Bar length
                compares session counts.
              </p>
              <div className="mt-4 space-y-4">
                {data.content.map((item) => (
                  <div
                    key={`${item.course_id}/${item.lesson_number}/${item.content_id}`}
                  >
                    <div className="mb-1 flex items-baseline justify-between gap-3 text-sm">
                      <span className="min-w-0 truncate font-medium">
                        <span className="mr-2 text-xs text-gray-500">
                          {item.kind === "video" ? "VIDEO" : "QUIZ"} ·{" "}
                          {item.course_title} · L{item.lesson_number}
                        </span>
                        {item.title}
                      </span>
                      <span className="shrink-0 text-gray-600">
                        {item.sessions} sessions · {item.learners} learners
                      </span>
                    </div>
                    <div
                      className="h-3 overflow-hidden rounded-full bg-violet-100"
                      role="img"
                      aria-label={`${item.title}: ${item.sessions} sessions`}
                    >
                      <div
                        className={`h-full ${item.kind === "video" ? "bg-violet-600" : "bg-teal-600"}`}
                        style={{
                          width: `${(item.sessions / maxContent) * 100}%`,
                        }}
                      />
                    </div>
                  </div>
                ))}
                {data.content.length === 0 && (
                  <p className="text-sm text-gray-500">
                    No recorded sessions in this range.
                  </p>
                )}
              </div>
            </article>
          </div>
          <p className="text-xs text-gray-500">
            Tracking began {new Date(data.tracking_since).toLocaleDateString()}.
          </p>
        </>
      ) : null}
    </section>
  );
}
