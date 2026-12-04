/**
 * Generic invert API client + taxon registry — ADR-007.
 *
 * Replaces the per-taxon libs (scorpions.ts / centipedes.ts / whip-spiders.ts)
 * with one config-driven surface that the generic mobile invert screens read.
 * Adding a taxon = one entry in INVERT_TAXA + a backend seed + facade routers.
 *
 * Data plane:
 *  - Animal CRUD reads the unified table: list/get/delete via /inverts/,
 *    create via the per-taxon facade POST /{prefix}/ (the InvertCreate schema
 *    forces taxon there and avoids the generic taxon-pattern coupling).
 *  - Logs + species use the per-taxon facade prefix.
 *
 * apiClient baseURL already includes /api/v1 — paths start at the resource.
 */
import { apiClient } from '../services/api';
import { queueLog } from './offline/logs';

// ---------------------------------------------------------------------------
// Taxon registry — the single source of truth for the generic screens.
// ---------------------------------------------------------------------------

export type InvertTaxon =
  // Tarantula IS an invert taxon. It was left out of this union originally
  // because it predates the registry and had its own bespoke screens; the
  // result was a slow accumulation of `taxon === 'tarantula' ? … : …` special
  // cases at every lookup site, and ultimately two detail screens that drifted
  // apart (see ADR-013). Membership here is what makes it stop being special.
  //
  // NOTE: this union is now "every taxon that exists", NOT "every taxon a
  // picker should offer". Use PICKER_TAXA for the latter.
  | 'tarantula'
  | 'scorpion'
  | 'centipede'
  | 'whip_spider'
  | 'vinegaroon'
  | 'true_spider'
  | 'millipede'
  | 'mantis'
  | 'roach'
  | 'isopod'
  | 'other';

export type FeedingMode = 'predator' | 'detritivore' | 'omnivore';
export type Safety = 'harmless' | 'venom';

export interface InvertTaxonMeta {
  key: InvertTaxon;
  label: string;
  /** Bottom-left collection card stamp + add-picker glyph. */
  glyph: string;
  /** Per-animal facade prefix for logs/photos/create, e.g. 'whip-spiders'. */
  prefix: string;
  /** Per-taxon species catalog prefix, e.g. 'whip-spider-species'. */
  speciesPrefix: string;
  /** "Leg span" for whip spiders, "Length" for the rest. */
  sizeLabel: string;
  /** Default husbandry framing. Detritivores skip live-prey cadence. */
  feedingMode: FeedingMode;
  /** Drives the care-sheet safety treatment. */
  safety: Safety;
  /** Default enclosure orientation for the add/edit chip group. */
  defaultEnclosureType: 'arboreal' | 'terrestrial' | 'fossorial';
  /** 'other' is the freehand catch-all (no required species match). */
  freeform?: boolean;
}

export const INVERT_TAXA: Record<InvertTaxon, InvertTaxonMeta> = {
  tarantula: {
    key: 'tarantula', label: 'Tarantula', glyph: '🕷️', prefix: 'tarantulas',
    speciesPrefix: 'species', sizeLabel: 'Leg span (mm)', feedingMode: 'predator',
    safety: 'venom', defaultEnclosureType: 'terrestrial',
  },
  scorpion: {
    key: 'scorpion', label: 'Scorpion', glyph: '🦂', prefix: 'scorpions',
    speciesPrefix: 'scorpion-species', sizeLabel: 'Length (mm)', feedingMode: 'predator',
    safety: 'venom', defaultEnclosureType: 'fossorial',
  },
  centipede: {
    key: 'centipede', label: 'Centipede', glyph: '🐛', prefix: 'centipedes',
    speciesPrefix: 'centipede-species', sizeLabel: 'Length (mm)', feedingMode: 'predator',
    safety: 'venom', defaultEnclosureType: 'fossorial',
  },
  whip_spider: {
    key: 'whip_spider', label: 'Whip spider', glyph: '🕸️', prefix: 'whip-spiders',
    speciesPrefix: 'whip-spider-species', sizeLabel: 'Leg span (mm)', feedingMode: 'predator',
    safety: 'harmless', defaultEnclosureType: 'arboreal',
  },
  vinegaroon: {
    key: 'vinegaroon', label: 'Vinegaroon', glyph: '🦂', prefix: 'vinegaroons',
    speciesPrefix: 'vinegaroon-species', sizeLabel: 'Length (mm)', feedingMode: 'predator',
    safety: 'harmless', defaultEnclosureType: 'fossorial',
  },
  true_spider: {
    key: 'true_spider', label: 'True spider', glyph: '🕷', prefix: 'true-spiders',
    speciesPrefix: 'true-spider-species', sizeLabel: 'Leg span (mm)', feedingMode: 'predator',
    safety: 'venom', defaultEnclosureType: 'arboreal',
  },
  millipede: {
    key: 'millipede', label: 'Millipede', glyph: '🪱', prefix: 'millipedes',
    speciesPrefix: 'millipede-species', sizeLabel: 'Length (mm)', feedingMode: 'detritivore',
    safety: 'harmless', defaultEnclosureType: 'terrestrial',
  },
  mantis: {
    key: 'mantis', label: 'Mantis', glyph: '🦗', prefix: 'mantises',
    speciesPrefix: 'mantis-species', sizeLabel: 'Length (mm)', feedingMode: 'predator',
    safety: 'harmless', defaultEnclosureType: 'arboreal',
  },
  roach: {
    key: 'roach', label: 'Roach', glyph: '🪳', prefix: 'roaches',
    speciesPrefix: 'roach-species', sizeLabel: 'Length (mm)', feedingMode: 'omnivore',
    safety: 'harmless', defaultEnclosureType: 'terrestrial',
  },
  isopod: {
    key: 'isopod', label: 'Isopod', glyph: '🪲', prefix: 'isopods',
    speciesPrefix: 'isopod-species',
    // Isopods are measured nose-to-tail like any crustacean, not by leg span.
    sizeLabel: 'Length (mm)',
    // Detritivores: leaf litter, decaying wood, with calcium and protein
    // supplemented. No live-prey cadence, so no feeding-status nagging.
    feedingMode: 'detritivore',
    safety: 'harmless',
    defaultEnclosureType: 'terrestrial',
  },
  other: {
    key: 'other', label: 'Other invertebrate', glyph: '🐾', prefix: 'other-inverts',
    speciesPrefix: 'other-invert-species', sizeLabel: 'Size (mm)', feedingMode: 'predator',
    safety: 'harmless', defaultEnclosureType: 'terrestrial', freeform: true,
  },
};

