import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PREP_GAMES } from "@/constants/prepGames";
import { fetchGameAnalyticsOverview } from "@/queries/gameAnalytics";

const ranges = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 0, label: "All time" },
];

export default function GameAnalyticsOverview({
  cacheKey,
  game,
}: {
  cacheKey: string;
  game: string;
}) {
  const [days, setDays] = useState(30);
  const overview = useQuery({
    queryKey: ["gameAnalyticsOverview", cacheKey, days, game],
    queryFn: () => fetchGameAnalyticsOverview(days, game),
    retry: false,
  });
  const data = overview.data;
  const repeatClicks = data
    ? data.total_launches -
      data.games.reduce((total, item) => total + item.learners, 0)
    : 0;
  const maxLaunches = Math.max(
    1,
    ...(data?.games.map((item) => item.launches) ?? []),
  );
  const maxDaily = Math.max(
    1,
    ...(data?.daily.map((item) => item.launches) ?? []),
  );
  const points = (data?.daily ?? [])
    .map((item, index) => {
      const x =
        data!.daily.length < 2
          ? 55
          : 10 + (index / (data!.daily.length - 1)) * 90;
      const y = 95 - (item.launches / maxDaily) * 85;
      return `${x},${y}`;
    })
    .join(" ");

  return (
    <section className="space-y-4" aria-label="Game usage overview">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold">Game usage</h2>
          <p className="text-sm text-gray-600">
            Play now clicks recorded from Prep. Clicks do not confirm that a
            game loaded.
          </p>
          <p className="text-xs text-gray-500">
            Returning means launching on 2 or more different days. All time
            shows the latest 30 days in the trend.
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
        <p role="status">Loading game usage…</p>
      ) : overview.isError ? (
        <p
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 p-4 text-red-800"
        >
          Unable to load the game usage overview. Apply the latest game
          analytics migration, then refresh.
        </p>
      ) : data ? (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {[
              {
                label: "Play now clicks",
                value: data.total_launches,
                note: "Clicks recorded in Prep",
              },
              {
                label: "Learners who opened a game",
                value: data.unique_learners,
                note: "Distinct learners in this range",
              },
              {
                label: "Returning learners",
                value: data.returning_learners,
                note: `${data.unique_learners ? Math.round((data.returning_learners / data.unique_learners) * 100) : 0}% opened a game on 2+ different days`,
              },
              {
                label: "Repeat clicks",
                value: repeatClicks,
                note: "Clicks after the first click on each game in this range",
              },
            ].map((item) => (
              <Card key={item.label}>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm font-medium text-gray-600">
                    {item.label}
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <p className="text-3xl font-semibold">
                    {item.value.toLocaleString()}
                  </p>
                  <p className="mt-1 text-xs text-gray-500">{item.note}</p>
                </CardContent>
              </Card>
            ))}
          </div>
          <p className="text-xs text-gray-500">
            Tracking has been active since{" "}
            {new Date(data.tracking_since).toLocaleDateString()}.
          </p>
          <p className="text-xs text-gray-500">
            Counts use clicks recorded in the selected date range. Learner
            history below includes all recorded dates.
          </p>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle>Which games were opened?</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <p className="text-xs text-gray-500">
                  Bar length compares Play now clicks across games.
                </p>
                {data.games.map((item) => {
                  const title =
                    PREP_GAMES.find(
                      (entry) => entry.id === item.game_id,
                    )?.title.replace(/:$/, "") ?? item.game_id;
                  return (
                    <div key={item.game_id}>
                      <div className="mb-1 flex items-baseline justify-between gap-2 text-sm">
                        <span className="font-medium">{title}</span>
                        <span className="text-gray-600">
                          {item.launches} launches · {item.learners} learners
                        </span>
                      </div>
                      <div
                        className="h-3 overflow-hidden rounded-full bg-violet-100"
                        role="img"
                        aria-label={`${title}: ${item.launches} launches`}
                      >
                        <div
                          className="h-full rounded-full bg-violet-600"
                          style={{
                            width: `${(item.launches / maxLaunches) * 100}%`,
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
                {data.total_launches === 0 && (
                  <p className="text-sm text-gray-500">
                    No recorded launches in this range.
                  </p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Launches over time</CardTitle>
              </CardHeader>
              <CardContent>
                <div
                  className="h-48 w-full"
                  role="img"
                  aria-label={`Daily Play now clicks, from 0 to ${maxDaily} clicks per day`}
                >
                  <svg
                    viewBox="0 0 110 100"
                    preserveAspectRatio="none"
                    className="h-full w-full overflow-visible"
                  >
                    {[10, 38, 66, 95].map((y, index) => {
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
                      <polyline
                        points={points}
                        fill="none"
                        stroke="#7c3aed"
                        strokeWidth="1.8"
                        vectorEffect="non-scaling-stroke"
                      />
                    )}
                    {data.daily.map((item, index) => {
                      const x =
                        data.daily.length < 2
                          ? 55
                          : 10 + (index / (data.daily.length - 1)) * 90;
                      const y = 95 - (item.launches / maxDaily) * 85;
                      return (
                        <circle
                          key={item.day}
                          cx={x}
                          cy={y}
                          r="1.3"
                          fill="#7c3aed"
                        >
                          <title>
                            {item.day}: {item.launches} launches,{" "}
                            {item.learners} learners
                          </title>
                        </circle>
                      );
                    })}
                  </svg>
                </div>
                <div className="mt-2 flex justify-between text-xs text-gray-500">
                  <span>{data.daily[0]?.day}</span>
                  <span>{data.daily[data.daily.length - 1]?.day}</span>
                </div>
                <p className="mt-2 text-xs text-gray-500">
                  Vertical scale: Play now clicks per day. Each point is one
                  day; hover a point to see clicks and distinct learners.
                </p>
              </CardContent>
            </Card>
          </div>
        </>
      ) : null}
    </section>
  );
}
