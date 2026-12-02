/**
 * Colony mode API client — ADR-010.
 *
 * Population-level tracking for communal/colony keepers (roaches, millipedes,
 * isopods/springtails-as-"other"). A colony is a first-class collection entry
 * with per-life-stage headcounts, tracked as ONE entry (counts 1 toward the
 * free cap regardless of headcount).
 *
 * Modeled on the FeederColony pattern (JSONB stage buckets + an events stream
 * that adjusts the buckets). The taxon vocabulary is the SAME shared invert
 * registry (INVERT_TAXA / INVERT_TAXON_ORDER) — colonies do not invent a
 * parallel taxon list.
 *
 * apiClient baseURL already includes /api/v1 — paths start at /colonies.
 * Collection endpoints use a trailing slash; by-id/action endpoints do not.
 */
import { apiClient } from '../services/api';
import { keepCacheTag } from './offline/state';
import type { InvertTaxon, Source, Visibility } from './inverts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Per-life-stage buckets. Casual keepers can dump everything in "mixed". */
export type StageCounts = Record<string, number>;

export type ColonyEventType =
  | 'birth'
  | 'death'
  | 'added'
  | 'removed'
  | 'cannibalism'
  | 'aggression'
  | 'molt_found'
  | 'split'
  | 'merge'
  | 'observation'
  | 'count_correction';

/**
 * Why a colony ended. A population doesn't die like one animal does: it
 * crashes, is sold on, is folded into another colony, or ends for some other
 * reason. Mirrors COLONY_END_REASONS in the API and the web lib.
 */
export type ColonyEndReason = 'crashed' | 'sold' | 'merged' | 'other';

export const COLONY_END_REASON_ORDER: ColonyEndReason[] = ['crashed', 'sold', 'merged', 'other'];

export const COLONY_END_REASON_LABELS: Record<ColonyEndReason, string> = {
  crashed: 'Crashed or died out',
  sold: 'Sold or rehomed',
  merged: 'Merged into another colony',
  other: 'Other',
};

/** Label for a stored reason; null for a missing or unknown value. */
export function colonyEndReasonLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return COLONY_END_REASON_LABELS[reason as ColonyEndReason] ?? null;
}

export interface ColonyListItem {
  id: string;
  taxon: InvertTaxon;
  name: string;
  photo_url: string | null;
  total_count: number;
  count_is_estimated: boolean;
  stage_counts: StageCounts;
  is_active: boolean;
  species_display_name: string | null;
  species_scientific_name: string | null;
  species_missing: boolean;
  /** Room / rack / shelf (see lib/locations). */
  location?: string | null;
  /** YYYY-MM-DD, set once the colony has ended; absent/null while running. */
  ended_at?: string | null;
  end_reason?: ColonyEndReason | null;
  /** Last ACCEPTED feeding. Lets the collection card read "Fed 4d ago" like
   *  every other card. */
  last_feeding_date?: string | null;
  days_since_last_feeding?: number | null;
  /** Net of logged count changes over the last 30 days. Absent/null when
   *  nothing moved the count in that window — show nothing, not "±0". */
  change_30d?: number | null;
}

export interface Colony {
  id: string;
  user_id: string;
  taxon: InvertTaxon;
  species_id: string | null;
  enclosure_id: string | null;
  name: string;
  date_acquired: string | null;
  founded_date: string | null;
  source: Source | null;
  stage_counts: StageCounts;
  count_is_estimated: boolean;
  /** terrestrial | arboreal | fossorial. Same vocabulary as inverts. */
  enclosure_type: string | null;
  /** Free text, e.g. "12x12x12 inches". Floor space per animal is the main
   *  driver of communal success, so this matters more here than on a solitary
   *  animal — it was missing entirely until 2026-07-29. */
  enclosure_size: string | null;
  substrate_type: string | null;
  substrate_depth: string | null;
  last_substrate_change: string | null;
  // NUMBERS, not strings. The API declares these Optional[float]
  // (schemas/colony.py), so JSON carries 70.0 — not "70.00". They were typed
  // as strings here, which meant `tempMin.trim()` on the edit screen threw
  // TypeError for any colony that had a temperature set, silently killing the
  // save before it ever reached the network. TypeScript couldn't catch it
  // because the lie was in this declaration.
  target_temp_min: number | null;
  target_temp_max: number | null;
  target_humidity_min: number | null;
  target_humidity_max: number | null;
  water_dish: boolean;
  location: string | null;
  notes: string | null;
  photo_url: string | null;
  visibility: Visibility | null;
  is_active: boolean;
  /** Set once the colony has ended (see endColony); null while running. */
  ended_at?: string | null;
  end_reason?: ColonyEndReason | null;
  end_notes?: string | null;
  /** Set once the WHOLE colony was handed to another keeper (claimed transfer).
   *  A partial transfer never sets it. */
  transferred_out_at?: string | null;
  created_at: string;
  updated_at: string | null;
  total_count: number;
  species_display_name: string | null;
  species_scientific_name: string | null;
  species_missing: boolean;
  /** Set when this group was started by hatching an egg sac. */
  from_egg_sac?: { id: string; laid_date: string; mother: { id: string; name: string } | null } | null;
}

