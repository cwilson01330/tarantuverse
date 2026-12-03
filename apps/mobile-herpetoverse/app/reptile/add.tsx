/**
 * Add reptile — Sprint 8 Bundle 4.
 *
 * Slim version of web-herpetoverse `/app/reptiles/add`. Lets a keeper
 * pick taxon (snake, lizard, or frog), then captures the minimum a row
 * needs to be useful: name, sex, scientific name, hatch date, source,
 * optional starting weight + notes.
 *
 * Species autocomplete + enclosure picker are deferred to Bundle 5 —
 * Bundle 4 ships the create flow so keepers can stop hopping to web
 * just to add an animal. Once a row exists they can edit on web (or
 * via Bundle 5's edit screen) to attach a species or enclosure.
 *
 * Routing: on success we replace the route with the detail screen for
 * the new animal so back navigation lands on the collection (not on a
 * stale add screen).
 */
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTheme } from '../../src/contexts/ThemeContext';
import { AppHeader } from '../../src/components/AppHeader';
import { HeaderBackButton } from '../../src/components/HeaderBackButton';
import { withErrorBoundary } from '../../src/components/ErrorBoundary';
import {
  ChipGroup,
  Field,
  FormErrorBanner,
  SubmitButton,
  ThemedInput,
  dateToISO,
  extractErrorMessage,
  todayISO,
} from '../../src/components/forms/FormPrimitives';
import { EnclosurePicker } from '../../src/components/forms/EnclosurePicker';
import { LocationPicker } from '../../src/components/LocationPicker';
import { ReptileSpeciesAutocomplete } from '../../src/components/forms/ReptileSpeciesAutocomplete';
import {
  AddGenesField,
  type PickedGene,
  pickedGenesToPayloads,
} from '../../src/components/forms/AddGenesField';
import { addAnimalGenotype } from '../../src/lib/genes';
import UpgradeModal from '../../src/components/UpgradeModal';
import {
  ANIMAL_TAXA,
  ANIMAL_TAXON_ORDER,
  type AnimalTaxon,
  type CreateAnimalPayload,
  type Sex,
  type Source,
  animalTitle,
  createAnimal,
  getAnimalLimits,
  isAnimalTaxon,
} from '../../src/lib/animals';
import { apiClient } from '../../src/services/api';
import { maybeRequestReview } from '../../src/lib/reviewPrompt';
import {
  FIRST_FEEDING_COPY,
  lastFedIso,
  lastFedPickError,
  parseLocalYmd,
  type LastFedChoice,
} from '../../src/lib/first-feeding';
import { NotificationAskSheet, useNotificationAsk } from '../../src/components/NotificationAskSheet';

// Taxon chips sourced from the registry (ADR-011) — glyph + label per
// entry, in display order. Adding a herp group in lib/animals.ts makes
// it selectable here with no code change.
const TAXON_OPTIONS = ANIMAL_TAXON_ORDER.map((t) => ({
  value: t,
  label: `${ANIMAL_TAXA[t].glyph} ${ANIMAL_TAXA[t].label}`,
}));

// Per-taxon example values for input placeholders, so the form speaks
// the keeper's animal instead of always sounding snake-first. Taxa
// without a bespoke example fall back to a generic prompt via
// `exampleFor()` below.
const TAXON_EXAMPLES: Partial<
  Record<AnimalTaxon, { name: string; common: string; weight: string }>
> = {
  snake: { name: 'Hex', common: 'Ball python', weight: '650' },
  lizard: { name: 'Kiwi', common: 'Leopard gecko', weight: '60' },
  turtle: { name: 'Shelly', common: 'Red-eared slider', weight: '400' },
  tortoise: { name: 'Tank', common: 'Russian tortoise', weight: '350' },
  frog: { name: 'Bean', common: 'Pacman frog', weight: '90' },
  salamander: { name: 'Sal', common: 'Tiger salamander', weight: '40' },
};

const GENERIC_EXAMPLE = { name: 'Rex', common: 'Species name', weight: '100' };

