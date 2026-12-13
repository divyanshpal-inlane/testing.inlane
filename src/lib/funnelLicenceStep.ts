// Which version of step 3 ("licence") of the funnel learner's onboarding a learner gets.
//
// The website asks "Do you have a 4W license?" with three answers, stored on the funnel enrollment as
// `funnel_licence_status`:
//
//   "dl"   Yes, I have DL for 4W   -> upload the driving licence
//   "ll"   LL for 4W               -> upload the learner's licence (they already have one: no application to fill)
//   "none" No license              -> the in-app LL application form (our RTO team gets them a learner's licence first)
//
// Older funnel rows have no `funnel_licence_status` (NULL). For them the original rule applies unchanged:
// Learner.has_a_DL === false means the in-app application, anything else means an upload.
//
// Pure: no imports, so it can be tested on its own. Only funnel learners reach this (Sales-origin learners never use it).

export type FunnelLicenceStatus = "dl" | "ll" | "none";

export function parseFunnelLicenceStatus(value: unknown): FunnelLicenceStatus | null {
  return value === "dl" || value === "ll" || value === "none" ? value : null;
}

/** True when step 3 is the in-app LL application form (the learner holds no 4-wheeler licence yet). */
export function needsLicenceApplication(
  hasADL: boolean | null | undefined,
  licenceStatus: FunnelLicenceStatus | null | undefined,
): boolean {
  if (licenceStatus === "dl" || licenceStatus === "ll") return false;
  if (licenceStatus === "none") return true;
  return hasADL === false; // no answer stored (older rows): the original rule
}

/** What the learner is asked to upload when step 3 is an upload. */
export function licenceDocumentName(licenceStatus: FunnelLicenceStatus | null | undefined): string {
  return licenceStatus === "ll" ? "Learner's Licence (LL)" : "Driving Licence (DL)";
}