export interface ColonyCreate {
  name: string;
  taxon: InvertTaxon;
  species_id?: string | null;
  enclosure_id?: string | null;
  date_acquired?: string | null;
  founded_date?: string | null;
  source?: Source | null;
  stage_counts?: StageCounts | null;
  count_is_estimated?: boolean;
  enclosure_type?: string | null;
  enclosure_size?: string | null;
  substrate_type?: string | null;
  substrate_depth?: string | null;
  last_substrate_change?: string | null;
  // Numbers on the wire (Optional[float] server-side). Accepts a string too
  // because Pydantic coerces "70" fine — but send a number and the round-trip
  // type stays honest.
  target_temp_min?: number | string | null;
  target_temp_max?: number | string | null;
  target_humidity_min?: number | string | null;
  target_humidity_max?: number | string | null;
  water_dish?: boolean;
  location?: string | null;
  notes?: string | null;
  photo_url?: string | null;
  visibility?: Visibility | null;
}

/** Partial update — everything optional (name/taxon not required on PUT). */
export type ColonyUpdate = Partial<Omit<ColonyCreate, 'taxon'>> & {
  taxon?: InvertTaxon;
  is_active?: boolean;
};

export interface ColonyEvent {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  colony_id: string;
  user_id: string;
  event_type: ColonyEventType;
  stage: string | null;
  count_delta: number | null;
  occurred_at: string; // YYYY-MM-DD
  severity: string | null;
  notes: string | null;
  created_at: string;
}

export interface ColonyEventCreate {
  event_type: ColonyEventType;
  stage?: string | null;
  count_delta?: number | null;
  occurred_at?: string | null;
  severity?: string | null;
  notes?: string | null;
}

export type ColonyEventUpdate = Partial<ColonyEventCreate>;

// ---------------------------------------------------------------------------
// Colony CRUD
// ---------------------------------------------------------------------------

export async function listColonies(
  includeInactive = false,
  /** Owner's user id when reading a collection shared with you. */
  collection?: string | null,
): Promise<ColonyListItem[]> {
  const { data } = await apiClient.get<ColonyListItem[]>('/colonies/', {
    params: { include_inactive: includeInactive, ...(collection ? { collection } : {}) },
  });
  return data;
}

/**
 * Colonies that have left the working collection: archived ones AND ended
 * ones. The default list hides both, so this asks for `status=past`. Rows with
 * `ended_at` are the ended ones; the rest are archived. include_inactive rides
 * along so an API that predates `status` still returns the archived rows.
 */
export async function listPastColonies(): Promise<ColonyListItem[]> {
  const { data } = await apiClient.get<ColonyListItem[]>('/colonies/', {
    params: { status: 'past', include_inactive: true },
  });
  // Keeps the offline-cache signal on the filtered copy (Collection's bar).
  return keepCacheTag(data, data.filter((c) => c.is_active === false || !!c.ended_at));
}

export interface EndColonyPayload {
  /** YYYY-MM-DD. Omit for today. Future dates are rejected server-side. */
  ended_at?: string | null;
  reason: ColonyEndReason;
  notes?: string | null;
}