/** Every taxon, in display order. Tarantula leads — it's the biggest surface. */
export const INVERT_TAXON_ORDER: InvertTaxon[] = [
  'tarantula', 'scorpion', 'centipede', 'whip_spider', 'vinegaroon',
  'true_spider', 'millipede', 'mantis', 'roach', 'isopod', 'other',
];

/**
 * Taxa a COLONY picker should offer.
 *
 * RESOLVED 2026-09-08 — the blanket tarantula exclusion is gone.
 *
 * The exclusion existed because communal keeping is a fringe practice with a
 * poor survival record. True as a generalisation, false at the species level:
 * Monocentropus balfouri, Neoholothele incei and several Hapalopus spp. are
 * kept communally as established practice, not as an experiment. The cost was
 * concrete — two of the three colonies in production are tarantulas, so the
 * app refused to offer the one thing keepers were actually using it for.
 *
 * The fix agreed at the time was NOT "add tarantula here" but a per-species
 * signal the picker reads. That signal now exists on every catalog:
 * `communal_suitable` on invert_species and scorpion_species, and on `species`
 * as of com_20260908. The honesty therefore lives one level down — the add
 * flow gates its population control on the species flag and shows a
 * cannibalism warning next to it — and this list no longer needs to carry it.
 *
 * Kept as a named constant rather than folded back into INVERT_TAXON_ORDER
 * because "every taxon that exists" and "every taxon a picker offers" are
 * still different questions, and collapsing them is what made a tarantula
 * metadata lookup silently return undefined the last time.
 */
export const PICKER_TAXA: InvertTaxon[] = INVERT_TAXON_ORDER;

/**
 * Type guard for "is this a known taxon".
 *
 * NB: this now returns true for 'tarantula'. If you're using it to mean "is
 * this offerable in a colony picker", you want PICKER_TAXA.includes() instead.
 */
export function isInvertTaxon(t: string | null | undefined): t is InvertTaxon {
  return t != null && t in INVERT_TAXA;
}

/**
 * The feeding mode to act on — same rule as the API's effective_feeding_mode
 * (apps/api/app/utils/feeding_mode.py): a species that says it grazes wins;
 * otherwise the taxon's `feedingMode` above decides. A species 'predator'
 * never overrides a grazing taxon (it's the column's default, so it is more
 * likely unset than a claim). Web copy: apps/web/src/lib/inverts.ts.
 */
export function effectiveFeedingMode(taxon: string | null | undefined, speciesMode?: string | null): FeedingMode {
  const m = (speciesMode ?? '').trim().toLowerCase();
  if (m === 'detritivore' || m === 'omnivore') return m;
  return isInvertTaxon(taxon) ? INVERT_TAXA[taxon].feedingMode : 'predator';
}

/** True when "prey size" and a feeding cadence mean nothing for this animal. */
export function isGrazer(taxon: string | null | undefined, speciesMode?: string | null): boolean {
  return effectiveFeedingMode(taxon, speciesMode) !== 'predator';
}

