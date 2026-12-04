/**
 * Unified animal API client (ADR-003) — supersedes lib/snakes.ts +
 * lib/lizards.ts.
 *
 * The per-taxon snakes/lizards/frogs tables collapsed into one `animals`
 * table discriminated by `taxon`. One set of CRUD helpers; pass a
 * `taxon` to `listAnimals` when a screen needs a single-taxon view.
 *
 * Mirrors apps/web-herpetoverse/src/lib/animals.ts. apiClient baseURL
 * already includes `/api/v1` (see the `feedback_mobile_apiclient_baseurl_
 * double_prefix` memory), so paths here start at the resource.
 *
 * Endpoint paths must match the FastAPI router exactly (`/weight-logs`,
 * not `/weights`); a wrong slug 404s silently because the route just
 * isn't registered.
 */
import { apiClient } from '../services/api';
import {
  queueBulkFeedings,
  queueLog,
  type BulkFeedingResult,
  type QueueBulkResult,
} from './offline/logs';

// ---------------------------------------------------------------------------
// Shared enum-ish types — backend stores these as Postgres enums; values
// are lowercase to match API responses.
// ---------------------------------------------------------------------------

export type Sex = 'male' | 'female' | 'unknown';
export type Source = 'bred' | 'bought' | 'wild_caught';
export type Visibility = 'private' | 'public';

// Taxon registry (ADR-011) — the single source of truth for HV herp groups.
// Adding a group = one entry here (+ the web mirror) + a species seed; the
// backend taxon column is a flexible VARCHAR, so no migration. Kept in
// lockstep with ANIMAL_TAXON_VALUES in apps/api/app/models/animal.py and the
// web-herpetoverse registry.
export type AnimalTaxon =
  | 'snake'
  | 'lizard'
  | 'turtle'
  | 'tortoise'
  | 'frog'
  | 'salamander'
  | 'other';

export interface AnimalTaxonMeta {
  key: AnimalTaxon;
  /** Singular label for pickers + detail chrome. */
  label: string;
  /** Plural label for collection filters + section headers. */
  plural: string;
  /** Emoji glyph for cards / pickers. */
  glyph: string;
}

export const ANIMAL_TAXA: Record<AnimalTaxon, AnimalTaxonMeta> = {
  snake: { key: 'snake', label: 'Snake', plural: 'Snakes', glyph: '🐍' },
  lizard: { key: 'lizard', label: 'Lizard', plural: 'Lizards', glyph: '🦎' },
  turtle: { key: 'turtle', label: 'Turtle', plural: 'Turtles', glyph: '🐢' },
  tortoise: { key: 'tortoise', label: 'Tortoise', plural: 'Tortoises', glyph: '🐢' },
  frog: { key: 'frog', label: 'Frog', plural: 'Frogs & toads', glyph: '🐸' },
  salamander: { key: 'salamander', label: 'Salamander', plural: 'Salamanders & newts', glyph: '🐉' },
  other: { key: 'other', label: 'Other', plural: 'Other herps', glyph: '🦕' },
};

/** Display order for pickers / filters. */
export const ANIMAL_TAXON_ORDER: AnimalTaxon[] = [
  'snake', 'lizard', 'turtle', 'tortoise', 'frog', 'salamander', 'other',
];

export function isAnimalTaxon(t: string | null | undefined): t is AnimalTaxon {
  return t != null && t in ANIMAL_TAXA;
}

/** Back-compat: label lookup derived from the registry. */
export const TAXON_LABELS: Record<AnimalTaxon, string> = Object.fromEntries(
  ANIMAL_TAXON_ORDER.map((k) => [k, ANIMAL_TAXA[k].label]),
) as Record<AnimalTaxon, string>;

export type WeightContext =
  | 'routine'
  | 'pre_feed'
  | 'post_shed'
  | 'pre_breeding'
  | 'post_lay'
  | 'other';