/**
 * Record that a colony has ended. A terminal state, never a delete: the record
 * and every event, feeding and photo stay. Its own endpoint rather than a field
 * on the update route, so it can't happen as a side effect of an edit.
 */
export async function endColony(id: string, payload: EndColonyPayload): Promise<Colony> {
  const { data } = await apiClient.post<Colony>(`/colonies/${id}/end`, payload);
  return data;
}

/** Undo an end. A correction, so it is deliberately not blocked by the plan cap. */
export async function reopenColony(id: string): Promise<Colony> {
  const { data } = await apiClient.post<Colony>(`/colonies/${id}/reopen`, {});
  return data;
}

// ---------------------------------------------------------------------------
// Transfers — the whole colony or part of it ("25 of 360"). Claiming happens
// on the web claim page, same as an animal transfer.
// ---------------------------------------------------------------------------

export type ColonyTransferMode = 'full' | 'partial';

export interface ColonyTransferPayload {
  mode: ColonyTransferMode;
  /** Partial only: {stage: n}, every n > 0 and no more than the bucket holds. */
  counts?: StageCounts;
  include_photos?: boolean;
  /** Private to the seller. Never shown to the buyer. */
  sale_price?: number | null;
  note?: string | null;
}

export interface ColonyTransferCreated {
  token: string;
  claim_url: string;
  expires_at: string;
}

export interface ColonyTransferRow {
  id: string;
  token: string;
  status: 'pending' | 'claimed' | 'cancelled' | 'expired';
  colony_id: string | null;
  colony_mode: ColonyTransferMode | null;
  transfer_counts: StageCounts | null;
  transfer_total: number | null;
  /** Ready to show, e.g. "Whole colony" or "25 from the colony (20 adults, 5 juveniles)". */
  label: string | null;
  counterparty: string | null;
  created_at: string;
  claimed_at: string | null;
  expires_at: string;
}

/** Make a claim link. Nothing leaves the colony until the buyer claims. */
export async function createColonyTransfer(
  id: string,
  payload: ColonyTransferPayload,
): Promise<ColonyTransferCreated> {
  const { data } = await apiClient.post<ColonyTransferCreated>(`/colonies/${id}/transfer`, payload);
  return data;
}

/** This colony's transfer links, newest first. */
export async function listColonyTransfers(id: string): Promise<ColonyTransferRow[]> {
  const { data } = await apiClient.get<ColonyTransferRow[]>('/transfers/', {
    params: { role: 'sent', colony_id: id },
  });
  return data;
}

export async function cancelColonyTransfer(transferToken: string): Promise<void> {
  await apiClient.post(`/transfers/${encodeURIComponent(transferToken)}/cancel`, {});
}

export async function getColony(id: string): Promise<Colony> {
  const { data } = await apiClient.get<Colony>(`/colonies/${id}`);
  return data;
}

export async function createColony(payload: ColonyCreate): Promise<Colony> {
  const { data } = await apiClient.post<Colony>('/colonies/', payload);
  return data;
}

export async function updateColony(id: string, payload: ColonyUpdate): Promise<Colony> {
  const { data } = await apiClient.put<Colony>(`/colonies/${id}`, payload);
  return data;
}

export async function deleteColony(id: string): Promise<void> {
  await apiClient.delete(`/colonies/${id}`);
}

// ---------------------------------------------------------------------------
// Colony events (population lifecycle — adjusts stage_counts on write)
// ---------------------------------------------------------------------------

export async function listColonyEvents(id: string): Promise<ColonyEvent[]> {
  const { data } = await apiClient.get<ColonyEvent[]>(`/colonies/${id}/events`);
  return data;
}

export async function createColonyEvent(id: string, payload: ColonyEventCreate): Promise<ColonyEvent> {
  const { data } = await apiClient.post<ColonyEvent>(`/colonies/${id}/events`, payload);
  return data;
}

export async function updateColonyEvent(eventId: string, payload: ColonyEventUpdate): Promise<ColonyEvent> {
  const { data } = await apiClient.put<ColonyEvent>(`/colonies/events/${eventId}`, payload);
  return data;
}

export async function deleteColonyEvent(eventId: string): Promise<void> {
  await apiClient.delete(`/colonies/events/${eventId}`);
}