export const FEEDING_MODE_LABELS: Record<FeedingMode, string> = {
  predator: 'Predator (live prey)',
  detritivore: 'Detritivore (decaying matter)',
  omnivore: 'Omnivore',
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Sex = 'male' | 'female' | 'unknown';
export type Source = 'bred' | 'bought' | 'wild_caught';
export type Visibility = 'private' | 'public';
export type CareLevel = 'beginner' | 'intermediate' | 'advanced';

export interface Invert {
  id: string;
  user_id: string;
  taxon: InvertTaxon;
  species_id: string | null;
  enclosure_id: string | null;
  name: string | null;
  common_name: string | null;
  scientific_name: string | null;
  sex: Sex | null;
  date_acquired: string | null;
  source: Source | null;
  price_paid: string | null;
  /** sling | juvenile | adult | null. Drives the species+stage feeding cadence
   *  and gates market-signal eligibility. */
  life_stage: string | null;
  current_instar: number | null;
  current_length_mm: string | null;
  enclosure_type: string | null;
  enclosure_size: string | null;
  substrate_type: string | null;
  substrate_depth: string | null;
  last_substrate_change: string | null;
  target_temp_min: string | null;
  target_temp_max: string | null;
  target_humidity_min: string | null;
  target_humidity_max: string | null;
  water_dish: boolean;
  misting_schedule: string | null;
  last_enclosure_cleaning: string | null;
  enclosure_notes: string | null;
  /** Room / rack / shelf. Canonicalised per keeper server-side — send whatever
   *  they typed, read back the spelling the server settled on. */
  location?: string | null;
  feeding_paused_reason: string | null;
  feeding_paused_until: string | null;
  /** ADR-017 — the keeper's own cadence in days. null means the app derives it
   *  from the care sheet or life stage, which is the default for everyone. */
  feeding_interval_days: number | null;
  photo_url: string | null;
  is_public: boolean;
  visibility: Visibility | null;
  notes: string | null;
  created_at: string;
  updated_at: string | null;
  // Provenance / transfer ("rehome") — BRIEF-animal-transfer-provenance
  provenance?: Record<string, any> | null;
  bred_by_user_id?: string | null;
  origin_keeper_name?: string | null;
  transferred_out_at?: string | null;

  /** Death (ADR-015). A non-null died_at makes this a historical record: kept
   *  in full, with every log, but out of the collection, the free-tier count,
   *  feeding status and every reminder. Set via markDied, never a plain edit. */
  died_at?: string | null;
  death_cause?: DeathCause | null;
  death_notes?: string | null;
}

/** Offered, never demanded. `unknown` is a real answer — most invertebrate
 *  deaths are genuinely unexplained, and a keeper who doesn't know should be
 *  able to say so rather than leave a blank that reads as an omission. */
export type DeathCause =
  | 'bad_molt'
  | 'dehydration'
  | 'dks'
  | 'illness'
  | 'injury'
  | 'escaped'
  | 'old_age'
  | 'unknown'
  | 'other';

export const DEATH_CAUSE_LABELS: Record<DeathCause, string> = {
  bad_molt: 'Bad molt',
  dehydration: 'Dehydration',
  dks: 'DKS',
  illness: 'Illness',
  injury: 'Injury',
  escaped: 'Escaped, never found',
  old_age: 'Old age',
  unknown: "I don't know",
  other: 'Something else',
};

/** Display order. `unknown` sits high on purpose — it's the honest answer for
 *  most invertebrate deaths, and burying it at the bottom would nudge people
 *  into guessing a cause they didn't observe. */
export const DEATH_CAUSE_ORDER: DeathCause[] = [
  'bad_molt', 'unknown', 'dehydration', 'dks', 'illness', 'injury',
  'escaped', 'old_age', 'other',
];

export interface TransferCreateResponse {
  token: string;
  claim_url: string;
  expires_at: string;
}

export type InvertCreate = Partial<Omit<Invert, 'id' | 'user_id' | 'taxon' | 'created_at' | 'updated_at' | 'is_public'>>;
export type InvertUpdate = InvertCreate;

export interface InvertSpecies {
  id: string;
  taxon: InvertTaxon;
  scientific_name: string;
  scientific_name_lower: string;
  slug: string;
  common_names: string[];
  genus: string | null;
  family: string | null;
  order_name: string | null;
  care_level: CareLevel | null;
  temperament: string | null;
  native_region: string | null;
  adult_size: string | null;
  adult_length_min_mm: string | null;
  adult_length_max_mm: string | null;
  growth_rate: string | null;
  type: string | null;
  temperature_min: number | null;
  temperature_max: number | null;
  humidity_min: number | null;
  humidity_max: number | null;
  enclosure_size_sling: string | null;
  enclosure_size_juvenile: string | null;
  enclosure_size_adult: string | null;
  substrate_depth: string | null;
  substrate_type: string | null;
  feeding_mode: FeedingMode | null;
  prey_size: string | null;
  feeding_frequency_sling: string | null;
  feeding_frequency_juvenile: string | null;
  feeding_frequency_adult: string | null;
  water_dish_required: boolean;
  communal_suitable: boolean;
  venom_severity: string | null;
  venom_notes: string | null;

  // ── Safety for the taxa that have no venom ───────────────────────────────
  // A millipede has no venom and can still give you a chemical burn —
  // benzoquinones stain skin brown for days and hurt badly in the eyes. A
  // vinegaroon sprays concentrated acetic acid. `venom_severity` is the wrong
  // frame for both, so until these existed the care sheet called them
  // "harmless", which is the kind of true-sounding wrong that gets someone hurt.
  defensive_secretion: string | null;
  defensive_secretion_notes: string | null;
  // The two escape facts. For a roach these ARE the husbandry question: a
  // flying species needs a locking lid, a smooth-climber needs a barrier.
  can_fly: boolean | null;
  can_climb_smooth: boolean | null;

  // ── Growth staging ───────────────────────────────────────────────────────
  // sling/juvenile/adult is tarantula vocabulary that fits three of eleven
  // taxa. A mantis is L1–L7, a scorpion 2i–7i.
  stage_scheme: string | null;
  typical_instars_to_maturity: number | null;

  // ── Detritivore husbandry ────────────────────────────────────────────────
  // Calcium deficiency and a tub that's wet or dry end to end are the two
  // commonest ways a beginner loses an isopod or millipede culture.
  supplemental_calcium_required: boolean | null;
  moisture_gradient_required: boolean | null;
  bioactive_suitable: boolean | null;

  // ── Myriapod anatomy ─────────────────────────────────────────────────────
  // Seeded for centipedes AND millipedes, but until now rendered only on a
  // legacy per-taxon screen nothing links to.
  developmental_class: string | null;
  typical_segment_count: number | null;
  typical_leg_pair_count: number | null;

  care_guide: string | null;
  image_url: string | null;
  /** CC-BY credit line. The column has existed on invert_species all along;
   *  it was just missing from this interface, so the care sheet had no way to
   *  render it. All 93 non-tarantula images are credited in the DB. */
  image_attribution: string | null;
  is_verified: boolean;
  times_kept: number;
}

export interface InvertFeedingLog { id: string; invert_id: string | null; fed_at: string; food_type: string | null; food_size: string | null; accepted: boolean; notes: string | null; /** Prey items offered (1 when not counted). */ quantity?: number; /** Set only when a sitter logged it via a sitter link. */ sitter_name?: string | null; /** Set when a co-keeper logged it (null = the owner). */ logged_by_user_id?: string | null; logged_by_name?: string | null; }
/** successful | stuck | lost_limb | fatal — the backend vocabulary.
 *  Deliberately small: finer gradations would be guesses about a process the
 *  keeper mostly didn't watch. `fatal` records a death IN the molt and does
 *  NOT retire the animal — that stays a deliberate act on the animal itself. */
export type MoltOutcome = 'successful' | 'stuck' | 'lost_limb' | 'fatal';

export interface InvertMoltLog {
  id: string;
  invert_id: string | null;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
  molted_at: string;
  premolt_started_at: string | null;
  /** The molt after which this animal will not molt again (ult_20260911).
   *  Suppresses premolt prediction entirely — a matured male tarantula has
   *  hooks and emboli and is done. Not tarantula-only: mantids terminate in
   *  both sexes. */
  is_ultimate?: boolean;
  /** Keeper-set post-molt feeding pause in days (null = the default, 0 = none). */
  feeding_pause_days?: number | null;
  notes: string | null;
  // Per-molt measurements (ADR-008 growth module). Columns are named
  // leg_span_* for legacy reasons; for non-spider taxa the value is the
  // body length — labels come from growthLengthLabel() in taxon-modules.
  leg_span_before?: number | string | null;
  leg_span_after?: number | string | null;
  weight_before?: number | string | null;
  weight_after?: number | string | null;
  /** How the molt went (ADR-015). Null means NOT STATED, not "fine" — most
   *  molts are routine and go unremarked, and defaulting to successful would
   *  claim a judgment nobody made. Molting is the most dangerous thing these
   *  animals do and the most common way one dies, so the exceptions are the
   *  whole point of the field. */
  outcome?: MoltOutcome | null;
  complication_notes?: string | null;
}

/** Optional per-molt measurements accepted by the molt endpoints. */
export interface InvertMoltMeasurements {
  /** When premolt was first observed. Optional and often genuinely unknown.
   *  Feeds premolt_service's interval analysis. */
  premolt_started_at?: string | null;
  /** The ultimate molt (ult_20260911) — permanently suppresses premolt
   *  prediction for this animal. Sent explicitly rather than omitted so an
   *  edit can UNSET it, not just set it. */
  is_ultimate?: boolean;
  /** Post-molt pause override, 0–60 days. Omitted = leave as is / use the default. */
  feeding_pause_days?: number | null;
  leg_span_before?: number | null;
  leg_span_after?: number | null;
  weight_before?: number | null;
  weight_after?: number | null;
  /** How the molt went (ADR-015). Null means NOT STATED, not "fine" — most
   *  molts are routine and go unremarked, and defaulting to successful would
   *  claim a judgment nobody made. Molting is the most dangerous thing these
   *  animals do and the most common way one dies, so the exceptions are the
   *  whole point of the field. */
  outcome?: MoltOutcome | null;
  complication_notes?: string | null;
}

/** Growth analytics from /inverts/{id}/growth (mirrors GrowthChart's shape). */
export interface InvertGrowthAnalytics {
  invert_id: string;
  data_points: {
    date: string;
    weight: number | string | null;
    leg_span: number | string | null;
    days_since_previous: number | null;
    weight_change: number | string | null;
    leg_span_change: number | string | null;
  }[];
  total_molts: number;
  average_days_between_molts: number | null;
  total_weight_gain: number | string | null;
  total_leg_span_gain: number | string | null;
  growth_rate_weight: number | string | null;
  growth_rate_leg_span: number | string | null;
  last_molt_date: string | null;
  days_since_last_molt: number | null;
}
export interface InvertSubstrateChange { id: string; invert_id: string | null; changed_at: string; substrate_type: string | null; substrate_depth: string | null; reason: string | null; notes: string | null; /** Set when a co-keeper logged it (null = the owner). */ logged_by_user_id?: string | null; logged_by_name?: string | null; }
// taken_at / created_at feed the photo timeline (the API has always sent them).
export interface InvertPhoto { id: string; url: string; thumbnail_url: string | null; caption: string | null; taken_at?: string | null; created_at?: string | null; }

/**
 * Hydration events (car_20260909).
 *
 * Three types because they're three different acts: `overflow` deliberately
 * floods the dish to damp the substrate for moisture-dependent species, and
 * `misted` is what slings and mantids actually drink from — many never have a
 * dish at all. Collapsing them into "watered" would make the log agree with
 * itself and disagree with the animal.
 *
 * There is deliberately no "due" or "days since" anywhere in this feature. See
 * the model docstring: we have no evidence base for a hydration cadence, and a
 * derived deadline in a warning colour would be a fabricated number.
 */
export type CareLogType = 'water_dish' | 'overflow' | 'misted';

export interface InvertCareLog {
  id: string;
  invert_id: string;
  log_type: CareLogType;
  logged_at: string;
  notes: string | null;
  created_at: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
}

/** Keep in lockstep with CARE_LOG_TYPES in app/models/care_log.py. */
export const CARE_LOG_LABELS: Record<CareLogType, string> = {
  water_dish: 'Water dish refreshed',
  overflow: 'Dish overflowed',
  misted: 'Misted',
};

/** Shorter forms for chips and dense rows. */
export const CARE_LOG_SHORT: Record<CareLogType, string> = {
  water_dish: 'Water',
  overflow: 'Overflow',
  misted: 'Misted',
};

// ---------------------------------------------------------------------------
// Animal CRUD
// ---------------------------------------------------------------------------

/** List the whole cross-taxon collection (every invert taxon). */
/** `collection` = the owner's user id when reading a collection shared with you. */
export async function listInverts(collection?: string | null): Promise<Invert[]> {
  const { data } = await apiClient.get<Invert[]>('/inverts/', {
    params: collection ? { collection } : undefined,
  });
  return data;
}

export async function getInvert(id: string): Promise<Invert> {
  const { data } = await apiClient.get<Invert>(`/inverts/${id}`);
  return data;
}

/** Create via the generic surface — taxon goes in the body (works for
 * every taxon; no per-taxon router required). */
export async function createInvert(taxon: InvertTaxon, payload: InvertCreate, collection?: string | null): Promise<Invert> {
  // `collection` = the owner's id when adding to a collection shared with you
  // (co-keepers); the animal then belongs to — and counts against — them.
  const { data } = await apiClient.post<Invert>('/inverts/', { taxon, ...payload }, collection ? { params: { collection } } : undefined);
  return data;
}

export async function updateInvert(id: string, payload: InvertUpdate): Promise<Invert> {
  const { data } = await apiClient.put<Invert>(`/inverts/${id}`, payload);
  return data;
}

/**
 * Correct an animal's taxon, keeping its whole history.
 *
 * Its own endpoint rather than a field on updateInvert, and deliberately not
 * part of InvertUpdate: server-side this deletes a legacy mirror row and
 * rewrites foreign keys across every log table. It has to be asked for on
 * purpose, never as a side effect of a form echoing back what it fetched.
 *
 * Pass `speciesId` whenever the keeper picked one. Omitting it does NOT keep
 * the old link — the server clears a species belonging to the previous taxon,
 * because a jumping spider carrying a tarantula's species_id would drive the
 * wrong care sheet and the wrong feeding cadence.
 *
 * Can reject with 409 when records exist that the change would destroy; in
 * that case nothing was modified. Render `detail.message` — see
 * describeTaxonChangeError.
 */
export async function changeInvertTaxon(
  id: string,
  taxon: InvertTaxon,
  speciesId?: string | null,
): Promise<Invert> {
  const { data } = await apiClient.post<Invert>(`/inverts/${id}/change-taxon`, {
    taxon,
    species_id: speciesId ?? null,
  });
  return data;
}

/** Human-readable reason a taxon change was refused.
 *
 * The 409 body is `{message, orphan_rows}` rather than a bare string, so the
 * generic "detail is a string" path would show a keeper "[object Object]".
 */
export function describeTaxonChangeError(e: any): string {
  const detail = e?.response?.data?.detail;
  if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
    return detail.message;
  }
  if (typeof detail === 'string' && detail.trim()) return detail;
  if (!e?.response) return 'No response from the server. Check your connection and try again.';
  return 'Something went wrong. Your animal was not changed.';
}