// "When did it last eat?" (HV day one). Default "Not sure": nothing is logged
// and the dashboard's first-meal card asks later.
const LAST_FED_OPTIONS: { value: LastFedChoice; label: string }[] = [
  { value: 'today', label: FIRST_FEEDING_COPY.chipToday },
  { value: 'yesterday', label: FIRST_FEEDING_COPY.chipYesterday },
  { value: 'pick', label: FIRST_FEEDING_COPY.chipPickDate },
  { value: 'not_sure', label: FIRST_FEEDING_COPY.chipNotSure },
];

function exampleFor(taxon: AnimalTaxon): {
  name: string;
  common: string;
  weight: string;
} {
  return TAXON_EXAMPLES[taxon] ?? GENERIC_EXAMPLE;
}

const SEX_OPTIONS: { value: Sex; label: string }[] = [
  { value: 'female', label: 'Female' },
  { value: 'male', label: 'Male' },
  { value: 'unknown', label: 'Unknown' },
];

// Source is optional — represented as `unset | bred | bought | wild_caught`
// internally so the chip picker can show "—" as a default. We translate
// `unset` → null in the payload.
type SourceChoice = Source | 'unset';
const SOURCE_OPTIONS: { value: SourceChoice; label: string }[] = [
  { value: 'unset', label: '—' },
  { value: 'bred', label: 'Bred' },
  { value: 'bought', label: 'Bought' },
  { value: 'wild_caught', label: 'Wild-caught' },
];

// CGD override picker. 'auto' inherits the species default, yes/no
// explicitly overrides for this animal.
const CGD_OVERRIDE_OPTIONS: { value: 'auto' | 'yes' | 'no'; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
];