export const WEIGHT_CONTEXT_LABELS: Record<WeightContext, string> = {
  routine: 'Routine',
  pre_feed: 'Pre-feed',
  post_shed: 'Post-shed',
  pre_breeding: 'Pre-breeding',
  post_lay: 'Post-lay',
  other: 'Other',
};

// ---------------------------------------------------------------------------
// Schemas — mirror apps/api/app/schemas/animal.py (subset the mobile
// screens read; add fields here as screens need them).
// ---------------------------------------------------------------------------

export interface Animal {
  id: string;
  user_id: string;
  taxon: AnimalTaxon;
  // Renamed from reptile_species_id in anh_20260514 — the catalog table
  // is herp_species now (it holds amphibians too).
  herp_species_id: string | null;
  enclosure_id: string | null;

  name: string | null;
  common_name: string | null;
  scientific_name: string | null;
  sex: Sex | null;

  date_acquired: string | null;
  hatch_date: string | null;
  source: Source | null;

  current_weight_g: string | null;
  current_length_in: string | null;

  feeding_schedule: string | null;
  brumation_active: boolean;
  brumation_started_at: string | null;
  /** Canonical reasons: hunger_strike | post_rehouse | recovering | breeding_season | other */
  feeding_paused_reason: string | null;
  /** ISO date (YYYY-MM-DD) — pause auto-resumes after this date. Null = indefinite. */
  feeding_paused_until: string | null;

  /** ADR-017 — the keeper's own cadence in days. null means the app works it
   *  out from weight, diet and species. Distinct from `feeding_schedule`, which
   *  is free text the app parses heuristically; this is exact and outranks
   *  every inference. */
  feeding_interval_days: number | null;

  /** Per-animal CGD override. NULL inherits the species default. */
  feeds_on_cgd_override: boolean | null;
  /** Resolved CGD flag (override ?? species default). Server-computed. */
  feeds_on_cgd: boolean;

  photo_url: string | null;

  /** Room / rack / shelf (see lib/locations). Canonicalised server-side. */
  location?: string | null;

  notes: string | null;

  last_fed_at: string | null;
  last_shed_at: string | null;
  created_at: string;
  updated_at: string | null;

  // Provenance / transfer (backend htr_20260707, read-only). When this
  // record has been handed off, transferred_out_at is set (SOURCE record).
  // The rest populate a CLAIMED record's provenance block. `provenance` is
  // the frozen snapshot dict — see AnimalProvenance.
  transferred_out_at?: string | null;
  /** Death (ADR-015). A non-null died_at makes this a historical record:
   *  kept in full, out of the collection, the cap and every reminder. Set via
   *  markAnimalDied (lib/lifecycle), never a plain edit. YYYY-MM-DD. */
  died_at?: string | null;
  death_cause?: import('./lifecycle').DeathCause | null;
  death_notes?: string | null;
  origin_keeper_name?: string | null;
  bred_by_user_id?: string | null;
  source_transfer_id?: string | null;
  provenance?: AnimalProvenance | null;
}

/**
 * Frozen snapshot carried onto a claimed animal (BRIEF §6). Reptile/amphibian
 * lineage isn't resolved on-platform yet, so dam/sire are always null — the
 * block renders honestly (no fabricated pedigree). Mirrors
 * `_build_animal_snapshot` in apps/api/app/routers/transfers.py.
 */
export interface AnimalProvenance {
  taxon?: string | null;
  scientific_name?: string | null;
  common_name?: string | null;
  name?: string | null;
  sex?: string | null;
  species_id?: string | null;
  breeder_handle?: string | null;
  bred_by_user_id?: string | null;
  origin_keeper_name?: string | null;
  dam_scientific_name?: string | null;
  sire_scientific_name?: string | null;
  dob_or_acquired?: string | null;
  weight_g?: number | null;
  length_in?: number | null;
  last_shed_at?: string | null;
  transferred_at?: string | null;
}

export interface WeightLog {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  animal_id: string;
  weighed_at: string;
  weight_g: string;
  context: WeightContext;
  notes: string | null;
  created_at: string;
}