/**
 * ADR-017 Phase 3 — apply one feeding cadence across the collection.
 *
 * `days = null` clears the override everywhere, so a keeper who set a cadence
 * collection-wide has the same reach to undo it.
 *
 * Scoped server-side to the caller's living, untransferred animals; deceased
 * and transferred records are deliberately excluded.
 */
export async function bulkSetFeedingCadence(days: number | null): Promise<number> {
  const { data } = await apiClient.post<{ updated: number }>(
    '/inverts/bulk-feeding-cadence',
    { feeding_interval_days: days, apply_to_all: true },
  );
  return data.updated;
}

export async function deleteInvert(id: string): Promise<void> {
  await apiClient.delete(`/inverts/${id}`);
}

/** Create a transfer ("rehome") claim link for an animal the caller owns. */
export async function createInvertTransfer(
  id: string,
  payload: { note?: string | null; sale_price?: number | null; include_photos?: boolean },
): Promise<TransferCreateResponse> {
  const { data } = await apiClient.post<TransferCreateResponse>(`/inverts/${id}/transfer`, payload);
  return data;
}

// ---------------------------------------------------------------------------
// Species catalog (public)
// ---------------------------------------------------------------------------

export async function listInvertSpecies(taxon: InvertTaxon, limit = 200): Promise<InvertSpecies[]> {
  const { data } = await apiClient.get<InvertSpecies[]>('/invert-species/', { params: { taxon, limit } });
  return data;
}

