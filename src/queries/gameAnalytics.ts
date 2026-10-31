import type { PrepGameId } from "@/constants/prepGames";
import { supabase } from "@/lib/supabaseClient";
import { uuid } from "@/lib/uuid";

export async function recordGameLaunch(gameId: PrepGameId) {
  const { error } = await supabase.rpc("record_game_launch", {
    p_event_id: uuid(),
    p_game_id: gameId,
  });
  if (error) throw error;
}

export interface GameAnalyticsDetail {
  game_id: PrepGameId;
  opens: number;
  first_opened_at: string | null;
  last_opened_at: string | null;
}

export interface GameAnalyticsRow {
  learner_id: string;
  name: string | null;
  phone: string;
  opens: number;
  games_opened: number;
  total_games: number;
  first_opened_at: string | null;
  last_opened_at: string | null;
  games: GameAnalyticsDetail[];
}

export interface GameAnalyticsReport {
  rows: GameAnalyticsRow[];
  total_rows: number;
  tracking_since: string;
}

export interface GameAnalyticsOverview {
  total_launches: number;
  unique_learners: number;
  returning_learners: number;
  games: { game_id: PrepGameId; launches: number; learners: number }[];
  daily: { day: string; launches: number; learners: number }[];
  tracking_since: string;
}

export async function fetchGameAnalyticsOverview(
  days: number,
  game: string,
): Promise<GameAnalyticsOverview> {
  const { data, error } = await supabase.rpc("get_game_analytics_overview", {
    p_days: days,
    p_game_id: game,
  });
  if (error) throw error;
  return data as unknown as GameAnalyticsOverview;
}

export async function fetchGameAnalytics(
  search: string,
  game: string,
  activity: string,
  page: number,
): Promise<GameAnalyticsReport> {
  const { data, error } = await supabase.rpc("get_game_analytics_by_learner", {
    p_search: search,
    p_game_id: game,
    p_activity: activity,
    p_page: page,
  });
  if (error) throw error;
  return data as unknown as GameAnalyticsReport;
}