export interface FeedingLog {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  animal_id: string | null;
  fed_at: string;
  food_type: string | null;
  food_size: string | null;
  quantity: number;
  accepted: boolean;
  prey_weight_g: string | null;
  notes: string | null;
  created_at: string;
  /** Set only when a sitter logged it via a sitter link. */
  sitter_name?: string | null;
}

export interface ShedLog {
  id: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  animal_id: string;
  shed_at: string;
  in_blue_started_at: string | null;
  weight_before_g: string | null;
  weight_after_g: string | null;
  length_before_in: string | null;
  length_after_in: string | null;
  is_complete_shed: boolean;
  has_retained_shed: boolean;
  retained_shed_notes: string | null;
  notes: string | null;
  image_url: string | null;
  created_at: string;
}

/**
 * Prey-size + interval guidance for an animal's current life stage.
 * Mirrors the backend PreySuggestion schema. The wire field name is
 * `snake_weight_g` for backward-compat — for any taxon the value is
 * still that animal's weight.
 */
export interface PreySuggestion {
  stage: string; // hatchling | juvenile | subadult | adult | unknown
  snake_weight_g: string | null;
  suggested_min_g: string | null;
  suggested_max_g: string | null;
  interval_days_min: number | null;
  interval_days_max: number | null;
  power_feeding_threshold_g: string | null;
  is_data_available: boolean;
  warning: string | null;
}

// ---------------------------------------------------------------------------
// Fetchers
// ---------------------------------------------------------------------------

/**
 * List the keeper's animals. Pass a `taxon` to scope to one taxon — the
 * single-taxon collection views pass it; a unified view omits it.
 */
export async function listAnimals(taxon?: AnimalTaxon, collection?: string | null): Promise<Animal[]> {
  const parts: string[] = [];
  if (taxon) parts.push(`taxon=${encodeURIComponent(taxon)}`);
  // Owner's user id when a co-keeper works inside a collection shared with them.
  if (collection) parts.push(`collection=${encodeURIComponent(collection)}`);
  const qs = parts.length ? `?${parts.join('&')}` : '';
  const { data } = await apiClient.get<Animal[]>(`/animals/${qs}`);
  return data;
}

export async function getAnimal(id: string): Promise<Animal> {
  const { data } = await apiClient.get<Animal>(
    `/animals/${encodeURIComponent(id)}`,
  );
  return data;
}

export async function listWeightLogs(animalId: string): Promise<WeightLog[]> {
  const { data } = await apiClient.get<WeightLog[]>(
    `/animals/${encodeURIComponent(animalId)}/weight-logs`,
  );
  return data;
}

export interface WeightTrendPoint {
  weighed_at: string;
  weight_g: string;
}

/**
 * `GET /animals/{id}/weight-logs/trend`. `loss_pct_30d` is POSITIVE when the
 * animal lost weight and NEGATIVE when it gained. `alert` is already
 * suppressed server-side while the animal is brumating, and is only ever true
 * when the species has a threshold (`alert_threshold_pct`).
 */
export interface WeightTrendResponse {
  /** Ascending by `weighed_at`. */
  series: WeightTrendPoint[];
  latest_weight_g: string | null;
  loss_pct_30d: string | null;
  alert: boolean;
  alert_threshold_pct: string | null;
}

export async function getWeightTrend(animalId: string): Promise<WeightTrendResponse> {
  const { data } = await apiClient.get<WeightTrendResponse>(
    `/animals/${encodeURIComponent(animalId)}/weight-logs/trend`,
  );
  return data;
}

export async function listFeedings(animalId: string): Promise<FeedingLog[]> {
  const { data } = await apiClient.get<FeedingLog[]>(
    `/animals/${encodeURIComponent(animalId)}/feedings`,
  );
  return data;
}

export async function listSheds(animalId: string): Promise<ShedLog[]> {
  const { data } = await apiClient.get<ShedLog[]>(
    `/animals/${encodeURIComponent(animalId)}/sheds`,
  );
  return data;
}

