/**
 * Animal detail — taxon-agnostic reptile/amphibian detail screen.
 *
 * ADR-003 follow-through: the snake- and lizard-shaped detail screens
 * were near-identical (the lizard one just dropped the Genetics section).
 * They're one screen now — `animal.taxon` drives the empty-state glyph,
 * the share-sheet `taxon` prop, and whether the Genetics section renders
 * (the gene catalog is still ball-python-scoped, so it's snake-only for
 * now — that gate loosens when the catalog grows). Frog detail rides this
 * screen for free.
 *
 * Read-only view of the animal's stats, recent weights, recent feedings,
 * recent sheds. The log-action buttons route into the unified
 * `/reptile/...` route tree.
 *
 * Per-section error handling — one failing fetch shouldn't blank the
 * whole page. The animal fetch failing is the only hard-error state since
 * there's nothing to render below it.
 */
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../contexts/ThemeContext';
import { AppHeader } from '../components/AppHeader';
import { HeaderBackButton } from '../components/HeaderBackButton';
import { GenotypeSection } from '../components/GenotypeSection';
import { PauseFeedingSheet } from '../components/PauseFeedingSheet';
import { FeedingCadenceSheet } from '../components/FeedingCadenceSheet';
import { ReptileShareSheet } from '../components/ReptileShareSheet';
import { AnimalTransferSection } from '../components/AnimalTransferSection';
import { MarkDiedSheet } from '../components/MarkDiedSheet';
import {
  COPY as LIFE,
  fmtDay,
  historicalRecordLine,
  pronounsFor,
  reviveAnimal,
  tenureLabel,
} from '../lib/lifecycle';
import {
  LoadingShell,
  PhotosStrip,
  RetryError,
  Section,
} from '../components/reptile-detail/ReptileDetailShared';
import { AnimalHero } from '../components/reptile-detail/AnimalHero';
import { OfflineBar } from '../components/OfflineBar';
import { NotAvailableOffline } from '../components/NotAvailableOffline';
import { isOfflineError } from '../lib/offline/detect';
import { markCached, useScreenOffline } from '../lib/offline/state';
import { usePendingLogs } from '../lib/offline/usePendingLogs';
import { useRefetchOnOutboxSent } from '../lib/offline/useOutboxSent';
import PhotoTimeline from '../components/PhotoTimeline';
import CostOfKeepingCard from '../components/CostOfKeepingCard';
import { AnimalTimeline } from '../components/reptile-detail/AnimalTimeline';
import { FeedingCard } from '../components/reptile-detail/FeedingCard';
import { BrumationRow } from '../components/reptile-detail/BrumationRow';
import { confirmDeleteAnimal } from '../lib/confirm-delete-animal';
import { StatStrip } from '../components/reptile-detail/StatStrip';
import { WeightCard } from '../components/reptile-detail/WeightCard';
import {
  ANIMAL_TAXA,
  type Animal,
  type FeedingLog,
  type ShedLog,
  type WeightLog,
  type WeightTrendResponse,
  animalTitle,
  getAnimal,
  getWeightTrend,
  listFeedings,
  listSheds,
  listWeightLogs,
} from '../lib/animals';
import { type Photo, listPhotos, updatePhotoTakenAt } from '../lib/photos';
import { extractErrorMessage } from '../components/forms/FormPrimitives';
import { type AnimalEvent, eventTitle, listAnimalEvents } from '../lib/animal-events';
import { useAuth } from '../contexts/AuthContext';
import { TYPE } from '../theme/type';
import { ROLE_HELP, ROLE_LABEL, attribution, can, canChangeEntry, useCollectionRole } from '../lib/co-keepers';
/** Empty-state glyph for the hero card when there's no photo. */
/**
 * Glyph from the taxon registry. The previous ternary only knew snake and
 * frog and fell through to a lizard emoji for everything else — so after
 * ADR-011 widened HV to turtles, tortoises and salamanders, all three
 * rendered as 🦎. The registry is the one place that knows.
 */
function taxonGlyph(taxon: Animal['taxon']): string {
  return ANIMAL_TAXA[taxon]?.glyph ?? '🦕';
}