/**
 * A colony's population over time, rebuilt server-side from its event log.
 *
 * OBSERVED ONLY — there is no forecast here and there must not be one. Isopod
 * reproduction depends on species, temperature, humidity, calcium, protein,
 * substrate depth and founding sex ratio, and that last one is unknowable:
 * most isopods can't be sexed at a glance and nobody counts a colony living
 * inside substrate. `count_is_estimated` defaults to true for exactly that
 * reason, so a projection would be a guess stacked on a guess.
 *
 * When the server withholds a trend it says WHY in `growth.reason` — render
 * that rather than inventing an explanation or showing blank space.
 */
export interface PopulationPoint {
  date: string | null;
  total: number;
  stage_counts: StageCounts;
  event_type: string;
  delta: number;
}

export interface PopulationGrowth {
  has_rate: boolean;
  /** Why no rate yet. Always set when has_rate is false. */
  reason: string | null;
  first_date: string | null;
  last_date: string | null;
  first_total: number | null;
  last_total: number | null;
  net_change: number | null;
  days_observed: number | null;
  per_30_days: number | null;
}

export interface PopulationHistory {
  colony_id: string;
  points: PopulationPoint[];
  current_total: number;
  /** Total the event log alone accounts for. */
  replayed_total: number;
  /** False when counts were written outside the event log — say so rather
   *  than drawing a line that disagrees with the headline number. */
  history_complete: boolean;
  count_is_estimated: boolean;
  growth: PopulationGrowth;
}