export async function getPreySuggestion(
  animalId: string,
): Promise<PreySuggestion> {
  const { data } = await apiClient.get<PreySuggestion>(
    `/animals/${encodeURIComponent(animalId)}/prey-suggestion`,
  );
  return data;
}

// ---------------------------------------------------------------------------
// Animal mutations
// ---------------------------------------------------------------------------

/**
 * Payload for creating an animal. Mirrors AnimalCreate on the backend.
 * `taxon` is required and immutable once set; every other field is
 * optional so the form can progressively disclose sections.
 */
export interface CreateAnimalPayload {
  taxon: AnimalTaxon;
  name?: string | null;
  common_name?: string | null;
  scientific_name?: string | null;
  herp_species_id?: string | null;
  enclosure_id?: string | null;
  sex?: Sex | null;
  hatch_date?: string | null;
  date_acquired?: string | null;
  source?: Source | null;
  current_weight_g?: string | number | null;
  current_length_in?: string | number | null;
  /** Per-animal CGD override. null inherits the species default. */
  feeds_on_cgd_override?: boolean | null;
  /** Room / rack / shelf. null or "" clears it; the server snaps it to the
   *  keeper's existing spelling. */
  location?: string | null;
  notes?: string | null;
}

/** `collection` = the owner's user id when adding to a collection shared with
 *  you (co-keepers); the animal then belongs to — and counts against — them. */
export async function createAnimal(
  payload: CreateAnimalPayload,
  collection?: string | null,
): Promise<Animal> {
  const { data } = await apiClient.post<Animal>('/animals/', payload, collection ? { params: { collection } } : undefined);
  return data;
}

/**
 * AnimalUpdate on the backend is all-optional and does NOT accept
 * `taxon` (immutable). We reuse a Partial of the create payload minus
 * taxon — the add screen and edit screen fill the same bag otherwise.
 */
export type UpdateAnimalPayload = Partial<Omit<CreateAnimalPayload, 'taxon'>>;

export async function updateAnimal(
  id: string,
  payload: UpdateAnimalPayload,
): Promise<Animal> {
  const { data } = await apiClient.put<Animal>(
    `/animals/${encodeURIComponent(id)}`,
    payload,
  );
  return data;
}

/**
 * Correct a mis-filed taxon (POST /animals/{id}/change-taxon, audit-2 M10).
 * Mirrors the web-herpetoverse lib.
 *
 * Keeps every log, photo, gene and breeding record. Pass `herpSpeciesId`
 * when the keeper picked one — it must belong to the new taxon. Omitting it
 * does NOT keep the old link: a species from the previous group is cleared.
 * The CGD diet override resets to follow the species.
 */
export async function changeAnimalTaxon(
  id: string,
  taxon: AnimalTaxon,
  herpSpeciesId: string | null,
): Promise<Animal> {
  const { data } = await apiClient.post<Animal>(
    `/animals/${encodeURIComponent(id)}/change-taxon`,
    { taxon, herp_species_id: herpSpeciesId },
  );
  return data;
}

export async function deleteAnimal(id: string): Promise<void> {
  await apiClient.delete(`/animals/${encodeURIComponent(id)}`);
}

/** Breeding records that go with an animal if it is deleted (owner-only). */
export interface DeleteImpact {
  pairings: number;
  clutches: number;
  offspring: number;
}

export async function getDeleteImpact(id: string): Promise<DeleteImpact> {
  const { data } = await apiClient.get<DeleteImpact>(
    `/animals/${encodeURIComponent(id)}/delete-impact`,
  );
  return data;
}

/**
 * The body of the delete confirm (the caller supplies the "Delete X?"
 * title). Pairings the animal is a parent in are deleted with it (FK
 * cascade), taking their clutches and offspring records along, so the
 * keeper is told the counts first. `impact` null = the count couldn't be
 * loaded; say so rather than imply nothing else goes.
 * Mirror of deleteAnimalConfirmText in the HV web lib — keep in step.
 */