export async function searchInvertSpecies(taxon: InvertTaxon, q: string, limit = 8): Promise<InvertSpecies[]> {
  const { data } = await apiClient.get<InvertSpecies[]>('/invert-species/search', { params: { q, taxon, limit } });
  return data;
}

/** A typed name the catalog recognises (apps/api/app/services/species_match.py).
 *  `kind`: 'exact' ignores capitals/spacing/quotes, 'close' is a typo away,
 *  'epithet' means only the second word was typed and it is unique in `taxon`. */
export interface SpeciesNameMatch {
  match: { id: string; scientific_name: string; common_name: string | null; taxon: InvertTaxon; slug: string | null; kind: 'exact' | 'close' | 'epithet' } | null;
  /** Catalog spelling of the genus we recognised, and its taxon if unambiguous. */
  genus: string | null;
  genus_taxon: InvertTaxon | null;
  /** 'group' when the name is a family/subfamily ("Theraphosinae sp."). */
  rank?: 'genus' | 'group' | null;
}

export async function matchSpeciesName(name: string, taxon?: InvertTaxon | null): Promise<SpeciesNameMatch> {
  const { data } = await apiClient.get<SpeciesNameMatch>('/invert-species/match', { params: { name, ...(taxon ? { taxon } : {}) } });
  return data;
}

export async function getInvertSpecies(id: string): Promise<InvertSpecies> {
  // The unified catalog returns any taxon by id.
  const { data } = await apiClient.get<InvertSpecies>(`/invert-species/${id}`);
  return data;
}

// ---------------------------------------------------------------------------
// Logs (parented by invert_id, reached through the per-taxon prefix)
// ---------------------------------------------------------------------------

// Logs go through the generic /inverts/{id}/… endpoints (ADR-007). The
// `taxon` arg is kept on the signatures for call-site clarity but isn't
// needed in the URL — any owned invert works.
export async function listInvertFeedings(_taxon: InvertTaxon, id: string): Promise<InvertFeedingLog[]> {
  const { data } = await apiClient.get<InvertFeedingLog[]>(`/inverts/${id}/feedings`);
  return data;
}
/** Feeding summary for one animal — taxon-agnostic. */
export interface InvertFeedingStats {
  invert_id: string;
  total_feedings: number;
  total_accepted: number;
  acceptance_rate: number;
  last_feeding_date: string | null;
  days_since_last_feeding: number | null;
  is_feeding_paused: boolean;
  feeding_paused_reason: string | null;
  feeding_paused_until: string | null;
  /** Automatic post-molt wait: reminders resume on this day (YYYY-MM-DD, local). Not a keeper pause. */
  post_molt_pause_until?: string | null;
  /** Last day an animal was offered food (accepted or refused), YYYY-MM-DD. */
  last_offered_date?: string | null;
  /** Species + life-stage aware. null = detritivore (no live-prey cadence).
   *  NOTE: for everything else the backend supplies a fallback rather than
   *  null, so check interval_source before presenting this as a schedule. */
  interval_days: number | null;
  /** 'keeper' = they set it themselves (ADR-017); 'species' = from the care
   *  sheet; 'stage_default' / 'generic_default' = a guess. Never render a
   *  default as a species schedule, and never render a keeper's own number as
   *  though it were species knowledge. */
  interval_source: string | null;
  is_overdue: boolean;
  /** Day-one: no feeding logged yet and a first meal is due (server rule). */
  needs_first_feeding?: boolean;
}

export async function getInvertFeedingStats(id: string): Promise<InvertFeedingStats> {
  // Calendar days in the keeper's zone — see the endpoint's tz_offset_minutes.
  const res = await apiClient.get(`/inverts/${id}/feeding-stats`, {
    params: { tz_offset_minutes: new Date().getTimezoneOffset() },
  });
  return res.data;
}

/**
 * Log a feeding. Goes through the offline outbox (src/lib/offline/logs.ts):
 * online it is today's POST plus a client_id and returns the saved row
 * (`queued: false`); offline the entry is kept on this phone and sent later
 * (`queued: true`, no row yet - the caller shows the "Saved on this phone"
 * toast). Pass `clientId` from useAttemptIds so a second press reuses it.
 */
export async function createInvertFeeding(
  _taxon: InvertTaxon,
  id: string,
  payload: { fed_at: string; food_type?: string | null; food_size?: string | null; accepted?: boolean; notes?: string | null; quantity?: number },
  opts?: { clientId?: string; label?: string },
): Promise<{ queued: boolean; log: InvertFeedingLog | null }> {
  const res = await queueLog('feeding', id, `/inverts/${id}/feedings`, payload, opts);
  return { queued: res.queued, log: res.queued ? null : (res.result as InvertFeedingLog) };
}
export async function listInvertMolts(_taxon: InvertTaxon, id: string): Promise<InvertMoltLog[]> {
  const { data } = await apiClient.get<InvertMoltLog[]>(`/inverts/${id}/molts`);
  return data;
}
/**
 * Log a molt. Goes through the offline outbox like createInvertFeeding:
 * online it is today's POST plus a client_id and returns the saved row
 * (`queued: false`); offline the molt is kept on this phone and sent later
 * (`queued: true`, no row yet). The body carries its own `molted_at`, so a
 * late send keeps the day the keeper picked. Instar count, premolt and growth
 * are worked out by the server once it arrives, never on the phone.
 */
export async function createInvertMolt(
  _taxon: InvertTaxon,
  id: string,
  payload: { molted_at: string; notes?: string | null } & InvertMoltMeasurements,
  opts?: { clientId?: string; label?: string },
): Promise<{ queued: boolean; log: InvertMoltLog | null }> {
  const res = await queueLog('molt', id, `/inverts/${id}/molts`, payload, opts);
  return { queued: res.queued, log: res.queued ? null : (res.result as InvertMoltLog) };
}

/**
 * The legacy tarantula molt form's create (`POST /tarantulas/{id}/molts`),
 * through the offline outbox the same way. Same body as before plus a client_id.
 */