export function AnimalDetailScreen() {
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { colors, layout } = useTheme();
  const insets = useSafeAreaInsets();
  // Offline mode: the bar shows while any piece on screen came from the
  // phone's copy; `notAvailable` = the animal failed offline with no copy.
  const offline = useScreenOffline();
  const { markFromCache, reset: resetOffline } = offline;
  const [notAvailable, setNotAvailable] = useState(false);

  const [animal, setAnimal] = useState<Animal | null>(null);
  const [animalError, setAnimalError] = useState<string | null>(null);
  const [weights, setWeights] = useState<WeightLog[]>([]);
  const [trend, setTrend] = useState<WeightTrendResponse | null>(null);
  const [trendFailed, setTrendFailed] = useState(false);
  const [feedings, setFeedings] = useState<FeedingLog[]>([]);
  const [sheds, setSheds] = useState<ShedLog[]>([]);
  const [photos, setPhotos] = useState<Photo[] | null>(null);
  // Health & events (ADR-015 D5, audit-2 M12). null until the first load.
  const [events, setEvents] = useState<AnimalEvent[] | null>(null);
  const [eventsError, setEventsError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [shareOpen, setShareOpen] = useState(false);
  // Photo timeline — read-only, so it opens for died/transferred animals too.
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [pauseOpen, setPauseOpen] = useState(false);
  const [cadenceOpen, setCadenceOpen] = useState(false);
  const [geneticsOpen, setGeneticsOpen] = useState(false);
  const [geneSummary, setGeneSummary] = useState<string | null>(null);
  // A failed history fetch must not read as "nothing logged" (§14).
  const [historyError, setHistoryError] = useState(false);
  const [diedOpen, setDiedOpen] = useState(false);
  const [endOpen, setEndOpen] = useState(false);
  const [reviving, setReviving] = useState(false);
  // Cost of keeping (expense tracking): bumped once per FULL reload (screen
  // focus, pull to refresh) so the card refetches exactly then. In-place
  // refreshes (logging a feeding, pausing, undoing a death...) call onRefresh /
  // fetchAll directly and never touch it. 0 = the first load hasn't finished,
  // and the card isn't mounted yet (so its first fetch isn't doubled).
  const [costKey, setCostKey] = useState(0);

  // Co-keepers (rung 3): what the viewer may do here. Hides controls that
  // would fail — the API checks every request. Nothing write-shaped shows
  // until the role resolves.
  const { user } = useAuth();
  const { role, ownerName } = useCollectionRole(user?.id, animal?.user_id);
  const isOwner = role === 'owner';
  // A died animal is a historical record (ADR-015, handoff §14.3): readable,
  // exportable, and closed to new logs and edits. `canKeep` stays true so the
  // keeper can still Undo.
  const dead = !!animal?.died_at;
  // A handed-off record is history too — the API refuses edits to it (409),
  // so the screen doesn't offer Edit or logging. Matches HV web.
  const closed = dead || !!animal?.transferred_out_at;
  const canLog = can(role, 'logger') && !closed;
  const canKeep = can(role, 'keeper');
  const mayChange = useCallback(
    (e: { logged_by_user_id?: string | null }) => !closed && canChangeEntry(role, user?.id, e),
    [role, user?.id, closed],
  );
  // Photo timeline "Change date": uploads are dated by upload time, so the
  // keeper sets the real day and the photo moves into place. Open on closed
  // animals too — it corrects history rather than adding to it.
  const setPhotoDate = useCallback(async (photoId: string, takenAt: string) => {
    try {
      const updated = await updatePhotoTakenAt(photoId, takenAt);
      setPhotos((prev) => prev && prev.map((p) => (p.id === photoId ? { ...p, taken_at: updated.taken_at } : p)));
    } catch (err) {
      throw new Error(extractErrorMessage(err, 'Could not save the date.'));
    }
  }, []);
  const [deleting, setDeleting] = useState(false);
  // Delete for a closed record — Edit, where Delete normally lives, isn't
  // offered for those. Counts the breeding records that go with it first.
  const deleteClosedRecord = useCallback(() => {
    if (!animal || deleting) return;
    void confirmDeleteAnimal({
      id: animal.id,
      title: animalTitle(animal),
      offerMarkDied: false,
      onStart: () => setDeleting(true),
      onDeleted: () => router.replace('/' as never),
      onError: () => {
        setDeleting(false);
        Alert.alert("Couldn't delete", 'Nothing has changed — try again.');
      },
    });
  }, [animal, deleting, router]);


  const fetchAll = useCallback(async () => {
    if (!id) return;
    const [animalR, weightsR, feedingsR, shedsR, photosR, eventsR] =
      await Promise.allSettled([
        getAnimal(id),
        listWeightLogs(id),
        listFeedings(id),
        listSheds(id),
        listPhotos(id),
        listAnimalEvents(id),
      ]);
    // A failed fetch must not read as "nothing recorded" (§14).
    if (eventsR.status === 'fulfilled') setEvents(eventsR.value);
    setEventsError(eventsR.status === 'rejected');

    // Full reload: everything shown is fresh unless the marks say it came from
    // the phone's copy. A piece that failed OFFLINE with no copy keeps its old
    // data on screen, so the bar then shows that data's real age.
    const settled = [animalR, weightsR, feedingsR, shedsR, photosR, eventsR];
    resetOffline({
      keptOld: settled.some((r) => r.status === 'rejected' && isOfflineError(r.reason)),
    });
    markCached(
      { markFromCache },
      ...settled.map((r) => (r.status === 'fulfilled' ? r.value : null)),
    );

    if (animalR.status === 'fulfilled') {
      setAnimal(animalR.value);
      setAnimalError(null);
      setNotAvailable(false);
    } else if (isOfflineError(animalR.reason)) {
      // Offline and this phone has no copy: say so instead of an error.
      setAnimalError(null);
      setNotAvailable(true);
    } else {
      setAnimalError("Couldn't load this reptile.");
      setNotAvailable(false);
    }
    if (weightsR.status === 'fulfilled') setWeights(weightsR.value);
    if (feedingsR.status === 'fulfilled') setFeedings(feedingsR.value);
    if (shedsR.status === 'fulfilled') setSheds(shedsR.value);
    setHistoryError(
      weightsR.status === 'rejected' || feedingsR.status === 'rejected' || shedsR.status === 'rejected',
    );
    if (photosR.status === 'fulfilled') setPhotos(photosR.value);

    // 30-day weight-loss notice. Fetched after the animal resolves so a died
    // animal (a closed historical record) never asks for it, and not awaited
    // so it can't hold up the rest of the screen. A failure leaves the chart
    // (drawn from the weigh-ins above) and shows a one-line note.
    if (animalR.status === 'fulfilled' && !animalR.value.died_at) {
      getWeightTrend(id)
        .then((t) => {
          setTrend(t);
          setTrendFailed(false);
          markCached({ markFromCache }, t);
        })
        .catch(() => {
          setTrend(null);
          setTrendFailed(true);
        });
    } else {
      setTrend(null);
      setTrendFailed(false);
    }
  }, [id, resetOffline, markFromCache]);

  const undoDied = useCallback(async () => {
    if (!animal || reviving) return;
    setReviving(true);
    try {
      await reviveAnimal(animal.id);
      await fetchAll();
    } catch {
      Alert.alert('Couldn’t undo that', 'Nothing has changed — try again.');
    } finally {
      setReviving(false);
    }
  }, [animal, reviving, fetchAll]);

  // useFocusEffect re-fires when the user returns from a log-entry
  // screen, so the just-saved row shows up without a manual pull-to-refresh.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      setLoading(true);
      fetchAll().finally(() => {
        if (!cancelled) {
          setCostKey((k) => k + 1);
          setLoading(false);
        }
      });
      return () => {
        cancelled = true;
      };
    }, [fetchAll]),
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await fetchAll();
    } finally {
      setRefreshing(false);
    }
  }, [fetchAll]);

  // Offline outbox: this animal's entries waiting to send (listed first in
  // History), and a reload once they are sent so the server's rows and due
  // status replace them.
  const { pending: pendingLogs } = usePendingLogs(id);
  useRefetchOnOutboxSent(() => fetchAll());

  // Pull to refresh is a full reload, so the cost card reloads with it.
  const onPullRefresh = useCallback(async () => {
    await onRefresh();
    setCostKey((k) => k + 1);
  }, [onRefresh]);

  // ---- Loading + error gates ----
  if (loading && !animal) {
    return (
      <SafeAreaView
        edges={['left', 'right', 'bottom']}
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        <AppHeader title="Reptile" leftAction={<HeaderBackButton />} />
        <LoadingShell />
      </SafeAreaView>
    );
  }
  if (notAvailable && !animal) {
    return (
      <SafeAreaView
        edges={['left', 'right', 'bottom']}
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        <AppHeader title="Reptile" leftAction={<HeaderBackButton />} />
        <NotAvailableOffline onRetry={() => void onRefresh()} />
      </SafeAreaView>
    );
  }
  if (animalError && !animal) {
    return (
      <SafeAreaView
        edges={['left', 'right', 'bottom']}
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        <AppHeader title="Reptile" leftAction={<HeaderBackButton />} />
        <RetryError message={animalError} onRetry={onRefresh} />
      </SafeAreaView>
    );
  }
  if (!animal) return null;

  return (
    <SafeAreaView
      edges={['left', 'right', 'bottom']}
      style={[styles.safeArea, { backgroundColor: colors.background }]}
    >
      {/* No AppHeader — the hero owns the name and the actions. The header
          used to print the same name ~100px above the hero's copy of it.
          Full-bleed screen with no header: the offline bar takes the
          status-bar inset itself, and the hero's own buttons then skip theirs. */}
      <OfflineBar
        since={offline.offlineSince}
        style={{ paddingTop: insets.top + layout.spacing.xs }}
      />
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onPullRefresh}
            tintColor={colors.primary}
          />
        }
      >
        <AnimalHero
          title={animalTitle(animal)}
          scientificName={animal.scientific_name}
          sex={animal.sex}
          photoUrl={animal.photo_url}
          fallbackGlyph={taxonGlyph(animal.taxon)}
          taxonLabel={ANIMAL_TAXA[animal.taxon]?.label ?? 'Animal'}
          photoCount={photos?.length ?? 0}
          brumationActive={animal.brumation_active}
          onBack={() => router.back()}
          onShare={isOwner || canKeep ? () => router.push(`/share/${animal.id}` as never) : undefined}
          onEdit={canKeep && !closed ? () => router.push(`/reptile/edit/${animal.id}` as never) : undefined}
          onOpenGallery={() =>
            router.push(`/reptile/photos/${animal.id}` as never)
          }
          topInsetHandled={offline.offlineSince !== null}
        />

        <View style={styles.belowHero}>

        {/* Room / rack / shelf — only when the keeper has set one. */}
        {animal.location ? (
          <View style={styles.locationRow} accessible accessibilityLabel={`Location: ${animal.location}`}>
            <MaterialCommunityIcons name="map-marker-outline" size={16} color={colors.textTertiary} />
            <Text style={[TYPE.body, { color: colors.textSecondary, flex: 1 }]} numberOfLines={1}>
              {animal.location}
            </Text>
          </View>
        ) : null}

        {isOwner && !dead && (
          <TouchableOpacity
            onPress={() => setShareOpen(true)}
            accessibilityRole="button"
            accessibilityLabel="Share profile link"
            style={styles.linkRow}
          >
            <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>Share profile link</Text>
          </TouchableOpacity>
        )}

        {role && !isOwner && (
          <Text style={[TYPE.body, { color: colors.textSecondary }]}>
            {ownerName ? `${ownerName}'s animal. ` : ''}You're a {ROLE_LABEL[role]} — {ROLE_HELP[role]}
          </Text>
        )}

        {/* Handoff §14.3 — the screen mutates in place after marking died.
            No toast, no checkmark, no success colour: this card IS the
            acknowledgement. A neutral dot, never red. */}
        {dead && (
          <View
            style={[styles.diedCard, { backgroundColor: colors.surface, borderColor: colors.border }]}
            accessible
            accessibilityLabel={`Died ${fmtDay(animal.died_at)}`}
          >
            <View style={styles.diedHead}>
              <View style={[styles.diedDot, { backgroundColor: colors.textTertiary }]} />
              <Text style={[TYPE.bodyStrong, { color: colors.textPrimary }]}>Died {fmtDay(animal.died_at)}</Text>
            </View>
            {(() => {
              const t = tenureLabel(animal.date_acquired, animal.died_at);
              return t ? <Text style={[TYPE.body, { color: colors.textSecondary }]}>In your care {t}</Text> : null;
            })()}
            <Text style={[TYPE.body, { color: colors.textSecondary }]}>
              {historicalRecordLine(animal.death_cause, pronounsFor(animal.sex))}
            </Text>
            {animal.death_notes ? (
              <Text style={[TYPE.body, { color: colors.textPrimary }]}>{animal.death_notes}</Text>
            ) : null}
            {canKeep && (
              <TouchableOpacity
                onPress={() => void undoDied()}
                disabled={reviving}
                style={styles.textAction}
                accessibilityRole="button"
                accessibilityHint="Returns this animal to your collection"
              >
                {reviving ? (
                  <ActivityIndicator color={colors.accent} />
                ) : (
                  <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>{LIFE.undo}</Text>
                )}
              </TouchableOpacity>
            )}
          </View>
        )}

        {/* One feeding card — replaces the status banner, the feeding
            intelligence panel and the CGD refresh card (design handoff,
            screen 9). Pause, schedule and CGD live inside it. */}
        {!closed && <FeedingCard
          animal={animal}
          feedings={feedings}
          refreshKey={`${feedings.length}-${weights.length}-${animal.current_weight_g ?? ''}-${animal.feeding_paused_reason ?? ''}-${animal.feeding_paused_until ?? ''}-${animal.feeding_interval_days ?? ''}`}
          canLog={canLog}
          canKeep={canKeep}
          onLogged={onRefresh}
          onFullForm={() => router.push(`/reptile/log-feeding/${animal.id}` as never)}
          onPause={() => setPauseOpen(true)}
          onSetCadence={() => setCadenceOpen(true)}
        />}

        {!closed && <BrumationRow animal={animal} canKeep={canKeep} onChanged={onRefresh} />}

        <StatStrip animal={animal} weights={weights} feedings={feedings} />

        {/* Weight — chart (2+ weigh-ins), latest + change, and the 30-day
            loss notice. Same place as HV web: after the animal's header
            stats, before the log history. */}
        <WeightCard weights={weights} trend={trend} trendFailed={trendFailed} canLog={canLog} />

        <Section title="Photos">
          <PhotosStrip
            photos={photos}
            onOpenGallery={() =>
              router.push(`/reptile/photos/${animal.id}` as never)
            }
          />
          {photos && photos.length >= 2 ? (
            <TouchableOpacity
              onPress={() => setTimelineOpen(true)}
              style={styles.timelineBtn}
              accessibilityRole="button"
              accessibilityLabel="Photo timeline"
              accessibilityHint="Every photo in date order, grouped by shed"
            >
              <MaterialCommunityIcons name="timeline-clock-outline" size={18} color={colors.primary} />
              <Text style={[TYPE.bodyStrong, { color: colors.primary }]}>Photo timeline</Text>
            </TouchableOpacity>
          ) : null}
        </Section>
        {timelineOpen && photos && photos.length >= 2 ? (
          <PhotoTimeline
            visible
            onClose={() => setTimelineOpen(false)}
            animalName={animalTitle(animal)}
            photos={photos}
            sheds={sheds}
            onSetDate={canKeep ? setPhotoDate : undefined}
          />
        ) : null}

        {/* The animal's own notes, open and directly above the history.
            Keepers get an Edit button; nothing renders when there are none. */}
        {animal.notes?.trim() ? (
          <Section title="Notes">
            <Text style={[TYPE.body, { color: colors.textSecondary }]}>{animal.notes}</Text>
            {canKeep && !closed ? (
              <TouchableOpacity
                onPress={() => router.push(`/reptile/edit/${animal.id}` as never)}
                accessibilityRole="button"
                accessibilityLabel="Edit notes"
                style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }}
              >
                <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>Edit</Text>
              </TouchableOpacity>
            ) : null}
          </Section>
        ) : null}

        {/* One merged history replaces the three identically-shaped lists
            (Recent weigh-ins / Recent feedings / Recent sheds) that each
            sorted independently. Client-side merge — no new endpoints. */}
        <Section title="History">
          {historyError ? (
            <View
              style={[styles.historyError, { borderColor: colors.danger + '55', backgroundColor: colors.danger + '12' }]}
              accessibilityRole="alert"
            >
              <Text style={[TYPE.body, { color: colors.textPrimary }]}>
                Some of this animal&apos;s history didn&apos;t load, so the list below may be incomplete.
              </Text>
              <TouchableOpacity onPress={onRefresh} accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }}>
                <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : null}
          <AnimalTimeline
            animalId={animal.id}
            pending={pendingLogs}
            feedings={feedings}
            weights={weights}
            sheds={sheds}
            canChange={mayChange}
            onShare={
              canKeep && !dead
                ? (kind, entryId) =>
                    router.push(
                      (kind === 'shed'
                        ? `/share/${animal.id}?kind=shed&shedId=${entryId}`
                        : `/share/${animal.id}?kind=weight&weightId=${entryId}`) as never,
                    )
                : undefined
            }
            onOpen={(kind, entryId) => {
              const route =
                kind === 'feeding'
                  ? `/reptile/log-feeding/${animal.id}?feedingId=${entryId}`
                  : kind === 'weight'
                    ? `/reptile/log-weight/${animal.id}?weightId=${entryId}`
                    : `/reptile/log-shed/${animal.id}?shedId=${entryId}`;
              router.push(route as never);
            }}
          />
        </Section>

        {/* Health & events (ADR-015 D5, audit-2 M12) — injuries, illnesses,
            escapes, recoveries, vet visits. HV twin of TV's events log. Same
            permissions as the other logs: loggers add and change only their
            own entries; nothing is added or changed once the animal died or
            was handed off (canLog / mayChange already fold in `closed`).
            Tapping a row opens it for edit, where Delete lives — the same
            pattern as feedings / weights / sheds here. */}
        <Section title="Health & events">
          {eventsError ? (
            <View
              style={[styles.historyError, { borderColor: colors.danger + '55', backgroundColor: colors.danger + '12' }]}
              accessibilityRole="alert"
            >
              <Text style={[TYPE.body, { color: colors.textPrimary }]}>
                This animal&apos;s events didn&apos;t load.
              </Text>
              <TouchableOpacity onPress={onRefresh} accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' }}>
                <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>Try again</Text>
              </TouchableOpacity>
            </View>
          ) : events && events.length === 0 ? (
            <Text style={[TYPE.body, { color: colors.textTertiary }]}>
              No events recorded. Injuries, illnesses, escapes and recoveries go here.
            </Text>
          ) : events ? (
            <View style={[styles.eventList, { borderColor: colors.border, backgroundColor: colors.surface }]}>
              {events.map((e, i) => {
                const sub = [e.notes, attribution(e)].filter(Boolean).join(' · ');
                const editable = mayChange(e);
                const row = (
                  <>
                    <View style={{ flex: 1 }}>
                      <View style={styles.eventHead}>
                        <Text
                          style={[
                            TYPE.bodyStrong,
                            { flex: 1, color: e.event_type === 'recovered' ? colors.success : colors.textPrimary },
                          ]}
                        >
                          {eventTitle(e)}
                        </Text>
                        <Text style={[TYPE.caption, { color: colors.textTertiary }]}>{fmtDay(e.occurred_at)}</Text>
                      </View>
                      {sub ? (
                        <Text style={[TYPE.caption, { color: colors.textSecondary }]}>{sub}</Text>
                      ) : null}
                    </View>
                    {editable ? (
                      <MaterialCommunityIcons name="chevron-right" size={18} color={colors.textTertiary} />
                    ) : null}
                  </>
                );
                const rowStyle = [
                  styles.eventRow,
                  i > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border } : null,
                ];
                return editable ? (
                  <TouchableOpacity
                    key={e.id}
                    style={rowStyle}
                    onPress={() => router.push(`/reptile/log-event/${animal.id}?eventId=${e.id}` as never)}
                    accessibilityRole="button"
                    accessibilityLabel={`${eventTitle(e)}, ${fmtDay(e.occurred_at)}. Edit or delete.`}
                  >
                    {row}
                  </TouchableOpacity>
                ) : (
                  <View key={e.id} style={rowStyle}>
                    {row}
                  </View>
                );
              })}
            </View>
          ) : (
            <ActivityIndicator color={colors.primary} />
          )}
          {canLog && (
            <TouchableOpacity
              onPress={() => router.push(`/reptile/log-event/${animal.id}` as never)}
              style={styles.textAction}
              accessibilityRole="button"
              accessibilityLabel={`Log an event for ${animalTitle(animal)}`}
            >
              <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>+ Log event</Text>
            </TouchableOpacity>
          )}
        </Section>

        {/* Cost of keeping (expense tracking). Keeper and up only, so loggers,
            viewers and visitors cost no request; shown on died and handed-off
            animals too (canKeep ignores `closed`). The card hides itself unless
            the owner can add expenses or this animal has a share. One fetch per
            full reload via costKey; not part of any in-place refresh. */}
        {canKeep && costKey > 0 ? <CostOfKeepingCard animalId={animal.id} ownerId={animal.user_id} reloadKey={costKey} /> : null}

        {/* Provenance + Transfer/Rehome. The section renders a Provenance
            card only when the animal carries a claimed snapshot, and either a
            "Transferred" badge or the rehome action depending on
            transferred_out_at. Claiming is web-first — no mobile claim
            screen. onTransferred refetches so the badge flips after a link is
            generated. */}
        {/* Owner-only: co-keepers never transfer (rung 3). */}
        {isOwner && !dead && <AnimalTransferSection animal={animal} onTransferred={onRefresh} />}

        {closed && (
          <Text style={[TYPE.caption, { color: colors.textTertiary }]}>{LIFE.logsClosed}</Text>
        )}

        {/* Owner-only: delete for a died / transferred record (Edit, where
            Delete normally lives, isn't offered for those). */}
        {closed && isOwner && (
          <TouchableOpacity
            onPress={deleteClosedRecord}
            disabled={deleting}
            style={styles.textAction}
            accessibilityRole="button"
            accessibilityHint="Permanently deletes this record and its history"
          >
            {deleting ? (
              <ActivityIndicator color={colors.danger} />
            ) : (
              <Text style={[TYPE.label, { color: colors.danger }]}>Delete record…</Text>
            )}
          </TouchableOpacity>
        )}

        {/* End of record (§14.1) — collapsed, after transfer. Marking died is
            the exit for an animal that's gone; Delete (on the edit screen)
            stays for records added by mistake. Neutral fill, never red. */}
        {canKeep && !dead && (
          <View style={[styles.collapsible, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <TouchableOpacity
              onPress={() => setEndOpen((o) => !o)}
              style={styles.collapsibleHead}
              accessibilityRole="button"
              accessibilityState={{ expanded: endOpen }}
            >
              <MaterialCommunityIcons name="circle-slice-8" size={18} color={colors.textSecondary} />
              <Text style={[TYPE.bodyStrong, { color: colors.textPrimary, flex: 1 }]}>{LIFE.endOfRecord}</Text>
              <MaterialCommunityIcons name={endOpen ? 'chevron-up' : 'chevron-down'} size={20} color={colors.textTertiary} />
            </TouchableOpacity>
            {endOpen && (
              <View style={styles.collapsibleBody}>
                <TouchableOpacity
                  onPress={() => setDiedOpen(true)}
                  style={[styles.diedButton, { backgroundColor: colors.surfaceRaised, borderColor: colors.border }]}
                  accessibilityRole="button"
                >
                  <Text style={[TYPE.bodyStrong, { color: colors.textPrimary }]}>{LIFE.menuItem}</Text>
                </TouchableOpacity>
                <Text style={[TYPE.caption, { color: colors.textTertiary }]}>
                  {LIFE.menuItemSub(pronounsFor(animal.sex))}
                </Text>
              </View>
            )}
          </View>
        )}

        {/* Genetics — gated to snakes for now: the gene catalog is
            ball-python-scoped. When the catalog gains lizard/frog genes
            this `taxon === 'snake'` check loosens. */}
        {/* Genetics stay with the owner for now (rung 3 v1 surface). A died
            or transferred animal is history — the API answers 409 on
            genotype writes — so its genes show read-only (same as HV web). */}
        {isOwner && animal.taxon === 'snake' && (
          <View style={[styles.collapsible, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <TouchableOpacity
              onPress={() => setGeneticsOpen((o) => !o)}
              style={styles.collapsibleHead}
              accessibilityRole="button"
              accessibilityState={{ expanded: geneticsOpen }}
              accessibilityLabel={`Genetics${geneSummary ? `: ${geneSummary}` : ''}`}
            >
              <MaterialCommunityIcons name="dna" size={18} color={colors.accent} />
              <View style={{ flex: 1 }}>
                <Text style={[TYPE.bodyStrong, { color: colors.textPrimary }]}>Genetics</Text>
                {!geneticsOpen && geneSummary !== null ? (
                  <Text style={[TYPE.caption, { color: colors.textSecondary }]} numberOfLines={1}>
                    {geneSummary || 'No genes recorded'}
                  </Text>
                ) : null}
              </View>
              <MaterialCommunityIcons
                name={geneticsOpen ? 'chevron-up' : 'chevron-down'}
                size={20}
                color={colors.textTertiary}
              />
            </TouchableOpacity>
            {/* Mounted while collapsed (just hidden) so it can report the
                preview line — it owns the genotype + gene-catalog fetch. */}
            <View style={geneticsOpen ? styles.collapsibleBody : styles.hidden}>
              <GenotypeSection
                snakeId={animal.id}
                scientificName={animal.scientific_name}
                onSummary={setGeneSummary}
                readOnly={closed}
              />
              {!closed && <TouchableOpacity
                onPress={() => router.push(`/morph-calculator?snakeId=${animal.id}` as never)}
                style={[styles.calculatorLink, { borderColor: colors.border, borderRadius: 8 }]}
                accessibilityRole="button"
                accessibilityLabel="Open the morph calculator with this animal as Parent A"
              >
                <MaterialCommunityIcons name="calculator-variant" size={18} color={colors.primary} />
                <Text style={[TYPE.bodyStrong, { color: colors.primary, flex: 1 }]}>Open morph calculator</Text>
                <MaterialCommunityIcons name="chevron-right" size={18} color={colors.textTertiary} />
              </TouchableOpacity>}
            </View>
          </View>
        )}
        </View>
      </ScrollView>

      <MarkDiedSheet
        visible={diedOpen}
        onClose={() => setDiedOpen(false)}
        animalId={animal.id}
        name={animalTitle(animal)}
        sex={animal.sex}
        onDone={() => { setDiedOpen(false); setEndOpen(false); void fetchAll(); }}
      />

      <ReptileShareSheet
        visible={shareOpen}
        onClose={() => setShareOpen(false)}
        animalId={animal.id}
        animalName={animalTitle(animal)}
      />

      <FeedingCadenceSheet
        visible={cadenceOpen}
        animalId={animal.id}
        current={animal.feeding_interval_days ?? null}
        onClose={() => setCadenceOpen(false)}
        onSaved={fetchAll}
      />

      {/* Pinned log bar. These four were outlined secondary buttons
          halfway down the scroll — the most common actions on the screen,
          reachable only after scrolling past three feeding cards. */}
      {canLog && <View
        style={[
          styles.logBar,
          {
            backgroundColor: colors.surface,
            borderTopColor: colors.border,
            paddingBottom: 10,
          },
        ]}
      >
        {(
          [
            { icon: 'silverware-fork-knife', label: 'Feeding', route: 'log-feeding' },
            { icon: 'scale-bathroom', label: 'Weight', route: 'log-weight' },
            { icon: 'weather-windy', label: 'Shed', route: 'log-shed' },
            { icon: 'camera-outline', label: 'Photo', route: 'photos' },
          ] as const
        ).map((a) => (
          <TouchableOpacity
            key={a.label}
            style={styles.logBarItem}
            onPress={() =>
              router.push(
                (a.route === 'log-weight' || a.route === 'log-shed'
                  ? `/reptile/${a.route}/${animal.id}?name=${encodeURIComponent(animalTitle(animal))}`
                  : `/reptile/${a.route}/${animal.id}`) as never,
              )
            }
            accessibilityRole="button"
            accessibilityLabel={
              a.route === 'photos'
                ? `Photos for ${animalTitle(animal)}`
                : `Log a ${a.label.toLowerCase()} for ${animalTitle(animal)}`
            }
          >
            <MaterialCommunityIcons name={a.icon} size={20} color={colors.accent} />
            <Text style={[styles.logBarLabel, { color: colors.textSecondary }]}>
              {a.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>}

      <PauseFeedingSheet
        visible={pauseOpen}
        onClose={() => setPauseOpen(false)}
        animalId={animal.id}
        animalName={animalTitle(animal)}
        currentReason={animal.feeding_paused_reason}
        currentUntil={animal.feeding_paused_until}
        onChange={onRefresh}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  scrollContent: {
    // No top padding: the hero is full-bleed and runs under the status
    // bar. The rest of the content is inset by contentInset below.
    paddingBottom: 24,
    gap: 16,
  },
  historyError: { borderWidth: 1, borderRadius: 12, padding: 12, gap: 6, marginBottom: 8 },
  collapsible: { borderWidth: 1, borderRadius: 13, overflow: 'hidden' },
  collapsibleHead: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingVertical: 11, paddingHorizontal: 14 },
  collapsibleBody: { paddingHorizontal: 14, paddingBottom: 14, gap: 10 },
  hidden: { display: 'none' },
  diedCard: { borderWidth: 1, borderRadius: 13, padding: 14, gap: 6 },
  diedHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  diedDot: { width: 9, height: 9, borderRadius: 4.5 },
  textAction: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
  diedButton: { borderWidth: 1, borderRadius: 12, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  /** Everything after the hero gets the normal 16pt gutter. */
  belowHero: { paddingHorizontal: 16, gap: 16 },
  linkRow: { minHeight: 44, justifyContent: 'center', alignSelf: 'flex-start' },
  locationRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  eventList: { borderWidth: 1, borderRadius: 12, overflow: 'hidden' },
  eventRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 10, minHeight: 44 },
  eventHead: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },

  // Pinned log bar
  logBar: {
    flexDirection: 'row',
    borderTopWidth: 1,
    paddingTop: 10,
    paddingHorizontal: 8,
  },
  logBarItem: {
    flex: 1,
    alignItems: 'center',
    gap: 4,
    paddingVertical: 4,
  },
  logBarLabel: { fontSize: 10.5, fontWeight: '600' },

  timelineBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 8, minHeight: 44 },

  calculatorLink: {
    marginTop: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
  },
});

export default AnimalDetailScreen;
