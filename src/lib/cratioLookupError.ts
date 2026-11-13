// Cratio lead-lookup failures arrive from the `instructor-slot-booking` edge
// function as a `code`. They must never be rendered as "lead not found": a
// rate-limited, quota-exhausted or misconfigured CRM has said NOTHING about
// whether the lead exists. Ops then re-types the whole form or concludes the
// lead is missing from Cratio, when the lookup itself failed.
//
// The edge function only returns `code` when the lookup could not be completed;
// a completed search that matched nothing comes back without a code, so
// `undefined` is the genuine "not found" case.
export type CratioLookupFailure = { title: string; message: string };

export function describeCratioLookupFailure(
  code: string | undefined,
  value: string,
  by: "leadId" | "email",
): CratioLookupFailure {
  // Cratio allows only 2 requests/second per key (and the function retries a
  // few times), so this is usually transient.
  if (code === "CRM_LOOKUP_RATE_LIMITED") {
    return {
      title: "CRM is busy",
      message:
        "Cratio is limiting lookups right now. Wait a few seconds and try again.",
    };
  }
  // The key's daily quota is shared by every Cratio feature (lead stage tags,
  // the pending-requests badges, these lookups), so hitting it is common.
  if (code === "CRM_LOOKUP_DAILY_LIMIT") {
    return {
      title: "CRM daily limit reached",
      message:
        "Cratio's daily API limit is used up, so lead lookups won't work until it resets. Enter the customer's details manually.",
    };
  }
  if (code === "CRM_LOOKUP_TIMEOUT" || code === "CRM_LOOKUP_NETWORK_ERROR") {
    return {
      title: "CRM did not respond",
      message:
        "The lookup timed out. Try again, or enter the customer's details manually.",
    };
  }
  if (code === "CRM_LOOKUP_LEAD_ID_UNAVAILABLE") {
    return {
      title: "Lead ID lookup unavailable",
      message:
        "Lead IDs can't be searched right now. Look the lead up by e-mail.",
    };
  }
  if (code === "CRM_LOOKUP_INVALID_ID") {
    return {
      title: "Invalid Lead ID",
      message: `"${value}" is not a valid Cratio Lead ID.`,
    };
  }
  if (code === "CRM_LOOKUP_INVALID_PHONE") {
    return {
      title: "Invalid phone number",
      message: "Enter the customer's 10-digit phone number.",
    };
  }
  if (code === "CRM_LOOKUP_USE_EMAIL") {
    return {
      title: "Enter a valid e-mail",
      message: "That doesn't look like an e-mail address.",
    };
  }
  if (code === "CRM_LOOKUP_API_ERROR" || code === "CRM_LOOKUP_HTTP_ERROR") {
    return {
      title: "CRM lookup failed",
      message:
        "Cratio rejected the lookup, so the lead's details could not be read. Enter them manually and try again later.",
    };
  }
  if (code) {
    // Unknown failure: show the code so it can be reported, rather than
    // claiming the lead does not exist.
    return {
      title: "CRM lookup failed",
      message: `Cratio returned ${code}. Enter the customer's details manually.`,
    };
  }
  return by === "email"
    ? {
        title: "Lead not found",
        message: `No Cratio lead has the e-mail ${value}.`,
      }
    : { title: "Lead not found", message: `No CRM lead matched ${value}.` };
}
