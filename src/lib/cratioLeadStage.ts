// Cratio "Lead Stage" lookups for the admin UI. Calls the same
// `instructor-slot-booking` edge function used by Instructor Management /
// CrmLeadAutofill (it holds the Cratio credentials and only serves logged-in
// staff). Per the product ask: "track user in cratio CRM from phone, if no
// phone number found find by [email]" — the edge function tries phone first
// and falls back to e-mail, so callers here just pass both when they have
// them.
import { supabase } from "@/lib/supabaseClient";

export type LeadStageResult = {
  configured: boolean;
  found: boolean;
  stage: string | null;
};

type SingleResponse = {
  configured?: boolean;
  found?: boolean;
  stage?: string | null;
};

// --- result cache ------------------------------------------------------------
// Every lookup is a paced CRM round trip (~0.5-0.7 s per person). The same
// learner appears on several screens (Customer Details, the three request
// drill-downs, the payment trackers) and admins reopen those lists, so
// remembering the answer for 10 minutes is what makes a second open instant.
// In memory only — CRM state is not something to persist in the browser.
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
const stageCache = new Map<string, { result: LeadStageResult; at: number }>();

function cacheKeyFor(
  phone?: string | null,
  email?: string | null,
): string | null {
  // Phone first (the edge function's own order), matched on the last 10
  // digits so "+91…", "0…" and spaces all hit the same entry.
  const digits = (phone ?? "").replace(/\D/g, "").slice(-10);
  if (digits.length === 10) return `phone:${digits}`;
  const mail = (email ?? "").trim().toLowerCase();
  return mail ? `email:${mail}` : null;
}

function readCached(key: string | null): LeadStageResult | null {
  if (!key) return null;
  const hit = stageCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    stageCache.delete(key);
    return null;
  }
  return hit.result;
}

function writeCached(key: string | null, result: LeadStageResult) {
  if (!key) return;
  if (!stageCache.has(key) && stageCache.size >= CACHE_MAX_ENTRIES) {
    // Cheap bound: Map keeps insertion order, so this drops the oldest entry.
    const oldest = stageCache.keys().next().value;
    if (oldest) stageCache.delete(oldest);
  }
  stageCache.set(key, { result, at: Date.now() });
}

// Single lookup — used by the Customer Details / Learner Management payment
// tag (one learner at a time).
export async function fetchCratioLeadStage(
  phone?: string | null,
  email?: string | null,
): Promise<LeadStageResult> {
  const p = (phone ?? "").trim();
  const e = (email ?? "").trim();
  if (!p && !e) return { configured: true, found: false, stage: null };

  const cacheKey = cacheKeyFor(p, e);
  const cached = readCached(cacheKey);
  if (cached) return cached;

  const { data, error } = await supabase.functions.invoke(
    "instructor-slot-booking",
    { body: { action: "lookupStage", phone: p, email: e } },
  );
  if (error) throw error;
  const res = (data ?? {}) as SingleResponse;
  const result: LeadStageResult = {
    configured: res.configured ?? false,
    found: res.found ?? false,
    stage: res.stage ?? null,
  };
  // Only cache real answers; a CRM that isn't configured has nothing to miss.
  if (result.configured) writeCached(cacheKey, result);
  return result;
}

export type LeadStageBatchQuery = {
  key: string;
  phone?: string | null;
  email?: string | null;
};

type BatchResponse = {
  configured?: boolean;
  stages?: Record<string, { found?: boolean; stage?: string | null }>;
};

// The edge function caps a single batch call at 25 items (Cratio allows only
// 2 req/s per key and the function paces requests to stay inside its own
// timeout). "New requests pending" is routinely 30+ rows, so split the list
// into sequenced chunks rather than letting every row past the 25th come back
// with no stage at all.
const BATCH_CHUNK_SIZE = 25;

// Batch lookup — used by the "New requests pending" queue and its Excel
// export, so the list issues one request instead of one per row. `key` is
// whatever the caller wants back (e.g. the request id). People already in the
// cache are answered without touching the CRM at all.
export async function fetchCratioLeadStagesBatch(
  items: LeadStageBatchQuery[],
): Promise<Record<string, LeadStageResult>> {
  const out: Record<string, LeadStageResult> = {};
  const toFetch: {
    key: string;
    phone: string;
    email: string;
    cacheKey: string | null;
  }[] = [];

  for (const item of items) {
    const phone = (item.phone ?? "").trim();
    const email = (item.email ?? "").trim();
    if (!phone && !email) continue;
    const cacheKey = cacheKeyFor(phone, email);
    const cached = readCached(cacheKey);
    if (cached) {
      out[item.key] = cached;
      continue;
    }
    toFetch.push({ key: item.key, phone, email, cacheKey });
  }

  for (let start = 0; start < toFetch.length; start += BATCH_CHUNK_SIZE) {
    const chunk = toFetch.slice(start, start + BATCH_CHUNK_SIZE);
    const { data, error } = await supabase.functions.invoke(
      "instructor-slot-booking",
      {
        body: {
          action: "lookupStagesBatch",
          items: chunk.map(({ key, phone, email }) => ({ key, phone, email })),
        },
      },
    );
    if (error) throw error;
    const res = (data ?? {}) as BatchResponse;
    const configured = res.configured ?? false;
    for (const [key, v] of Object.entries(res.stages ?? {})) {
      const result: LeadStageResult = {
        configured,
        found: v.found ?? false,
        stage: v.stage ?? null,
      };
      out[key] = result;
      if (!configured) continue;
      const fetched = chunk.find((c) => c.key === key);
      writeCached(fetched?.cacheKey ?? null, result);
    }
  }
  return out;
}