function AddReptileScreen() {
  const router = useRouter();
  const { colors } = useTheme();

  // Query params let the species care sheet (and any future deeplink)
  // pre-fill this form with a species + taxon. `useLocalSearchParams`
  // returns whatever's in the route at mount; `useState`'s lazy
  // initializer reads them once so the user can still edit the values
  // afterward without us clobbering them on re-render.
  const params = useLocalSearchParams<{
    /** Set when a keeper adds to a collection shared with them (co-keepers). */
    collection?: string;
    taxon?: string;
    species_id?: string;
    scientific_name?: string;
    common_name?: string;
  }>();

  const collection = typeof params.collection === 'string' && params.collection ? params.collection : null;
  const [taxon, setTaxon] = useState<AnimalTaxon>(
    isAnimalTaxon(params.taxon) ? params.taxon : 'snake',
  );
  // A species arrived from a care sheet whose group we couldn't tell: make
  // the keeper pick one rather than silently filing it as a snake.
  const [taxonPicked, setTaxonPicked] = useState<boolean>(
    () => !(typeof params.species_id === 'string' && params.species_id && !isAnimalTaxon(params.taxon)),
  );
  const [name, setName] = useState('');
  const [scientificName, setScientificName] = useState(
    typeof params.scientific_name === 'string' ? params.scientific_name : '',
  );
  const [speciesId, setSpeciesId] = useState<string | null>(
    typeof params.species_id === 'string' ? params.species_id : null,
  );
  const [enclosureId, setEnclosureId] = useState<string | null>(null);
  const [location, setLocation] = useState<string | null>(null);
  const [commonName, setCommonName] = useState(
    typeof params.common_name === 'string' ? params.common_name : '',
  );
  const [sex, setSex] = useState<Sex>('unknown');
  const [hatchDate, setHatchDate] = useState('');
  const [source, setSource] = useState<SourceChoice>('unset');
  const [currentWeight, setCurrentWeight] = useState('');
  // CGD override — 'auto' inherits the species default, yes/no
  // explicitly overrides. Most keepers leave it on auto.
  const [cgdOverride, setCgdOverride] = useState<'auto' | 'yes' | 'no'>(
    'auto',
  );
  // Whether the PICKED SPECIES eats a complete gecko diet. Only species
  // that eat CGD are offered the CGD control, so a corn snake keeper is
  // never asked a question whose answer would rewrite their feeding
  // schedule. Resets with the species.
  const [speciesFeedsOnCgd, setSpeciesFeedsOnCgd] = useState(false);
  // The group the linked species is filed under, when known (a care-sheet
  // link carries it; a picked result has it). The API refuses a species
  // from another group, so switching the taxon away from it clears the link.
  const [speciesTaxon, setSpeciesTaxon] = useState<AnimalTaxon | null>(() =>
    typeof params.species_id === 'string' && params.species_id && isAnimalTaxon(params.taxon)
      ? params.taxon
      : null,
  );
  // Whether the taxon was CHOSEN (chip, or a care-sheet link) rather than
  // left on the snake default. Species leads this form, so until a taxon is
  // chosen the search covers every group and a picked species sets the
  // taxon; once chosen, only that group's species are offered.
  const [taxonChosen, setTaxonChosen] = useState<boolean>(() => isAnimalTaxon(params.taxon));
  const [notes, setNotes] = useState('');
  // "When did it last eat?" — a choice, plus the typed day for "Pick a date".
  // Shown for every species: the species search result carries no diet type,
  // and a logged meal for a plant-eater is harmless (it never turns due).
  const [lastFedChoice, setLastFedChoice] = useState<LastFedChoice>('not_sure');
  const [lastFedTyped, setLastFedTyped] = useState('');
  const ask = useNotificationAsk();
  // The ask can outlive the screen (keeper backs out while it is open): then
  // we must not navigate from a screen that is gone.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  // Genes picked before the animal exists. Held locally and attached
  // after createAnimal returns an id — see handleSubmit.
  const [genes, setGenes] = useState<PickedGene[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Free-tier cap gate. When the create POST returns HTTP 402 we show the
  // (informational) UpgradeModal instead of an inline error. `capDetail`
  // holds the server's structured detail ({ message, current_count,
  // limit }) so the modal can show the exact numbers.
  const [showUpgrade, setShowUpgrade] = useState(false);
  const [capDetail, setCapDetail] = useState<{
    message?: string;
    current_count?: number;
    limit?: number;
  } | null>(null);

  // Placeholder examples for the currently-selected taxon.
  const ex = exampleFor(taxon);

  async function handleSubmit() {
    if (submitting) return;
    setError(null);
    if (!taxonPicked) {
      setError('Pick what kind of animal this is before saving.');
      return;
    }

    // No required fields beyond the implicit "something the row can be
    // identified by" — backend allows a fully-blank reptile, but a
    // keeper without name/scientific/common will see "Unnamed" forever.
    // Soft-warn but don't block.
    const trimmedName = name.trim();
    const trimmedSci = scientificName.trim();
    const trimmedCommon = commonName.trim();
    if (!trimmedName && !trimmedSci && !trimmedCommon) {
      setError('Add at least a name, scientific name, or common name.');
      return;
    }

    let hatchIso: string | null = null;
    if (hatchDate.trim()) {
      const iso = dateToISO(hatchDate);
      if (!iso) {
        setError('Hatch date should be YYYY-MM-DD or empty.');
        return;
      }
      // Backend `hatch_date` is a date column (no time), strip to date.
      hatchIso = iso.slice(0, 10);
    }

    const weightN = currentWeight.trim();
    if (weightN && !Number.isFinite(Number(weightN))) {
      setError('Current weight needs to be a number, or leave it blank.');
      return;
    }

    if (lastFedChoice === 'pick') {
      const problem = lastFedPickError(lastFedTyped);
      if (problem) {
        setError(problem);
        return;
      }
    }
    // Local noon of the chosen day; null for "Not sure" (nothing is logged).
    const lastFedAt = lastFedIso(
      lastFedChoice,
      lastFedChoice === 'pick' ? parseLocalYmd(lastFedTyped) : null,
    );

    const payload: CreateAnimalPayload = {
      taxon,
      name: trimmedName || null,
      scientific_name: trimmedSci || null,
      common_name: trimmedCommon || null,
      herp_species_id: speciesId,
      enclosure_id: enclosureId,
      location,
      sex,
      hatch_date: hatchIso,
      source: source === 'unset' ? null : source,
      current_weight_g: weightN ? Number(weightN) : null,
      feeds_on_cgd_override:
        cgdOverride === 'yes' ? true : cgdOverride === 'no' ? false : null,
      notes: notes.trim() || null,
    };

    setSubmitting(true);
    try {
      // ADR-003: one create call — the taxon discriminator rides in the
      // payload instead of routing to per-taxon endpoints.
      const created = await createAnimal(payload, collection);

      // Genotypes are a second call — the genotype endpoint is keyed on an
      // animal that must already exist. Deliberately NOT fatal: the animal
      // is saved at this point, and throwing the keeper back to a form
      // whose save succeeded would be worse than a missing gene they can
      // add from the detail screen. Failures are counted, not swallowed
      // silently — see the alert below.
      let genesFailed = 0;
      if (genes.length > 0) {
        const payloads = pickedGenesToPayloads(genes);
        const results = await Promise.allSettled(
          payloads.map((g) => addAnimalGenotype(created.id, g)),
        );
        genesFailed = results.filter((r) => r.status === 'rejected').length;
      }

      // "When did it last eat?" — one accepted feeding at local noon of that
      // day. Non-fatal by design: the animal is saved either way, and failing
      // the whole add over a log would be a far worse trade.
      // Posts directly, NOT through the offline outbox (createFeeding): it runs
      // right after an online create, and the add form is out of offline scope
      // (spec 2026-12-01 section 5), so the request stays exactly as before.
      if (lastFedAt) {
        try {
          await apiClient.post(`/animals/${encodeURIComponent(created.id)}/feedings`, {
            fed_at: lastFedAt,
            accepted: true,
          });
        } catch {
          /* ignore */
        }
      }

      // The one-time "heads-up when it's due" ask — never into a collection
      // shared with you (the reminders are the owner's). Resolves AFTER the
      // sheet has closed (or at once when it isn't shown).
      if (!collection) {
        await ask.maybeAskAfterSave(animalTitle(created));
      }

      // Replace so back goes to collection, not back to this form.
      // ADR-003: one detail route for every taxon. Skipped when the keeper
      // backed out while the sheet was open (this screen is gone).
      if (mountedRef.current) router.replace(`/reptile/${created.id}` as never);

      // Success moment: the keeper's 3rd+ animal, in their own collection,
      // with nothing half-failed. Fire-and-forget; gated inside.
      if (genesFailed === 0 && !collection) {
        getAnimalLimits()
          .then((l) => {
            if (l.current_count >= 3) void maybeRequestReview('animal_added');
          })
          .catch(() => {});
      }

      if (genesFailed > 0) {
        Alert.alert(
          'Saved, but some genes did not attach',
          `${trimmedName || 'This animal'} was saved. ${genesFailed} of ${
            genes.length
          } genes couldn't be recorded — you can add them from the Genetics section.`,
        );
      }
    } catch (err) {
      // Free-tier cap: the backend returns HTTP 402 with a structured
      // detail. Surface the upgrade modal instead of a generic error so
      // the keeper knows why the save was blocked. Every other error
      // behaves as before (inline banner).
      const status = (err as { response?: { status?: number } })?.response
        ?.status;
      if (status === 402 && collection) {
        // The cap is the OWNER's — don't sell the co-keeper an upgrade that doesn't help.
        setError('This collection is at its free-plan limit. The owner can upgrade to add more.');
        setSubmitting(false);
        return;
      }
      if (status === 402) {
        const detail = (
          err as {
            response?: {
              data?: {
                detail?: {
                  message?: string;
                  current_count?: number;
                  limit?: number;
                };
              };
            };
          }
        )?.response?.data?.detail;
        setCapDetail(detail ?? null);
        setShowUpgrade(true);
        setSubmitting(false);
        return;
      }
      setError(extractErrorMessage(err, 'Could not save this reptile.'));
      setSubmitting(false);
    }
  }

  return (
    <SafeAreaView
      edges={['left', 'right', 'bottom']}
      style={[styles.safeArea, { backgroundColor: colors.background }]}
    >
      <AppHeader title="Add reptile" leftAction={<HeaderBackButton />} />
      <KeyboardAvoidingView
        // Android needs an explicit 'height' under SDK 54's edge-to-edge
        // mode; leaving it undefined lets the keyboard cover the field.
        // Matters more now that Genetics adds a search input low in a
        // long form.
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.flex}
      >
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          {/* Species leads. It's the field that sets the most other
              fields — common name, CGD default, care sheet, and (for
              snakes) which genes are selectable — so asking for it first
              means everything below it is already narrowed. */}
          <Field
            label="Species"
            hint="Type 2+ letters to search our care-sheet library. Picking a match unlocks prey suggestions and feeding reminders."
          >
            <ReptileSpeciesAutocomplete
              speciesId={speciesId}
              scientificName={scientificName}
              taxon={taxonChosen && taxonPicked ? taxon : null}
              onChange={({ id, scientificName: sci }) => {
                setSpeciesId(id);
                setScientificName(sci);
                if (!id) setSpeciesTaxon(null);
                // Genes are species-scoped, so a species change
                // invalidates anything already picked. Clearing is the
                // honest move — silently keeping Pastel on a corn snake
                // would record a gene that species can't carry.
                setGenes([]);
                // Clearing the species clears its diet claim too, and any
                // override the keeper set against the old species.
                if (!id) {
                  setSpeciesFeedsOnCgd(false);
                  setCgdOverride('auto');
                }
              }}
              onPick={(species) => {
                setSpeciesTaxon(species.taxon);
                // No taxon chosen yet: the species decides it.
                if (!taxonChosen && isAnimalTaxon(species.taxon)) {
                  setTaxon(species.taxon);
                  setTaxonPicked(true);
                }
                setSpeciesFeedsOnCgd(species.feeds_on_cgd);
                // A species that doesn't eat CGD can't carry an override.
                if (!species.feeds_on_cgd) setCgdOverride('auto');
                // Auto-fill common name from the matched species when
                // the keeper hasn't typed one yet — they can still
                // overwrite if "Royal Python" feels stuffy and they'd
                // prefer "Ball Python."
                if (!commonName.trim() && species.common_names[0]) {
                  setCommonName(species.common_names[0]);
                }
              }}
            />
          </Field>

          <Field
            label="Taxon"
            required
            hint={
              taxonPicked
                ? undefined
                : "We couldn't tell this species' group from its care sheet. Pick one to continue."
            }
          >
            <ChipGroup<AnimalTaxon | ''>
              options={TAXON_OPTIONS}
              value={taxonPicked ? taxon : ''}
              onChange={(v) => {
                if (!v) return;
                // A linked species from another (or an unknown) group no
                // longer fits — clear it, as change-taxon does on the server.
                if (speciesId && speciesTaxon !== v) {
                  setSpeciesId(null);
                  setScientificName('');
                  setSpeciesTaxon(null);
                  setSpeciesFeedsOnCgd(false);
                  setCgdOverride('auto');
                  setGenes([]);
                }
                setTaxon(v);
                setTaxonPicked(true);
                setTaxonChosen(true);
              }}
            />
          </Field>

          <Field label="Name" hint="What you call them. Optional but most keepers fill it.">
            <ThemedInput
              value={name}
              onChangeText={setName}
              placeholder={ex.name}
              autoCapitalize="words"
            />
          </Field>

          <Field label="Common name" hint={`e.g. ${ex.common}`}>
            <ThemedInput
              value={commonName}
              onChangeText={setCommonName}
              placeholder={ex.common}
              autoCapitalize="words"
            />
          </Field>

          <Field label="Sex">
            <ChipGroup options={SEX_OPTIONS} value={sex} onChange={setSex} />
          </Field>

          <Field label="Hatch date" hint="YYYY-MM-DD. Optional.">
            <ThemedInput
              value={hatchDate}
              onChangeText={setHatchDate}
              placeholder="2023-09-15"
              keyboardType="numbers-and-punctuation"
              autoCorrect={false}
              autoCapitalize="none"
            />
          </Field>

          <Field label={FIRST_FEEDING_COPY.lastFedLabel} hint={FIRST_FEEDING_COPY.lastFedHint}>
            <ChipGroup<LastFedChoice>
              options={LAST_FED_OPTIONS}
              value={lastFedChoice}
              onChange={(v) => {
                setLastFedChoice(v);
                if (v === 'pick' && !lastFedTyped) setLastFedTyped(todayISO());
              }}
            />
            {lastFedChoice === 'pick' && (
              <ThemedInput
                value={lastFedTyped}
                onChangeText={setLastFedTyped}
                placeholder={todayISO()}
                keyboardType="numbers-and-punctuation"
                autoCorrect={false}
                autoCapitalize="none"
                maxLength={10}
                accessibilityLabel={`${FIRST_FEEDING_COPY.lastFedLabel} (YYYY-MM-DD)`}
                style={{ marginTop: 8 }}
              />
            )}
          </Field>

          <Field label="Source" hint="Optional.">
            <ChipGroup
              options={SOURCE_OPTIONS}
              value={source}
              onChange={setSource}
            />
          </Field>

          {/* Enclosures (and genetics) are the owner's to arrange — not offered
              when adding to a collection shared with you. */}
          {!collection && <Field
            label="Enclosure"
            hint="Optional. Link to a setup so feedings + sheds roll up there."
          >
            <EnclosurePicker value={enclosureId} onChange={setEnclosureId} />
          </Field>}

          <Field
            label="Location"
            hint="Optional. A room, rack or shelf — pick one you've used, or name a new place."
          >
            <LocationPicker value={location} onChange={setLocation} collection={collection} />
          </Field>

          <Field
            label="Current weight (g)"
            hint="Optional. You can also log this as a weigh-in afterwards."
          >
            <ThemedInput
              value={currentWeight}
              onChangeText={setCurrentWeight}
              placeholder={ex.weight}
              keyboardType="decimal-pad"
            />
          </Field>

          {/* Only species that eat CGD are offered CGD.

              This used to render for every taxon, labelled "Feeds on CGD"
              with the hint "override only if this individual is fed
              differently". A keeper feeding shop mice to a corn snake read
              that as "yes, differently" and answered Yes — and because the
              flag short-circuits the resolver to a hard 4 days, their
              weekly-fed snake started reading as overdue every 4. Nothing
              said CGD meant crested gecko diet or that it rewrote the
              schedule.

              Gating by taxon isn't enough: a bearded dragon is a lizard
              and doesn't eat CGD either. The species sheet is the only
              honest gate, so the control appears only when the picked
              species eats it — which makes this an opt-OUT for an
              individual gecko, never a way to invent the diet.

              Matches services/snake_feeding_advisory.cgd_applies, which
              ignores the flag unless the species carries it. */}
          {speciesFeedsOnCgd && (
            <Field
              label="Feeds on CGD (crested gecko diet)"
              hint="This species is normally fed a prepared gecko diet. Set No if you feed this individual something else — it changes the feeding reminder."
            >
              <ChipGroup
                options={CGD_OVERRIDE_OPTIONS}
                value={cgdOverride}
                onChange={setCgdOverride}
              />
            </Field>
          )}

          {/* Genetics — snakes only, matching the detail screen's gate
              (the gene catalog is ball-python-scoped for now). Without
              this, recording a morph meant save → reopen → edit. */}
          {taxon === 'snake' && !collection && (
            <Field
              label="Genetics"
              hint="Optional. Tap a gene to change het / visual."
            >
              <AddGenesField
                scientificName={scientificName}
                picked={genes}
                onChange={setGenes}
              />
            </Field>
          )}

          <Field label="Notes" hint="Optional. Anything that doesn't fit above.">
            <ThemedInput
              value={notes}
              onChangeText={setNotes}
              placeholder="Got from a friend at the Tinley reptile expo…"
              multiline
              numberOfLines={3}
              style={{ minHeight: 80, paddingTop: 12 }}
            />
          </Field>

          {error && <FormErrorBanner message={error} />}

          <SubmitButton
            label={`Save ${ANIMAL_TAXA[taxon].label.toLowerCase()}`}
            busy={submitting}
            onPress={handleSubmit}
          />
        </ScrollView>
      </KeyboardAvoidingView>

      <NotificationAskSheet {...ask.sheetProps} />

      {/* Free-tier cap gate — informational, no in-app purchase yet. */}
      <UpgradeModal source="collection_cap"
        visible={showUpgrade}
        onClose={() => setShowUpgrade(false)}
        message={
          capDetail?.message ??
          'The free plan tracks up to 5 animals. Premium keepers get unlimited animals.'
        }
        currentCount={capDetail?.current_count ?? null}
        limit={capDetail?.limit ?? null}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  flex: { flex: 1 },
  scroll: {
    padding: 16,
    paddingBottom: 48,
    gap: 16,
  },
});

export default withErrorBoundary(AddReptileScreen, 'add-reptile');