export async function getColonyPopulationHistory(id: string): Promise<PopulationHistory> {
  const { data } = await apiClient.get<PopulationHistory>(`/colonies/${id}/population-history`);
  return data;
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

/** Sum a stage_counts object into a total headcount. */
export function sumStageCounts(counts: StageCounts | null | undefined): number {
  if (!counts) return 0;
  return Object.values(counts).reduce((acc, n) => acc + (Number.isFinite(n) ? n : 0), 0);
}

/** "≈N" when estimated, "N" otherwise. */
export function formatColonyCount(total: number, estimated: boolean): string {
  const n = total.toLocaleString();
  return estimated ? `≈${n}` : n;
}

/** Human-readable label for an event type. */
export const COLONY_EVENT_LABELS: Record<ColonyEventType, string> = {
  birth: 'Birth',
  death: 'Death',
  added: 'Added',
  removed: 'Removed',
  cannibalism: 'Cannibalism',
  aggression: 'Aggression',
  molt_found: 'Molt found',
  split: 'Split',
  merge: 'Merge',
  observation: 'Observation',
  count_correction: 'Count correction',
};

// Event icons, colours and sentences live in ./colony-events (MDI icons —
// the emoji map that used to be here, 💀 included, is retired).

/** Event types that carry a severity rating (aggression/cannibalism). */
export function eventHasSeverity(t: ColonyEventType): boolean {
  return t === 'aggression' || t === 'cannibalism';
}

// ---------------------------------------------------------------------------
// Photos + feedings (cph_20260729_colony_logs)
//
// A communal tarantula is a display animal housed as a group, so it gets the
// same gallery and feeding log as any other animal. Feeder colonies can use
// these too — nothing is withheld — but the UI doesn't push them at it.
// ---------------------------------------------------------------------------

export interface ColonyPhoto {
  id: string;
  url: string;
  thumbnail_url: string | null;
  caption: string | null;
  taken_at: string | null;
  created_at: string;
}

export interface ColonyFeedingLog {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  colony_id: string | null;
  fed_at: string;
  food_type: string | null;
  food_size: string | null;
  /** How many prey items went in. THE number for a group feeding — you don't
   *  feed a communal "a cricket", you drop six in for eleven spiders, and the
   *  ratio is what tells you whether the colony is being fed enough. */
  quantity: number | null;
  /** For a colony this means "did the GROUP take it", not any one animal —
   *  a communal is fed as a unit and you can't see which spider ate what. */
  accepted: boolean;
  notes: string | null;
}

/**
 * A molt found in the colony.
 *
 * Unattributed by definition — you can't tell which of eleven spiders shed it,
 * which is exactly why `is_unidentified` is forced true server-side. The
 * measurement fields exist because the table is shared with individual animals;
 * for a colony they're expected to stay null, since you can't weigh a molt's
 * owner when you don't know who that is.
 *
 * Worth more here than for a solitary animal, not less: for a communal a shed
 * skin is often the only observation that surfaces on its own, and sexing a
 * communal means sexing molts.
 */
export interface ColonyMoltLog {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  colony_id: string | null;
  molted_at: string;
  notes: string | null;
  image_url: string | null;
  is_unidentified: boolean;
}

export async function listColonyMolts(id: string): Promise<ColonyMoltLog[]> {
  const { data } = await apiClient.get<ColonyMoltLog[]>(`/colonies/${id}/molts`);
  return data;
}

export async function createColonyMolt(
  id: string,
  payload: { molted_at: string; notes?: string | null; image_url?: string | null },
): Promise<ColonyMoltLog> {
  const { data } = await apiClient.post<ColonyMoltLog>(`/colonies/${id}/molts`, payload);
  return data;
}

/** Shared with individual animals — molts resolve ownership through whichever
 *  parent they carry, so no colony-specific delete route was needed. */
export async function deleteColonyMolt(moltId: string): Promise<void> {
  await apiClient.delete(`/molts/${moltId}`);
}

/**
 * A substrate change for the colony.
 *
 * Applies to EVERY colony taxon, not just communal tarantulas. A dubia bin gets
 * cleaned out when frass builds up; for millipedes and isopods the substrate is
 * literally the food, so replacing it is a feeding decision. Withholding this
 * from feeder colonies would be arbitrary.
 *
 * What differs is the vocabulary — see substrateReasonsFor().
 */
export interface ColonySubstrateChange {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  colony_id: string | null;
  changed_at: string;
  substrate_type: string | null;
  substrate_depth: string | null;
  reason: string | null;
  notes: string | null;
}

export async function listColonySubstrateChanges(
  id: string,
): Promise<ColonySubstrateChange[]> {
  const { data } = await apiClient.get<ColonySubstrateChange[]>(
    `/colonies/${id}/substrate-changes`,
  );
  return data;
}

export async function createColonySubstrateChange(
  id: string,
  payload: {
    changed_at: string;
    substrate_type?: string | null;
    substrate_depth?: string | null;
    reason?: string | null;
    notes?: string | null;
  },
): Promise<ColonySubstrateChange> {
  const { data } = await apiClient.post<ColonySubstrateChange>(
    `/colonies/${id}/substrate-changes`,
    payload,
  );
  return data;
}

/** Shared route — resolves ownership through whichever parent the row carries. */
export async function deleteColonySubstrateChange(changeId: string): Promise<void> {
  await apiClient.delete(`/substrate-changes/${changeId}`);
}

// ---------------------------------------------------------------------------
// Hydration (cwc_20260910)
//
// For a detritivore culture this is the PRIMARY husbandry record, not a
// secondary one. Isopods and springtails are watered constantly and fed almost
// incidentally, so a colony's care log is closer to what a feeding log is for
// a tarantula. That's why it sits above substrate on the screen.
//
// Shares the CareLogType vocabulary with inverts — see src/lib/inverts.ts. Same
// three acts, same deliberate absence of any schedule or due state.
// ---------------------------------------------------------------------------

export type { CareLogType } from './inverts';
export { CARE_LOG_LABELS, CARE_LOG_SHORT } from './inverts';

export interface ColonyCareLog {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  colony_id: string | null;
  log_type: import('./inverts').CareLogType;
  logged_at: string;
  notes: string | null;
  created_at: string;
}

export async function listColonyCareLogs(id: string): Promise<ColonyCareLog[]> {
  const { data } = await apiClient.get<ColonyCareLog[]>(`/colonies/${id}/care-logs`);
  return data;
}

export async function createColonyCareLog(
  id: string,
  payload: {
    log_type: import('./inverts').CareLogType;
    logged_at: string;
    notes?: string | null;
  },
): Promise<ColonyCareLog> {
  const { data } = await apiClient.post<ColonyCareLog>(`/colonies/${id}/care-logs`, payload);
  return data;
}

export async function deleteColonyCareLog(logId: string): Promise<void> {
  await apiClient.delete(`/care-logs/${logId}`);
}

/**
 * Why a keeper changes substrate, per taxon.
 *
 * "Rehousing" is the big one for a communal — moving a whole group is a real
 * operation with real risk, and it's usually the reason. A feeder bin is
 * different: nobody rehouses dubia, they clean out frass on a cycle. And for
 * detritivores the substrate IS the food, so "topped up" is a distinct and
 * common action that isn't a change at all in the tarantula sense.
 */
export function substrateReasonsFor(taxon: string | null | undefined): string[] {
  if (taxon === 'roach') {
    return ['Frass buildup', 'Routine clean-out', 'Mold', 'Mites', 'Other'];
  }
  if (taxon === 'millipede' || taxon === 'other') {
    return ['Topped up', 'Depleted', 'Mold', 'Mites', 'Rehousing', 'Other'];
  }
  return ['Rehousing', 'Routine maintenance', 'Mold', 'Mites', 'Too dry', 'Other'];
}

export async function listColonyPhotos(id: string): Promise<ColonyPhoto[]> {
  const { data } = await apiClient.get<ColonyPhoto[]>(`/colonies/${id}/photos`);
  return data;
}

export async function listColonyFeedings(id: string): Promise<ColonyFeedingLog[]> {
  const { data } = await apiClient.get<ColonyFeedingLog[]>(`/colonies/${id}/feedings`);
  return data;
}

export async function createColonyFeeding(
  id: string,
  payload: {
    fed_at: string;
    food_type?: string | null;
    food_size?: string | null;
    quantity?: number | null;
    accepted?: boolean;
    notes?: string | null;
  },
): Promise<ColonyFeedingLog> {
  const { data } = await apiClient.post<ColonyFeedingLog>(`/colonies/${id}/feedings`, payload);
  return data;
}

/** Promote a photo to the colony's hero. Shares the generic photo route —
 *  `set-main` resolves ownership through the photo's parent, so it needed no
 *  colony-specific handling. */
export async function setColonyMainPhoto(photoId: string): Promise<void> {
  await apiClient.patch(`/photos/${photoId}/set-main`);
}

export async function deleteColonyPhoto(photoId: string): Promise<void> {
  await apiClient.delete(`/photos/${photoId}`);
}

export async function uploadColonyPhoto(id: string, form: FormData): Promise<ColonyPhoto> {
  const { data } = await apiClient.post<ColonyPhoto>(`/colonies/${id}/photos`, form, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return data;
}

// ---------------------------------------------------------------------------
// Edit / delete log rows (audit B4)
//
// The by-id routes are shared with every other parent type and resolve access
// through whichever parent the row carries, colonies included.
// ---------------------------------------------------------------------------

export async function updateColonyFeeding(
  feedingId: string,
  payload: {
    fed_at?: string;
    food_type?: string | null;
    food_size?: string | null;
    quantity?: number | null;
    accepted?: boolean;
    notes?: string | null;
  },
): Promise<ColonyFeedingLog> {
  const { data } = await apiClient.put<ColonyFeedingLog>(`/feedings/${feedingId}`, payload);
  return data;
}

export async function deleteColonyFeeding(feedingId: string): Promise<void> {
  await apiClient.delete(`/feedings/${feedingId}`);
}

export async function updateColonyMolt(
  moltId: string,
  payload: { molted_at?: string; notes?: string | null },
): Promise<ColonyMoltLog> {
  const { data } = await apiClient.put<ColonyMoltLog>(`/molts/${moltId}`, payload);
  return data;
}

export async function updateColonySubstrateChange(
  changeId: string,
  payload: {
    changed_at?: string;
    substrate_type?: string | null;
    reason?: string | null;
    notes?: string | null;
  },
): Promise<ColonySubstrateChange> {
  const { data } = await apiClient.put<ColonySubstrateChange>(`/substrate-changes/${changeId}`, payload);
  return data;
}

export async function updateColonyCareLog(
  logId: string,
  payload: {
    log_type?: import('./inverts').CareLogType;
    logged_at?: string;
    notes?: string | null;
  },
): Promise<ColonyCareLog> {
  const { data } = await apiClient.put<ColonyCareLog>(`/care-logs/${logId}`, payload);
  return data;
}