export function deleteAnimalConfirmText(impact: DeleteImpact | null): string {
  const base = 'All feedings, sheds, weigh-ins and photos are removed too.';
  if (impact === null) {
    return `${base} Any pairings this animal is a parent in, and their clutches and offspring records, are also deleted. This can't be undone.`;
  }
  if (impact.pairings === 0) return `${base} This can't be undone.`;
  const parts = [plural(impact.pairings, 'pairing')];
  if (impact.clutches > 0) parts.push(plural(impact.clutches, 'clutch', 'clutches'));
  if (impact.offspring > 0) parts.push(plural(impact.offspring, 'offspring record'));
  return `${base} Its breeding records go with it: ${joinList(parts)}. Animals you held back from those clutches stay in your collection. This can't be undone.`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/**
 * Start or end brumation (aestivation for amphibians). `startedAt` is the
 * keeper's local date (YYYY-MM-DD); the server uses today when omitted.
 * While active the animal is never flagged overdue on Feeding Day.
 */
export async function setBrumation(
  id: string,
  active: boolean,
  startedAt?: string | null,
): Promise<Animal> {
  const { data } = await apiClient.post<Animal>(
    `/animals/${encodeURIComponent(id)}/brumation`,
    { active, started_at: active ? startedAt ?? null : null },
  );
  return data;
}

/** "Brumation" for reptiles; amphibians also aestivate (summer rest), and
 *  the same flag covers both. Mirror of the HV web helper. */
export function restLabel(taxon: AnimalTaxon): string {
  return taxon === 'frog' || taxon === 'salamander' ? 'Brumation / aestivation' : 'Brumation';
}

/**
 * Free-tier collection cap status for the current keeper.
 *
 * `limit` is -1 for premium (any active Appalachian Tarantulas
 * subscription) = unlimited animals; otherwise it's the free cap (5 as
 * of this writing). `at_limit` is true when a free keeper has reached
 * it — the next create returns HTTP 402. Used to surface a subtle
 * "X / 5" counter on the collection header (hidden when premium).
 *
 * Backend: GET /animals/limits. apiClient baseURL already carries
 * /api/v1 so the path starts at /animals/... (never /api/v1/animals/...).
 */
export interface AnimalLimits {
  /** -1 when premium (unlimited); otherwise the free cap (5). */
  limit: number;
  current_count: number;
  is_premium: boolean;
  /** null for premium (unlimited); otherwise animals left before the cap. */
  remaining: number | null;
  at_limit: boolean;
}

/**
 * One-tap "Fed" — logs an accepted feeding NOW, reusing the animal's last meal
 * (food type/size) server-side, so the keeper doesn't re-enter anything. Ideal
 * for frequent feeders (a beardie fed daily). Details can be edited afterward.
 */
export async function quickFeedAnimal(
  animalId: string,
  opts?: { clientId?: string; label?: string },
): Promise<FeedingSaveResult> {
  // Offline mode: the online body is exactly `{ client_id }` (old builds sent
  // none). Only a QUEUED entry also carries `fed_at`, the moment of the tap,
  // so a meal made offline isn't dated by when the phone gets back online.
  const res = await queueLog('feeding', animalId, `/animals/${animalId}/quick-feed`, {}, {
    ...opts,
    queuedBody: { fed_at: new Date().toISOString() },
  });
  return res.queued ? { queued: true } : { queued: false, log: res.result as FeedingLog };
}

export async function getAnimalLimits(): Promise<AnimalLimits> {
  const { data } = await apiClient.get<AnimalLimits>('/animals/limits');
  return data;
}

/**
 * Pause feeding reminders for an animal. The backend's
 * `_compute_feeding_status` returns `status='paused'` while this is
 * active. Reason values from the canonical list (hunger_strike,
 * post_rehouse, recovering, breeding_season, other) get translated to
 * friendly prose; other strings pass through verbatim.
 *
 * `until` is an ISO date (YYYY-MM-DD). Pass `null` for indefinite —
 * keeper resumes manually. ADR-003: one route for every taxon, no
 * taxon arg.
 */
export async function pauseFeeding(
  animalId: string,
  reason: string,
  until: string | null,
): Promise<Animal> {
  const { data } = await apiClient.put<Animal>(
    `/animals/${encodeURIComponent(animalId)}`,
    { feeding_paused_reason: reason, feeding_paused_until: until },
  );
  return data;
}

export async function resumeFeeding(animalId: string): Promise<Animal> {
  const { data } = await apiClient.put<Animal>(
    `/animals/${encodeURIComponent(animalId)}`,
    { feeding_paused_reason: null, feeding_paused_until: null },
  );
  return data;
}

/**
 * ADR-017 — set or clear this animal's own feeding cadence.
 * `days = null` returns it to the derived interval.
 */
export async function setFeedingCadence(
  animalId: string,
  days: number | null,
): Promise<Animal> {
  const { data } = await apiClient.put<Animal>(
    `/animals/${encodeURIComponent(animalId)}`,
    { feeding_interval_days: days },
  );
  return data;
}

/**
 * Apply one cadence across the collection. Scoped server-side to living,
 * untransferred animals; clearing has the same reach so the action isn't a
 * one-way door.
 */
export async function bulkSetFeedingCadence(days: number | null): Promise<number> {
  const { data } = await apiClient.post<{ updated: number }>(
    '/animals/bulk-feeding-cadence',
    { feeding_interval_days: days, apply_to_all: true },
  );
  return data.updated;
}

// ---------------------------------------------------------------------------
// Weight logs
// ---------------------------------------------------------------------------

export interface CreateWeightLogPayload {
  weighed_at: string;
  weight_g: string | number;
  context?: WeightContext;
  notes?: string | null;
}

/**
 * Log a weigh-in. Goes through the offline outbox like createFeeding: online it
 * is today's POST plus a client_id and returns the row (`queued: false`);
 * offline it is kept on this phone and sent later (`queued: true`, no row -
 * the caller shows the "Saved on this phone" toast). The body carries its own
 * `weighed_at`, so a late send keeps the day the keeper typed. The weight
 * trend is worked out by the server once it arrives, never on the phone.
 */
export async function createWeightLog(
  animalId: string,
  payload: CreateWeightLogPayload,
  opts?: { clientId?: string; label?: string },
): Promise<{ queued: boolean; log: WeightLog | null }> {
  const res = await queueLog(
    'weight',
    animalId,
    `/animals/${encodeURIComponent(animalId)}/weight-logs`,
    payload,
    opts,
  );
  return { queued: res.queued, log: res.queued ? null : (res.result as WeightLog) };
}

export async function getWeightLog(id: string): Promise<WeightLog> {
  const { data } = await apiClient.get<WeightLog>(
    `/weight-logs/${encodeURIComponent(id)}`,
  );
  return data;
}

export async function updateWeightLog(
  id: string,
  payload: Partial<CreateWeightLogPayload>,
): Promise<WeightLog> {
  const { data } = await apiClient.put<WeightLog>(
    `/weight-logs/${encodeURIComponent(id)}`,
    payload,
  );
  return data;
}

export async function deleteWeightLog(id: string): Promise<void> {
  await apiClient.delete(`/weight-logs/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------
// Feedings
// ---------------------------------------------------------------------------

export interface CreateFeedingPayload {
  fed_at: string;
  food_type?: string | null;
  food_size?: string | null;
  quantity?: number;
  accepted?: boolean;
  prey_weight_g?: string | number | null;
  notes?: string | null;
}

/**
 * What a feeding save did (offline mode). `queued: false` = saved on the
 * server, `log` is the row. `queued: true` = no connection, kept on this phone
 * and sent later: the caller shows the "Saved on this phone" toast
 * (notifyQueued) and the screens show "Fed · waiting to send" from the outbox.
 * A NotSavedError (lib/offline/logs) means it wasn't saved anywhere.
 */
export type FeedingSaveResult = { queued: false; log: FeedingLog } | { queued: true };

export async function createFeeding(
  animalId: string,
  payload: CreateFeedingPayload,
  opts?: { clientId?: string; label?: string },
): Promise<FeedingSaveResult> {
  const res = await queueLog(
    'feeding',
    animalId,
    `/animals/${encodeURIComponent(animalId)}/feedings`,
    payload,
    opts,
  );
  return res.queued ? { queued: true } : { queued: false, log: res.result as FeedingLog };
}

export async function getFeeding(id: string): Promise<FeedingLog> {
  const { data } = await apiClient.get<FeedingLog>(
    `/feedings/${encodeURIComponent(id)}`,
  );
  return data;
}

export async function updateFeeding(
  id: string,
  payload: Partial<CreateFeedingPayload>,
): Promise<FeedingLog> {
  const { data } = await apiClient.put<FeedingLog>(
    `/feedings/${encodeURIComponent(id)}`,
    payload,
  );
  return data;
}

export async function deleteFeeding(id: string): Promise<void> {
  await apiClient.delete(`/feedings/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------
// Sheds
// ---------------------------------------------------------------------------

export interface CreateShedPayload {
  shed_at: string;
  in_blue_started_at?: string | null;
  is_complete_shed?: boolean;
  has_retained_shed?: boolean;
  retained_shed_notes?: string | null;
  notes?: string | null;
}

/**
 * Log a shed, through the offline outbox the same way as createWeightLog. The
 * body carries its own `shed_at`. Shed photos are never queued (the shed form
 * has no photo step; photos stay online-only).
 */
export async function createShed(
  animalId: string,
  payload: CreateShedPayload,
  opts?: { clientId?: string; label?: string },
): Promise<{ queued: boolean; log: ShedLog | null }> {
  const res = await queueLog(
    'shed',
    animalId,
    `/animals/${encodeURIComponent(animalId)}/sheds`,
    payload,
    opts,
  );
  return { queued: res.queued, log: res.queued ? null : (res.result as ShedLog) };
}

export async function getShed(id: string): Promise<ShedLog> {
  const { data } = await apiClient.get<ShedLog>(
    `/sheds/${encodeURIComponent(id)}`,
  );
  return data;
}

export async function updateShed(
  id: string,
  payload: Partial<CreateShedPayload>,
): Promise<ShedLog> {
  const { data } = await apiClient.put<ShedLog>(
    `/sheds/${encodeURIComponent(id)}`,
    payload,
  );
  return data;
}

export async function deleteShed(id: string): Promise<void> {
  await apiClient.delete(`/sheds/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

export function animalTitle(
  a: Pick<Animal, 'name' | 'common_name' | 'scientific_name'>,
): string {
  return a.name || a.common_name || a.scientific_name || 'Unnamed';
}

// ---------------------------------------------------------------------------
// Feeding Day — bulk feeding across the whole collection
// ---------------------------------------------------------------------------

/**
 * One row of the Feeding Day status board. Mirrors the backend
 * `GET /animals/feeding-status` response — already sorted neediest-first
 * (never-fed and overdue bubble to the top). `days_since_last_feeding`
 * counts from the last ACCEPTED feeding (refusals don't reset the clock),
 * and is null when the animal has never been fed.
 */
export interface AnimalFeedingStatus {
  id: string;
  name: string | null;
  common_name: string | null;
  scientific_name: string | null;
  taxon: AnimalTaxon;
  photo_url: string | null;
  /** Room / rack / shelf — drives Feeding Day's "By location" grouping. */
  location?: string | null;
  last_feeding_date: string | null;
  days_since_last_feeding: number | null;
  is_feeding_paused: boolean;
  is_overdue: boolean;
  interval_days: number | null;
  feeds_on_cgd: boolean;
  /** "daily" = frequent feeder (fed-today check); "interval" = days-since model. */
  status_mode: 'daily' | 'interval';
  fed_today: boolean;
  /** Brumating / aestivating — never overdue. Older API builds omit it. */
  is_brumating?: boolean;
  /** First-feeding rule (shared with TV): never fed, has a cadence, not paused
   *  and not yet due — show "First meal not logged" / the dashboard card.
   *  Older API builds omit these four fields. */
  needs_first_feeding?: boolean;
  /** Never-fed animals only: local days since the later of the created day and date_acquired. */
  days_since_baseline?: number | null;
  /** Newest feeding of either kind; set only when "refusal restarts the wait" is on. */
  last_offered_date?: string | null;
  /** Plant-eater with no keeper interval: listed and feedable, never due ("No schedule"). */
  no_schedule?: boolean;
}

/**
 * Fetch the feeding-status board for the whole collection. `tz` is the
 * device's `getTimezoneOffset()` (minutes) so "days since" is computed in
 * the keeper's local calendar, not a UTC-midnight floor.
 */
export async function listAnimalFeedingStatus(
  tz: number,
): Promise<AnimalFeedingStatus[]> {
  const { data } = await apiClient.get<AnimalFeedingStatus[]>(
    `/animals/feeding-status?tz_offset_minutes=${tz}`,
  );
  return data;
}

export interface BulkFeedPayload {
  animal_ids: string[];
  accepted: boolean;
  food_type?: string | null;
  food_size?: string | null;
  quantity?: number | null;
  notes?: string | null;
}

/**
 * `resumed_ids` = ids whose feeding pause was cleared because the animal ate.
 * Surfaced so the keeper is TOLD — they set that pause deliberately, and
 * undoing it silently would be worse than leaving it. Empty on a refusal,
 * since an animal declining food while paused is confirming the pause.
 */
export type BulkFeedResult = BulkFeedingResult;

/**
 * Log one feeding for many animals at once. Online: the backend applies the
 * same food_type / accepted / notes to every id in `animal_ids` and returns
 * how many rows it created (`{ queued: false, result }`), exactly as before
 * plus `client_ids`. Offline: one waiting entry per animal on
 * `/animals/{id}/feedings` (`{ queued: true, queuedIds, notSavedIds }`), so a
 * refused animal fails alone when they are sent.
 */
export async function bulkFeedAnimals(
  payload: BulkFeedPayload,
  opts?: { clientIds?: Record<string, string>; labels?: Record<string, string> },
): Promise<QueueBulkResult> {
  return queueBulkFeedings(payload, opts);
}

// ---------------------------------------------------------------------------
// Transfer / rehome (provenance). Claiming itself is web-first (the shared
// claim link opens the HV web claim page) — there is no mobile claim screen.
// ---------------------------------------------------------------------------

export interface CreateTransferPayload {
  note?: string | null;
  /** PRIVATE seller ledger — never shown to the buyer. */
  sale_price?: number | null;
  include_photos?: boolean;
  /** 1–90 days; backend defaults to 30. */
  expires_in_days?: number;
}

export interface TransferCreateResponse {
  token: string;
  claim_url: string;
  expires_at: string;
}

/**
 * Create a one-time claim link ("rehome") for an animal the caller owns.
 * Returns the claim_url to copy/share. The buyer claims on the HV web page.
 * Mirrors POST /animals/{id}/transfer (transfers.py).
 */
export async function createAnimalTransfer(
  animalId: string,
  payload: CreateTransferPayload,
): Promise<TransferCreateResponse> {
  const { data } = await apiClient.post<TransferCreateResponse>(
    `/animals/${encodeURIComponent(animalId)}/transfer`,
    payload,
  );
  return data;
}

/** Seller cancels a still-pending transfer. */
export async function cancelAnimalTransfer(token: string): Promise<void> {
  await apiClient.post(`/transfers/${encodeURIComponent(token)}/cancel`);
}