export async function createTarantulaMolt(
  id: string,
  payload: { molted_at: string } & Record<string, unknown>,
  opts?: { clientId?: string; label?: string },
): Promise<{ queued: boolean; log: { id: string } | null }> {
  const res = await queueLog('molt', id, `/tarantulas/${id}/molts`, payload, opts);
  return { queued: res.queued, log: res.queued ? null : (res.result as { id: string }) };
}
/** Growth analytics for any invert (generic endpoint — ADR-008). */
export async function getInvertGrowth(id: string): Promise<InvertGrowthAnalytics> {
  const { data } = await apiClient.get<InvertGrowthAnalytics>(`/inverts/${id}/growth`);
  return data;
}

/** Breeding (ADR-021 Phase D) — taxon-agnostic pairings on the inverts surface. */
/**
 * A pairing parent, resolved server-side.
 *
 * Before this existed, every breeding surface fetched the WHOLE tarantula list
 * and built a lookup map to turn male_id into a name — and since male_id is
 * NULL for any non-tarantula, a scorpion or jumper pairing rendered blank. The
 * server now resolves both parents (services/breeding_service.py), so clients
 * just read them.
 *
 * `taxon` is here so the caller can pick the right breeding vocabulary without
 * a second lookup. A null parent means the animal no longer exists — render
 * "Unknown animal", not empty space.
 */
export interface PairingParent {
  id: string;
  display_name: string;
  name: string | null;
  common_name: string | null;
  scientific_name: string | null;
  sex: string | null;
  taxon: InvertTaxon;
  photo_url: string | null;
}

export interface InvertPairing {
  id: string;
  male_invert_id: string | null;
  female_invert_id: string | null;
  male_parent: PairingParent | null;
  female_parent: PairingParent | null;
  paired_date: string;
  separated_date: string | null;
  pairing_type: string;
  outcome: string;
  notes: string | null;
  /** Advisory notes from the server on create (e.g. a cross-species caution).
   *  Empty on reads — and never a refusal; see the pairings router. */
  warnings?: string[];
}
export async function listInvertPairings(id: string): Promise<InvertPairing[]> {
  const { data } = await apiClient.get<InvertPairing[]>(`/inverts/${id}/pairings`);
  return data;
}
export async function createInvertPairing(payload: {
  male_invert_id: string;
  female_invert_id: string;
  paired_date: string;
  pairing_type?: string;
}): Promise<InvertPairing> {
  const { data } = await apiClient.post<InvertPairing>(`/inverts/pairings`, payload);
  return data;
}
/** Same-taxon collection for the breeding mate picker. */
export async function listInvertsByTaxon(taxon: InvertTaxon): Promise<Invert[]> {
  const { data } = await apiClient.get<Invert[]>(`/inverts/?taxon=${taxon}`);
  return data;
}
/** Single molt log by id — powers measurement prefill on the edit form. */
export async function getInvertMolt(moltId: string): Promise<InvertMoltLog> {
  const { data } = await apiClient.get<InvertMoltLog>(`/molts/${moltId}`);
  return data;
}
export async function listInvertSubstrateChanges(_taxon: InvertTaxon, id: string): Promise<InvertSubstrateChange[]> {
  const { data } = await apiClient.get<InvertSubstrateChange[]>(`/inverts/${id}/substrate-changes`);
  return data;
}
export async function createInvertSubstrateChange(_taxon: InvertTaxon, id: string, payload: { changed_at: string; substrate_type?: string | null; substrate_depth?: string | null; reason?: string | null; notes?: string | null }): Promise<InvertSubstrateChange> {
  const { data } = await apiClient.post<InvertSubstrateChange>(`/inverts/${id}/substrate-changes`, payload);
  return data;
}
export async function listInvertPhotos(_taxon: InvertTaxon, id: string): Promise<InvertPhoto[]> {
  const { data } = await apiClient.get<InvertPhoto[]>(`/inverts/${id}/photos`);
  return data;
}
export async function uploadInvertPhoto(_taxon: InvertTaxon, id: string, form: FormData): Promise<InvertPhoto> {
  const { data } = await apiClient.post<InvertPhoto>(`/inverts/${id}/photos`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  return data;
}

// ---------------------------------------------------------------------------
// Log + photo mutations (ADR-008). These hit the by-id endpoints, which are
// polymorphic on the backend (_*_owner_parent covers invert_id), so the same
// rich edit/delete + set-hero UX tarantulas have works for every taxon.
// ---------------------------------------------------------------------------

export async function updateInvertFeeding(feedingId: string, payload: { fed_at?: string; food_type?: string | null; food_size?: string | null; accepted?: boolean; notes?: string | null; quantity?: number }): Promise<InvertFeedingLog> {
  const { data } = await apiClient.put<InvertFeedingLog>(`/feedings/${feedingId}`, payload);
  return data;
}
export async function deleteInvertFeeding(feedingId: string): Promise<void> {
  await apiClient.delete(`/feedings/${feedingId}`);
}
export async function updateInvertMolt(moltId: string, payload: { molted_at?: string; notes?: string | null } & InvertMoltMeasurements): Promise<InvertMoltLog> {
  const { data } = await apiClient.put<InvertMoltLog>(`/molts/${moltId}`, payload);
  return data;
}
export async function deleteInvertMolt(moltId: string): Promise<void> {
  await apiClient.delete(`/molts/${moltId}`);
}
export async function updateInvertSubstrateChange(changeId: string, payload: { changed_at?: string; substrate_type?: string | null; substrate_depth?: string | null; reason?: string | null; notes?: string | null }): Promise<InvertSubstrateChange> {
  const { data } = await apiClient.put<InvertSubstrateChange>(`/substrate-changes/${changeId}`, payload);
  return data;
}
export async function deleteInvertSubstrateChange(changeId: string): Promise<void> {
  await apiClient.delete(`/substrate-changes/${changeId}`);
}

// Care logs (car_20260909). No `_taxon` parameter, unlike the older log
// helpers — those carry one for signature compatibility with the retired
// per-taxon facade routes. Care logs only ever had the one invert-parented
// endpoint, so there's nothing to be compatible with.
export async function listInvertCareLogs(id: string): Promise<InvertCareLog[]> {
  const { data } = await apiClient.get<InvertCareLog[]>(`/inverts/${id}/care-logs`);
  return data;
}
export async function createInvertCareLog(
  id: string,
  payload: { log_type: CareLogType; logged_at: string; notes?: string | null },
): Promise<InvertCareLog> {
  const { data } = await apiClient.post<InvertCareLog>(`/inverts/${id}/care-logs`, payload);
  return data;
}
export async function updateInvertCareLog(
  logId: string,
  payload: { log_type?: CareLogType; logged_at?: string; notes?: string | null },
): Promise<InvertCareLog> {
  const { data } = await apiClient.put<InvertCareLog>(`/care-logs/${logId}`, payload);
  return data;
}
export async function deleteInvertCareLog(logId: string): Promise<void> {
  await apiClient.delete(`/care-logs/${logId}`);
}

/** Promote an existing photo to the invert's hero/primary image. */
export async function setInvertMainPhoto(photoId: string): Promise<void> {
  await apiClient.patch(`/photos/${photoId}/set-main`);
}
export async function deleteInvertPhoto(photoId: string): Promise<void> {
  await apiClient.delete(`/photos/${photoId}`);
}
/** Set the day a photo was taken (photo timeline "Date taken"). Returns the saved taken_at. */
export async function setPhotoTakenAt(photoId: string, takenAt: string | null): Promise<string | null> {
  const { data } = await apiClient.patch<{ taken_at: string | null }>(`/photos/${photoId}`, { taken_at: takenAt });
  return data.taken_at;
}

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

export function invertDisplayName(i: Invert): string {
  return i.name || i.common_name || i.scientific_name || `Unnamed ${INVERT_TAXA[i.taxon]?.label.toLowerCase() ?? 'invert'}`;
}

/**
 * MaterialCommunityIcons name for a taxon, for use as real UI (placeholders,
 * list rows, filter chips) rather than decoration.
 *
 * The `glyph` field on INVERT_TAXA is an emoji. Emoji render at the platform's
 * own colours and sizes, so a row that mixes an emoji for one taxon with an
 * MDI icon for another looks broken — which is exactly what happened on the
 * dashboard, where tarantulas got a dim MDI spider next to bright emoji
 * scorpions. Use this everywhere the icon is functional; keep the emoji for
 * the add-picker, where the playfulness is deliberate.
 *
 * Takes a plain string because feeding-status rows carry `taxon: string`, and
 * 'tarantula' is not in InvertTaxon (the registry excludes it by design).
 */
/**
 * Every name below was verified present in the bundled glyph map:
 *
 *   node -e "const m=require('@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/MaterialCommunityIcons.json');console.log('spider' in m)"
 *
 * `ladybug-outline` is NOT present and must not be used — an unknown name
 * renders an empty box silently rather than throwing, so a typo ships.
 *
 * Tarantula and true spider deliberately share `spider`: they're both
 * Araneae, and MDI has exactly three spider glyphs for four arachnid taxa.
 * Sharing where the animals genuinely are alike beats inventing a difference.
 */
export function taxonMdiIcon(taxon: string): string {
  switch (taxon) {
    case 'tarantula':
    case 'true_spider':
      return 'spider';
    case 'scorpion':
      return 'zodiac-scorpio';
    case 'vinegaroon':
      // Distinct from scorpion — resolves the duplicate-glyph collision the
      // emoji registry has (both were 🦂).
      return 'spider-thread';
    case 'whip_spider':
      return 'spider-web';
    case 'centipede':
      return 'bug-outline';
    case 'millipede':
      return 'slash-forward';
    case 'mantis':
      return 'grass';
    case 'roach':
      return 'dots-hexagon';
    case 'isopod':
      // Deliberately the same family as centipede rather than a guessed name
      // like 'ladybug' or 'shield-bug'. I couldn't verify those against the
      // bundled glyph map from here, and an unverified MDI name renders as a
      // blank box in production. Swap it for something more isopod-ish once
      // you've eyeballed it on a device.
      return 'bug-outline';
    default:
      return 'paw';
  }
}

// --- Death (ADR-015) -------------------------------------------------------

/**
 * Record that an animal died.
 *
 * A terminal state, never a delete: the record and all its logs are kept. The
 * animal drops out of the collection, the free-tier count, feeding status and
 * every reminder — nothing will ask you to feed it again.
 *
 * Its own endpoint rather than a field on updateInvert, so this can't happen
 * by accident from an incidental edit.
 */
export async function markInvertDied(
  id: string,
  payload: { died_at?: string | null; death_cause?: DeathCause | null; death_notes?: string | null },
): Promise<Invert> {
  const { data } = await apiClient.post<Invert>(`/inverts/${id}/died`, payload);
  return data;
}

/** Undo a mark-as-died. Exists so a mis-tap doesn't leave someone living with
 *  a memorial for an animal sitting in front of them. */
export async function reviveInvert(id: string): Promise<Invert> {
  const { data } = await apiClient.post<Invert>(`/inverts/${id}/revive`, {});
  return data;
}

/**
 * Which lifecycle view of the collection to fetch.
 *
 * One param rather than independent booleans: with two flags the precedence
 * between them was load-bearing, and a third terminal state would have made
 * that worse. These are mutually exclusive by nature — an animal is in your
 * collection, or handed off, or gone.
 */
export type CollectionStatus = 'active' | 'transferred' | 'deceased';

export async function listInvertsByStatus(status: CollectionStatus): Promise<Invert[]> {
  const { data } = await apiClient.get<Invert[]>(`/inverts/?status=${status}`);
  return data;
}

/** The memorial view — animals that have died, records intact. */
export async function listDeceasedInverts(): Promise<Invert[]> {
  return listInvertsByStatus('deceased');
}

// --- Per-animal events (ADR-015 D5) ----------------------------------------

export type AnimalEventType =
  | 'injury' | 'illness' | 'bad_molt' | 'escape' | 'recovered'
  | 'rehoused' | 'vet_visit' | 'observation' | 'death';

export type AnimalEventSeverity = 'minor' | 'moderate' | 'severe';

export interface AnimalEvent {
  id: string;
  invert_id: string | null;
  animal_id: string | null;
  event_type: AnimalEventType;
  occurred_at: string;
  severity: AnimalEventSeverity | null;
  notes: string | null;
  created_at: string;
  /** Set when a co-keeper logged it (null = the owner). */
  logged_by_user_id?: string | null;
  logged_by_name?: string | null;
}

export const ANIMAL_EVENT_LABELS: Record<AnimalEventType, string> = {
  injury: 'Injury',
  illness: 'Illness',
  bad_molt: 'Bad molt',
  escape: 'Escaped',
  recovered: 'Recovered',
  rehoused: 'Rehoused',
  vet_visit: 'Vet visit',
  observation: 'Observation',
  death: 'Died',
};

export const ANIMAL_EVENT_ICONS: Record<AnimalEventType, string> = {
  injury: 'bandage',
  illness: 'thermometer',
  bad_molt: 'alert-circle-outline',
  escape: 'run',
  recovered: 'heart-pulse',
  rehoused: 'home-switch-outline',
  vet_visit: 'medical-bag',
  observation: 'note-text-outline',
  // Deliberately not a skull or a cross. A skull is the wrong register for an
  // animal someone cared about, and a cross imposes a religious frame on
  // someone else's grief.
  death: 'circle-slice-8',
};

/** Severity only means something for injury and illness. Offering it on an
 *  observation would invite a judgment the keeper never made. */
export function eventHasSeverity(t: AnimalEventType): boolean {
  return t === 'injury' || t === 'illness';
}

/** Order for the picker. Observation leads because it's the catch-all people
 *  reach for most; death sits last so nobody taps it by accident. */
export const ANIMAL_EVENT_ORDER: AnimalEventType[] = [
  'observation', 'injury', 'illness', 'bad_molt', 'recovered',
  'escape', 'rehoused', 'vet_visit', 'death',
];

export async function listInvertEvents(id: string): Promise<AnimalEvent[]> {
  const { data } = await apiClient.get<AnimalEvent[]>(`/inverts/${id}/events`);
  return data;
}

export async function createInvertEvent(
  id: string,
  payload: {
    event_type: AnimalEventType;
    occurred_at?: string | null;
    severity?: AnimalEventSeverity | null;
    notes?: string | null;
  },
): Promise<AnimalEvent> {
  const { data } = await apiClient.post<AnimalEvent>(`/inverts/${id}/events`, payload);
  return data;
}

/**
 * Correct an event. Parent-agnostic, like delete.
 *
 * Events get revised more than most logs — an "injury" turns out to have been
 * a mismolt, a severity is downgraded once the animal recovers. Without this
 * the edit screen would create a duplicate instead of updating.
 */
export async function updateAnimalEvent(
  eventId: string,
  payload: {
    event_type?: AnimalEventType;
    occurred_at?: string | null;
    severity?: AnimalEventSeverity | null;
    notes?: string | null;
  },
): Promise<AnimalEvent> {
  const { data } = await apiClient.put<AnimalEvent>(`/animal-events/${eventId}`, payload);
  return data;
}

/** Parent-agnostic — resolves ownership through whichever parent the row has. */
export async function deleteAnimalEvent(eventId: string): Promise<void> {
  await apiClient.delete(`/animal-events/${eventId}`);
}

// ---------------------------------------------------------------------------
// Food vocabulary (audit-2 M6)
// ---------------------------------------------------------------------------

export interface FoodVocabulary {
  /** Chips on the feeding form, most common first. The FIRST item is the
   *  default for a new feeding. Always ends with 'Other', which opens a
   *  free-text field — the typed text is what gets stored. */
  foods: string[];
  /** Whether "Prey size" means anything. Off for grazers: a handful of leaf
   *  litter has no "Medium". */
  preySize: boolean;
}

/**
 * What each taxon is actually fed. Stored as plain text in feeding_logs.food_type,
 * so these are display strings, not codes — but keep the spellings stable
 * (and identical to the colony lists where they overlap), because the prey
 * breakdown in analytics groups on the exact string.
 *
 * Keep in lockstep with apps/web/src/lib/inverts.ts (test_food_vocabulary.py
 * compares the two; test_taxon_lists_in_sync.py checks every taxon is here).
 */
export const FOOD_VOCABULARY: Record<InvertTaxon, FoodVocabulary> = {
  tarantula: { foods: ['Cricket', 'Dubia Roach', 'Red Runner', 'Mealworm', 'Superworm', 'Other'], preySize: true },
  scorpion: { foods: ['Cricket', 'Dubia Roach', 'Red Runner', 'Mealworm', 'Superworm', 'Other'], preySize: true },
  centipede: { foods: ['Cricket', 'Dubia Roach', 'Red Runner', 'Mealworm', 'Superworm', 'Other'], preySize: true },
  // Adults take crickets and roaches; small nymphs start on flies.
  whip_spider: { foods: ['Cricket', 'Red Runner', 'Dubia Roach', 'Fruit fly', 'Other'], preySize: true },
  vinegaroon: { foods: ['Cricket', 'Dubia Roach', 'Red Runner', 'Mealworm', 'Superworm', 'Other'], preySize: true },
  // Jumping spiders and other small true spiders are mostly fed flies.
  true_spider: { foods: ['Fruit fly', 'House fly', 'Blue bottle fly', 'Cricket', 'Red Runner', 'Other'], preySize: true },
  millipede: { foods: ['Leaf litter', 'Rotting wood', 'Veg / greens', 'Fruit', 'Protein (fish flake)', 'Calcium (cuttlebone)', 'Other'], preySize: false },
  mantis: { foods: ['Fruit fly', 'House fly', 'Blue bottle fly', 'Cricket', 'Red Runner', 'Other'], preySize: true },
  roach: { foods: ['Dry gutload', 'Veg / greens', 'Fruit', 'Protein (fish flake)', 'Leaf litter', 'Other'], preySize: false },
  isopod: { foods: ['Leaf litter', 'Rotting wood', 'Veg / greens', 'Fruit', 'Protein (fish flake)', 'Calcium (cuttlebone)', 'Other'], preySize: false },
  other: { foods: ['Cricket', 'Dubia Roach', 'Fruit fly', 'Mealworm', 'Veg / greens', 'Leaf litter', 'Other'], preySize: true },
};

/** The vocabulary for a taxon string off the wire (unknown → "other"). */
export function foodVocabularyFor(taxon: string | null | undefined): FoodVocabulary {
  return (taxon && (FOOD_VOCABULARY as Record<string, FoodVocabulary>)[taxon]) || FOOD_VOCABULARY.other;
}

/**
 * Split a stored food_type into the chip to select and the free text to show.
 * A value that isn't one of this taxon's chips (an older spelling, a food from
 * another list, or something typed under "Other") selects "Other" with the
 * text filled in, so editing a feeding never rewrites what was recorded.
 * Empty/null selects nothing: an unrecorded food stays unrecorded.
 */
export function splitStoredFood(stored: string | null | undefined, foods: string[]): { chip: string; other: string } {
  const value = (stored ?? '').trim();
  if (!value) return { chip: '', other: '' };
  const hit = foods.find((f) => f.toLowerCase() === value.toLowerCase());
  if (hit && hit !== 'Other') return { chip: hit, other: '' };
  return { chip: 'Other', other: hit === 'Other' ? '' : value };
}

/** The food_type to send: the chip, or the typed text under "Other". */
export function foodTypeToSave(chip: string, other: string): string | null {
  if (!chip) return null;
  if (chip === 'Other') return other.trim() || 'Other';
  return chip;
}
