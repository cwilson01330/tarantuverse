/**
 * Reptile collection.
 *
 * Displays every snake, lizard, and frog the keeper owns, merged into a
 * single scrollable list (matches the web /app/reptiles UX). Taxon
 * stays on each row to drive the per-taxon glyph; ADR-003 collapsed the
 * detail routes so every card opens the one /reptile/[id] screen.
 *
 * Error handling is permissive: if one taxon fetch fails we still show
 * whatever loaded; the partial-failure state is surfaced via a banner
 * but the list remains usable.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Platform,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  ToastAndroid,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../src/contexts/ThemeContext';
import {
  ANIMAL_TAXA,
  ANIMAL_TAXON_ORDER,
  type AnimalTaxon,
  type AnimalLimits,
  createFeeding,
  quickFeedAnimal,
  getAnimalLimits,
  listAnimals,
  type Animal,
} from '../../src/lib/animals';
import { listDeceasedAnimals } from '../../src/lib/lifecycle';
import { DeceasedArchive } from '../../src/components/DeceasedArchive';
import { GradientBand } from '../../src/components/GradientBand';
import { AnimalActionSheet } from '../../src/components/AnimalActionSheet';
import { withErrorBoundary } from '../../src/components/ErrorBoundary';
import { daysSince, relativeDays } from '../../src/utils/relative-days';
import { DEFAULT_CGD_FOOD_TYPE, feedingPillColor } from '../../src/lib/cgd';
import { LocationRenameSheet } from '../../src/components/LocationPicker';
import { OfflineBar } from '../../src/components/OfflineBar';
import { NotAvailableOffline } from '../../src/components/NotAvailableOffline';
import { isOfflineError } from '../../src/lib/offline/detect';
import { markCached, useScreenOffline } from '../../src/lib/offline/state';
import { NotSavedError, notifyQueued } from '../../src/lib/offline/logs';
import { useAttemptIds } from '../../src/lib/offline/attempts';
import { usePendingLogs } from '../../src/lib/offline/usePendingLogs';
import { pendingFeedingTag, quickFedAllowed } from '../../src/lib/offline/pending';
import { useRefetchOnOutboxSent } from '../../src/lib/offline/useOutboxSent';
import { showReminderToast } from '../../src/components/ReminderToast';
import {
  UNASSIGNED_KEY,
  groupByLocation,
  locationKey,
  renameLocation,
  useLocations,
} from '../../src/lib/locations';

/** Persisted "By location" toggle. Off by default; only offered once the
 *  keeper has at least one location. */
const GROUP_BY_LOCATION_KEY = 'hv_collection_group_by_location';

// ---------------------------------------------------------------------------
// Types — minimum subset of the Animal schema needed for the card.
// Full shapes live in the detail screens; here we keep the surface
// small so the API contract is obvious.
// ---------------------------------------------------------------------------

/** Emerald → near-black, matching the Home header band. */
const BAND_COLORS = ['#065F46', '#0B0B0B'] as const;

type Sex = 'male' | 'female' | 'unknown' | null;
// ADR-003: every taxon flows through the unified animals endpoint.
type Taxon = AnimalTaxon;

interface ReptileBase {
  id: string;
  name: string | null;
  common_name: string | null;
  scientific_name: string | null;
  sex: Sex;
  photo_url: string | null;
  last_fed_at: string | null;
  /** Resolved CGD flag — drives the tighter feeding-status ramp. */
  feeds_on_cgd: boolean;
  created_at: string;
  /** Secondary fact on the card's status line. Server sends a string. */
  current_weight_g: string | null;
  /** Secondary fact — "shed 6d ago". */
  last_shed_at: string | null;
  /** Room / rack / shelf (see lib/locations). */
  location: string | null;
}

interface ReptileRow extends ReptileBase {
  taxon: Taxon;
}

/** One entry in the collection FlatList: a card, or (when grouped by
 *  location) a place header. */
type ListItem =
  | { kind: 'row'; row: ReptileRow }
  | { kind: 'header'; key: string; label: string; count: number };

function reptileTitle(r: ReptileBase): string {
  return (
    r.name ||
    r.common_name ||
    r.scientific_name ||
    'Unnamed'
  );
}

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------

function CollectionScreen() {
  const router = useRouter();
  const { colors, layout } = useTheme();
  const insets = useSafeAreaInsets();

  // Search is local-only: it filters the rows already loaded, so there is
  // no endpoint, no debounce and no loading state. `searching` toggles the
  // input; clearing the query collapses it again.
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState('');

  const [rows, setRows] = useState<ReptileRow[] | null>(null);
  // Free-tier cap status, for the subtle "X / 5" header counter. null =
  // not loaded yet or the call failed (we simply hide the counter then —
  // it's a nicety, never a blocker). Hidden entirely for premium keepers.
  const [limits, setLimits] = useState<AnimalLimits | null>(null);
  const [partialError, setPartialError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Offline mode: the bar shows while any piece on screen came from the phone's
  // copy; `animalsMissOffline` = the animals list failed offline with no copy.
  const offline = useScreenOffline();
  const { markFromCache, reset: resetOffline } = offline;
  const [animalsMissOffline, setAnimalsMissOffline] = useState(false);
  // True once the limits counter has loaded at least once on this screen.
  const limitsLoaded = useRef(false);
  // Taxon filter — null = "All". Only taxa the keeper actually owns get
  // a chip (see ownedTaxa below), so the bar never shows empty buckets.
  const [taxonFilter, setTaxonFilter] = useState<AnimalTaxon | null>(null);
  // The "Died" archive (handoff §14.5) — a status view, not a taxon, so it's
  // its own flag. Best-effort fetch: a failure just leaves the chip off.
  const [deceased, setDeceased] = useState<Animal[]>([]);
  const [showDied, setShowDied] = useState(false);
  // Group by keeper-defined location (room / rack / shelf). The chip only
  // renders once a location exists somewhere, so a keeper who never set one
  // sees exactly the screen they had before.
  const { locations: keeperLocations, refresh: refreshLocations } = useLocations();
  const [groupByLoc, setGroupByLoc] = useState(false);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  useEffect(() => {
    AsyncStorage.getItem(GROUP_BY_LOCATION_KEY)
      .then((v) => setGroupByLoc(v === '1'))
      .catch(() => {});
  }, []);
  const toggleGroupByLoc = () => {
    const next = !groupByLoc;
    setGroupByLoc(next);
    AsyncStorage.setItem(GROUP_BY_LOCATION_KEY, next ? '1' : '0').catch(() => {});
  };

  // Long-press quick-actions sheet. `actionTarget` holds the animal
  // whose sheet is open (null = closed); `actionBusy` gates the rows
  // while a write is in flight, and `actionBusyKey` says which row
  // should show the spinner.
  const [actionTarget, setActionTarget] = useState<ReptileRow | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionBusyKey, setActionBusyKey] = useState<'fed' | 'cgd' | null>(
    null,
  );
  // Offline outbox: waiting feedings tag their cards. One client_id per
  // button (animal + action), so a double tap leaves one feeding.
  const { pending: pendingLogs } = usePendingLogs();
  const feedAttempts = useAttemptIds();

  // Header counter subtitle — "3 / 5 animals" for free keepers who are
  // approaching or at the cap. Hidden entirely for premium (limit === -1)
  // and when limits haven't loaded. Undefined = no subtitle rendered.
  const capSubtitle =
    limits && !limits.is_premium && limits.limit > 0
      ? `${limits.current_count} of ${limits.limit} animals`
      : undefined;

  /**
   * Emerald header band, shared by the loading / empty / populated states.
   *
   * The four unlabeled 22px icons that used to live here (bell, Feeders,
   * Import, Feeding Day) are gone — every one of those destinations is now
   * a labelled tile or the bell on Home, so nothing became unreachable and
   * the header stopped being a row of unexplained glyphs.
   *
   * Only `magnify` is here, and it does real work: a local filter over the
   * rows already in memory. The handoff also specced `tune-variant` (sort
   * sheet) and `view-grid-outline` (layout toggle); both are deliberately
   * left out until they have behaviour behind them, because a header icon
   * that does nothing is worse than an absent one.
   */
  const collectionHeader = (
    <GradientBand colors={BAND_COLORS} style={{ paddingTop: insets.top + 10 }}>
      <View style={styles.headerRow}>
        <View style={styles.headerText}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            Collection
          </Text>
          {(capSubtitle || rows) && (
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {capSubtitle ??
                `${rows?.length ?? 0} ${
                  (rows?.length ?? 0) === 1 ? 'animal' : 'animals'
                }`}
            </Text>
          )}
        </View>
        <TouchableOpacity
          onPress={() => router.push('/care-sheet' as never)}
          hitSlop={8}
          style={styles.headerIconGap}
          accessibilityRole="button"
          accessibilityLabel="Care sheet for a sitter"
        >
          <MaterialCommunityIcons name="printer-outline" size={22} color="#fff" />
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => {
            // Closing search clears the query too, otherwise the list stays
            // filtered by an input the keeper can no longer see.
            setSearching((s) => {
              if (s) setQuery('');
              return !s;
            });
          }}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={searching ? 'Close search' : 'Search your collection'}
        >
          <MaterialCommunityIcons
            name={searching ? 'close' : 'magnify'}
            size={22}
            color="#fff"
          />
        </TouchableOpacity>
      </View>

      {searching && (
        <View style={styles.searchWrap}>
          <MaterialCommunityIcons name="magnify" size={19} color="rgba(255,255,255,0.75)" />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="Search by name or species"
            placeholderTextColor="rgba(255,255,255,0.6)"
            style={styles.searchInput}
            autoFocus
            autoCorrect={false}
            returnKeyType="search"
            accessibilityLabel="Search your collection by name or species"
          />
        </View>
      )}
    </GradientBand>
  );

  const offlineBar = <OfflineBar since={offline.offlineSince} />;

  const fetchAll = useCallback(async () => {
    // A failure OFFLINE (nothing cached to answer with) is remembered so the
    // bar can show the age of what is still on screen.
    let missedOffline = false;
    const noteMiss = (e: unknown) => {
      if (isOfflineError(e)) missedOffline = true;
    };
    // Cap status for the header counter — best-effort, never blocks the
    // collection. A failure just leaves the counter hidden.
    const limitsP = getAnimalLimits()
      .then((r) => {
        limitsLoaded.current = true;
        setLimits(r);
        return r as unknown;
      })
      .catch((e) => {
        if (isOfflineError(e)) {
          // Offline: keep the counter we already have. It only counts toward
          // the bar when there was an old value to keep.
          if (limitsLoaded.current) noteMiss(e);
        } else {
          limitsLoaded.current = false;
          setLimits(null);
        }
        return null;
      });
    const deceasedP = listDeceasedAnimals()
      .then((r) => {
        setDeceased(r);
        return r as unknown;
      })
      .catch((e) => {
        noteMiss(e);
        return null;
      });
    const locationsP = refreshLocations();

    // ADR-003: one unified animals endpoint — every taxon in a single
    // call. The `taxon` discriminator rides on each row.
    let animals: Animal[] | null = null;
    try {
      animals = await listAnimals();
      const merged: ReptileRow[] = animals.map((a) => ({
        id: a.id,
        name: a.name,
        common_name: a.common_name,
        scientific_name: a.scientific_name,
        sex: a.sex,
        photo_url: a.photo_url,
        last_fed_at: a.last_fed_at,
        feeds_on_cgd: a.feeds_on_cgd,
        created_at: a.created_at,
        taxon: a.taxon,
        current_weight_g: a.current_weight_g,
        last_shed_at: a.last_shed_at,
        location: a.location ?? null,
      }));
      // Newest first.
      merged.sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );
      setRows(merged);
      setPartialError(null);
      setAnimalsMissOffline(false);
    } catch (e) {
      // Keep whatever's already on screen rather than blanking it.
      setRows((prev) => prev ?? []);
      if (isOfflineError(e)) {
        // Offline with no copy: the bar (old data kept) or "Not available
        // offline" (nothing to show) says so; no "Couldn't load" banner.
        noteMiss(e);
        setPartialError(null);
        setAnimalsMissOffline(true);
      } else {
        setAnimalsMissOffline(false);
        setPartialError(
          "Couldn't load your collection. Pull down to retry.",
        );
      }
    }
    // Full reload: everything shown is fresh unless the marks say it came from
    // the phone's copy. Not awaited by the caller (the spinner ends with the
    // animals list, as before).
    void Promise.all([limitsP, deceasedP, locationsP]).then(([limitsRes, deceasedRes, locsRes]) => {
      resetOffline({ keptOld: missedOffline });
      markCached({ markFromCache }, animals, limitsRes, deceasedRes, locsRes);
    });
  }, [refreshLocations, resetOffline, markFromCache]);

  // useFocusEffect re-fetches when the keeper returns from another screen
  // (e.g. add-reptile in Bundle 4). For now it covers tab re-focus too.
  useFocusEffect(
    useCallback(() => {
      fetchAll();
    }, [fetchAll]),
  );

  // Waiting entries were sent: reload so the cards read the server again.
  useRefetchOnOutboxSent(() => fetchAll());

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await fetchAll();
    } finally {
      setRefreshing(false);
    }
  }, [fetchAll]);

  // "Mark fed today" — posts an accepted feeding dated now. food_type
  // is left null on purpose: this is the one-tap path, and the keeper
  // can open the full Log Feeding form later to add detail. A full
  // refetch picks up the animal's refreshed last_fed_at so the card's
  // feeding pill updates.
  const handleMarkFed = async () => {
    if (!actionTarget) return;
    const target = actionTarget;
    setActionBusy(true);
    setActionBusyKey('fed');
    const key = `${target.id}|fed`;
    try {
      // quickFeedAnimal remembers the animal's last meal server-side.
      const res = await quickFeedAnimal(target.id, { clientId: feedAttempts.idFor(key), label: reptileTitle(target) });
      if (res.queued) {
        // Kept on this phone: the card shows "Fed · waiting to send".
        setActionTarget(null);
        notifyQueued(res, showReminderToast);
        return;
      }
      await fetchAll();
      setActionTarget(null);
      if (Platform.OS === 'android') {
        ToastAndroid.show(
          `Logged a feeding for ${reptileTitle(target)}`,
          ToastAndroid.SHORT,
        );
      }
    } catch (e) {
      Alert.alert(
        'Could not log feeding',
        e instanceof NotSavedError
          ? e.message
          : `Something went wrong logging a feeding for ${reptileTitle(
              target,
            )}. Please try again.`,
      );
    } finally {
      feedAttempts.settle(key);
      setActionBusy(false);
      setActionBusyKey(null);
    }
  };

  // Visible one-tap "Fed" straight off the card (no long-press needed) — the
  // low-friction path for frequent feeders. Reuses the last meal server-side.
  const [quickFedId, setQuickFedId] = useState<string | null>(null);
  const handleQuickFeed = async (row: ReptileRow) => {
    if (quickFedId) return;
    setQuickFedId(row.id);
    const key = `${row.id}|fed`;
    try {
      const res = await quickFeedAnimal(row.id, { clientId: feedAttempts.idFor(key), label: reptileTitle(row) });
      if (res.queued) {
        // Kept on this phone: the card shows "Fed · waiting to send".
        notifyQueued(res, showReminderToast);
        return;
      }
      await fetchAll();
      if (Platform.OS === 'android') {
        ToastAndroid.show(`Fed ${reptileTitle(row)}`, ToastAndroid.SHORT);
      }
    } catch (e) {
      Alert.alert(
        'Could not log feeding',
        e instanceof NotSavedError
          ? e.message
          : `Something went wrong logging a feeding for ${reptileTitle(row)}. Please try again.`,
      );
    } finally {
      feedAttempts.settle(key);
      setQuickFedId(null);
    }
  };

  // "Refreshed CGD" — one-tap log of a CGD refresh with the default
  // Pangea brand. Only surfaced when the animal feeds on CGD. The
  // keeper can change the brand later via the full log-feeding form;
  // we just want the cadence pill to update with one tap when they
  // swap the dish.
  const handleRefreshCgd = async () => {
    if (!actionTarget) return;
    const target = actionTarget;
    setActionBusy(true);
    setActionBusyKey('cgd');
    const key = `${target.id}|cgd`;
    try {
      const res = await createFeeding(
        target.id,
        {
          fed_at: new Date().toISOString(),
          food_type: DEFAULT_CGD_FOOD_TYPE,
          accepted: true,
        },
        { clientId: feedAttempts.idFor(key), label: reptileTitle(target) },
      );
      if (res.queued) {
        setActionTarget(null);
        notifyQueued(res, showReminderToast);
        return;
      }
      await fetchAll();
      setActionTarget(null);
      if (Platform.OS === 'android') {
        ToastAndroid.show(
          `Refreshed CGD for ${reptileTitle(target)}`,
          ToastAndroid.SHORT,
        );
      }
    } catch (e) {
      Alert.alert(
        'Could not log refresh',
        e instanceof NotSavedError
          ? e.message
          : `Something went wrong logging a CGD refresh for ${reptileTitle(
          target,
        )}. Please try again.`,
      );
    } finally {
      feedAttempts.settle(key);
      setActionBusy(false);
      setActionBusyKey(null);
    }
  };

  const handleLogShed = () => {
    if (!actionTarget) return;
    const animalId = actionTarget.id;
    const name = encodeURIComponent(reptileTitle(actionTarget));
    setActionTarget(null);
    router.push(`/reptile/log-shed/${animalId}?name=${name}` as never);
  };

  const handleEditFromSheet = () => {
    if (!actionTarget) return;
    const animalId = actionTarget.id;
    setActionTarget(null);
    router.push(`/reptile/edit/${animalId}` as never);
  };

  // Taxa the keeper actually owns, in registry display order. Drives the
  // filter chips so we never render an empty bucket.
  const ownedTaxa = useMemo<AnimalTaxon[]>(() => {
    if (!rows) return [];
    const present = new Set(rows.map((r) => r.taxon));
    return ANIMAL_TAXON_ORDER.filter((t) => present.has(t));
  }, [rows]);

  // Rows after the active taxon filter. Null filter = show everything.
  const visibleRows = useMemo(() => {
    if (!rows) return rows;
    let out = taxonFilter ? rows.filter((r) => r.taxon === taxonFilter) : rows;

    // Local search across the fields the keeper actually sees on the card:
    // their own name for the animal, the common name and the scientific
    // name. Matching hidden fields would make results look arbitrary.
    const q = query.trim().toLowerCase();
    if (q) {
      out = out.filter((r) =>
        [r.name, r.common_name, r.scientific_name]
          .filter(Boolean)
          .some((v) => v!.toLowerCase().includes(q)),
      );
    }
    return out;
  }, [rows, taxonFilter, query]);

  // If the keeper deletes their last animal of the filtered taxon, drop
  // back to "All" so we don't get stuck on an empty filtered view.
  if (taxonFilter && ownedTaxa.length > 0 && !ownedTaxa.includes(taxonFilter)) {
    setTaxonFilter(null);
  }
  // Last record revived → the chip disappears; don't strand the keeper on it.
  if (showDied && deceased.length === 0) {
    setShowDied(false);
  }

  const hasAnyLocation =
    keeperLocations.length > 0 || (rows ?? []).some((r) => !!r.location);
  const grouped = groupByLoc && hasAnyLocation;

  const filterBar =
    ownedTaxa.length > 1 || deceased.length > 0 || hasAnyLocation ? (
      <TaxonFilterBar
        ownedTaxa={ownedTaxa}
        active={showDied ? undefined : taxonFilter}
        onChange={(t) => { setShowDied(false); setTaxonFilter(t); }}
        diedCount={deceased.length}
        diedActive={showDied}
        onDied={() => setShowDied(true)}
        showLocationToggle={hasAnyLocation}
        locationActive={groupByLoc}
        onToggleLocation={toggleGroupByLoc}
      />
    ) : null;

  // The grouped list is flattened into one homogeneous FlatList: a header
  // item per place, then its cards. (A nested list per group would fight the
  // pull-to-refresh and the FAB's scroll area.)
  const listItems = useMemo<ListItem[]>(() => {
    const flat = visibleRows ?? [];
    if (!grouped) return flat.map((row) => ({ kind: 'row' as const, row }));
    return groupByLocation(flat, (r) => r.location).flatMap((g) => [
      { kind: 'header' as const, key: g.key, label: g.label, count: g.rows.length },
      ...g.rows.map((row) => ({ kind: 'row' as const, row })),
    ]);
  }, [visibleRows, grouped]);

  /** Rename (or merge) a location from its group header. Merging is
   *  confirmed with the count, because it's the one action here that can't
   *  be undone with a single tap. */
  const submitRename = async (oldName: string, newName: string) => {
    const targetKey = locationKey(newName);
    if (!targetKey || targetKey === locationKey(oldName)) {
      setRenameTarget(null);
      return;
    }
    const existing = keeperLocations.find((l) => locationKey(l.name) === targetKey);
    const run = async () => {
      try {
        await renameLocation(oldName, newName);
        setRenameTarget(null);
        await fetchAll();
      } catch (e: any) {
        Alert.alert('Could not rename', e?.response?.data?.detail || e?.message || 'Something went wrong.');
      }
    };
    if (existing) {
      const moving = keeperLocations.find((l) => locationKey(l.name) === locationKey(oldName))?.count ?? 0;
      Alert.alert(
        `Merge into ${existing.name}?`,
        `${moving} ${moving === 1 ? 'animal' : 'animals'} from “${oldName}” will move to “${existing.name}”.`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Merge', onPress: run },
        ],
      );
      return;
    }
    await run();
  };

  // ---------- Died archive ----------
  if (showDied) {
    return (
      <SafeAreaView
        edges={['left', 'right', 'bottom']}
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        {collectionHeader}
        {offlineBar}
        <DeceasedArchive
          items={deceased}
          query={query}
          header={filterBar ?? <View />}
          refreshing={refreshing}
          onRefresh={onRefresh}
          onOpen={(a) => router.push(`/reptile/${a.id}` as never)}
          contentStyle={styles.listContent}
        />
      </SafeAreaView>
    );
  }

  // ---------- Loading skeleton ----------
  if (rows === null) {
    return (
      <SafeAreaView
        edges={['left', 'right', 'bottom']}
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        {collectionHeader}
        {offlineBar}
        <View style={styles.centerContent}>
          <ActivityIndicator color={colors.primary} />
        </View>
      </SafeAreaView>
    );
  }

  // ---------- Offline with nothing cached ----------
  if (rows.length === 0 && animalsMissOffline) {
    return (
      <SafeAreaView
        edges={['left', 'right', 'bottom']}
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        {collectionHeader}
        <NotAvailableOffline onRetry={() => void onRefresh()} />
      </SafeAreaView>
    );
  }

  // ---------- Empty state — single CTA, no fluff ----------
  if (rows.length === 0) {
    return (
      <SafeAreaView
        edges={['left', 'right', 'bottom']}
        style={[styles.safeArea, { backgroundColor: colors.background }]}
      >
        {collectionHeader}
        {offlineBar}
        <View style={styles.emptyState}>
          <MaterialCommunityIcons
            name="snake"
            size={56}
            color={colors.textTertiary}
            style={{ marginBottom: 16 }}
          />
          <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>
            No reptiles yet
          </Text>
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            Add your first snake, lizard, or frog to start tracking
            weights, feedings, and sheds.
          </Text>
          <TouchableOpacity
            onPress={() => router.push('/reptile/add' as never)}
            style={[
              styles.emptyButton,
              { backgroundColor: colors.primary, borderRadius: layout.radius.md },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Add your first reptile"
          >
            <MaterialCommunityIcons name="plus" size={18} color="#0B0B0B" />
            <Text style={styles.emptyButtonText}>Add your first reptile</Text>
          </TouchableOpacity>
          {/* A keeper whose last animal died lands here; the chip row isn't
              rendered in this state, so the kept records need a way in. */}
          {deceased.length > 0 && (
            <TouchableOpacity
              onPress={() => setShowDied(true)}
              style={styles.archiveLink}
              accessibilityRole="button"
            >
              <Text style={[styles.emptyText, { color: colors.accent }]}>
                {deceased.length} {deceased.length === 1 ? 'record' : 'records'} kept — view
              </Text>
            </TouchableOpacity>
          )}
        </View>
      </SafeAreaView>
    );
  }

  // ---------- List ----------
  return (
    <SafeAreaView
      edges={['left', 'right', 'bottom']}
      style={[styles.safeArea, { backgroundColor: colors.background }]}
    >
      {collectionHeader}
      {offlineBar}
      <FlatList
        data={listItems}
        keyExtractor={(it) => (it.kind === 'header' ? `group-${it.key}` : `${it.row.taxon}:${it.row.id}`)}
        contentContainerStyle={styles.listContent}
        ListHeaderComponent={
          <View>
            {partialError ? (
              <View
                style={[
                  styles.errorBanner,
                  { backgroundColor: '#fee2e2', borderColor: '#fecaca' },
                ]}
                accessibilityLiveRegion="polite"
              >
                <Text style={styles.errorBannerText}>{partialError}</Text>
              </View>
            ) : null}
            {/* Taxon filter — only when the keeper owns 2+ taxa. Chips are
                generated from the registry (glyph + plural) for the taxa
                actually present. */}
            {filterBar}
          </View>
        }
        renderItem={({ item: it }) => {
          if (it.kind === 'header') {
            const isUnassigned = it.key === UNASSIGNED_KEY;
            return (
              <View style={styles.groupHeader}>
                <MaterialCommunityIcons
                  name={isUnassigned ? 'map-marker-off-outline' : 'map-marker-outline'}
                  size={16}
                  color={colors.textTertiary}
                />
                <Text style={[styles.groupTitle, { color: colors.textSecondary }]} numberOfLines={1}>
                  {it.label}
                </Text>
                <Text style={[styles.groupCount, { color: colors.textTertiary }]}>{it.count}</Text>
                {!isUnassigned && (
                  <TouchableOpacity
                    onPress={() => setRenameTarget(it.label)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    accessibilityRole="button"
                    accessibilityLabel={`Rename ${it.label}`}
                  >
                    <MaterialCommunityIcons name="pencil-outline" size={16} color={colors.textTertiary} />
                  </TouchableOpacity>
                )}
              </View>
            );
          }
          const item = it.row;
          return (
            <ReptileCard
              row={item}
              onPress={() => {
                // ADR-003: one taxon-agnostic /reptile/ detail route.
                router.push(`/reptile/${item.id}` as never);
              }}
              onLongPress={() => setActionTarget(item)}
              onFed={() => handleQuickFeed(item)}
              fedBusy={quickFedId === item.id}
              pendingFeeding={pendingFeedingTag(item.id, pendingLogs)}
            />
          );
        }}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={colors.primary}
          />
        }
      />
      <LocationRenameSheet
        visible={renameTarget !== null}
        current={renameTarget ?? ''}
        onClose={() => setRenameTarget(null)}
        onSubmit={(next) => submitRename(renameTarget ?? '', next)}
      />
      {/* FAB — same destination as the empty-state CTA. Bundle 4 wires
          /reptile/add (a single form that lets the keeper pick taxon). */}
      <TouchableOpacity
        onPress={() => router.push('/reptile/add' as never)}
        style={[
          styles.fab,
          {
            backgroundColor: colors.primary,
            shadowColor: colors.primary,
          },
        ]}
        accessibilityRole="button"
        accessibilityLabel="Add reptile"
      >
        <MaterialCommunityIcons name="plus" size={28} color="#0B0B0B" />
      </TouchableOpacity>

      {/* Long-press quick actions. The Modal inside stays hidden until
          a card long-press sets actionTarget. */}
      <AnimalActionSheet
        target={
          actionTarget
            ? {
                id: actionTarget.id,
                name: reptileTitle(actionTarget),
                feedsOnCgd: actionTarget.feeds_on_cgd,
              }
            : null
        }
        busy={actionBusy}
        busyKey={actionBusyKey}
        onClose={() => {
          if (!actionBusy) setActionTarget(null);
        }}
        onMarkFed={handleMarkFed}
        onLogShed={handleLogShed}
        onEdit={handleEditFromSheet}
        onRefreshCgd={handleRefreshCgd}
      />
    </SafeAreaView>
  );
}

// ---------------------------------------------------------------------------
// Taxon filter bar
// ---------------------------------------------------------------------------

function TaxonFilterBar({
  ownedTaxa,
  active,
  onChange,
  diedCount,
  diedActive,
  onDied,
  showLocationToggle,
  locationActive,
  onToggleLocation,
}: {
  ownedTaxa: AnimalTaxon[];
  /** undefined = no taxon chip selected (the Died view is showing). */
  active: AnimalTaxon | null | undefined;
  onChange: (t: AnimalTaxon | null) => void;
  diedCount: number;
  diedActive: boolean;
  onDied: () => void;
  /** Only true once the keeper has a location somewhere. */
  showLocationToggle: boolean;
  locationActive: boolean;
  onToggleLocation: () => void;
}) {
  const { colors, layout } = useTheme();

  const chips: { key: string; taxon: AnimalTaxon | null; label: string }[] = [
    { key: 'all', taxon: null, label: 'All' },
    ...ownedTaxa.map((t) => ({
      key: t,
      taxon: t as AnimalTaxon | null,
      label: `${ANIMAL_TAXA[t].glyph} ${ANIMAL_TAXA[t].plural}`,
    })),
  ];

  return (
    <View style={styles.filterBar}>
      {chips.map((chip) => {
        const selected = active === chip.taxon;
        return (
          <TouchableOpacity
            key={chip.key}
            onPress={() => onChange(chip.taxon)}
            style={[
              styles.filterChip,
              {
                backgroundColor: selected ? colors.primary : colors.surface,
                borderColor: selected ? colors.primary : colors.border,
                borderRadius: layout.radius.sm,
              },
            ]}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            accessibilityLabel={`Filter by ${chip.label}`}
          >
            <Text
              style={[
                styles.filterChipText,
                { color: selected ? '#0B0B0B' : colors.textSecondary },
              ]}
            >
              {chip.label}
            </Text>
          </TouchableOpacity>
        );
      })}
      {/* A view option, not a filter — grouping, not hiding. Only once a
          location exists. */}
      {showLocationToggle && (
        <TouchableOpacity
          onPress={onToggleLocation}
          style={[
            styles.filterChip,
            styles.diedChip,
            {
              backgroundColor: locationActive ? colors.primary : colors.surface,
              borderColor: locationActive ? colors.primary : colors.border,
              borderRadius: layout.radius.sm,
            },
          ]}
          accessibilityRole="button"
          accessibilityState={{ selected: locationActive }}
          accessibilityLabel="Group by location"
        >
          <MaterialCommunityIcons
            name="map-marker-outline"
            size={14}
            color={locationActive ? '#0B0B0B' : colors.textSecondary}
          />
          <Text style={[styles.filterChipText, { color: locationActive ? '#0B0B0B' : colors.textSecondary }]}>
            By location
          </Text>
        </TouchableOpacity>
      )}
      {/* Last: a status, not a kind of animal. A neutral dot (§14.4). */}
      {diedCount > 0 && (
        <TouchableOpacity
          onPress={onDied}
          style={[
            styles.filterChip,
            styles.diedChip,
            {
              backgroundColor: diedActive ? colors.primary : colors.surface,
              borderColor: diedActive ? colors.primary : colors.border,
              borderRadius: layout.radius.sm,
            },
          ]}
          accessibilityRole="button"
          accessibilityState={{ selected: diedActive }}
          accessibilityLabel={`Died, ${diedCount}`}
        >
          <View style={[styles.diedDot, { backgroundColor: diedActive ? '#0B0B0B' : colors.textTertiary }]} />
          <Text style={[styles.filterChipText, { color: diedActive ? '#0B0B0B' : colors.textSecondary }]}>
            Died {diedCount}
          </Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

/**
 * Collection row — Screen 4 of the design handoff.
 *
 * The photo is a 96px full-bleed column rather than a 56px inset thumb:
 * this is a screen about animals, and the photo is how a keeper actually
 * recognises them.
 *
 * The three actions below (Fed / log shed / log weight) already existed —
 * behind an unadvertised long-press on the action sheet. Surfacing them on
 * the card is the single biggest discoverability win in this app. The
 * long-press sheet stays for Edit.
 *
 * Not implemented from the spec: appending the morph to the species line
 * ("Python regius · Pastel het Clown"). The animals list payload carries no
 * morph/genetics field — that data lives behind the detail screen's
 * Genetics section. Adding it needs a backend field on the list response,
 * so it's a separate change rather than something to fake here.
 */
function ReptileCard({
  row,
  onPress,
  onLongPress,
  onFed,
  fedBusy,
  pendingFeeding = null,
}: {
  row: ReptileRow;
  onPress: () => void;
  onLongPress: () => void;
  onFed: () => void;
  fedBusy: boolean;
  /** A feeding waiting to send (offline outbox). An accepted one replaces the
   *  fed-days status (no phone-side due date); a refusal is added under it. */
  pendingFeeding?: { label: string; fed: boolean } | null;
}) {
  const router = useRouter();
  const { colors, layout } = useTheme();
  const lastFed = relativeDays(row.last_fed_at);
  const days = daysSince(row.last_fed_at);
  // Glyph sourced from the registry; unknown/legacy taxa fall back to a
  // generic herp glyph rather than mislabeling as a lizard.
  const taxonGlyph = ANIMAL_TAXA[row.taxon]?.glyph ?? '🦕';

  // Colour-coded last-fed indicator. Snake/lizard cadence is the default;
  // CGD-fed rhacodactylids get a tighter ramp (overdue at day 4 instead of
  // day 7) so a healthy crestie reads as green at day 2, not yellow.
  const statusColor = feedingPillColor(days, row.feeds_on_cgd, {
    green: colors.success,
    yellow: '#eab308',
    orange: '#f97316',
    red: '#ef4444',
  });

  // Status line. `days` is null for an animal that has never been fed —
  // saying "0d" there would be a lie, and concatenating the null is what
  // produced the "nulld ago" bug on the Tarantuverse card.
  const statusText =
    days == null ? 'Not yet fed' : lastFed ? `Fed ${lastFed.toLowerCase()}` : `${days}d`;

  // Secondary facts, only when real. Weight arrives as a string from the
  // server, so it's parsed before formatting and dropped if unparseable.
  const secondary: string[] = [];
  if (row.feeds_on_cgd) secondary.push('CGD');
  const weight = row.current_weight_g ? Number(row.current_weight_g) : NaN;
  if (Number.isFinite(weight) && weight > 0) {
    secondary.push(`${Math.round(weight).toLocaleString()} g`);
  }
  const fedAllowed = quickFedAllowed(pendingFeeding);
  const shedDays = daysSince(row.last_shed_at);
  if (shedDays != null) secondary.push(`shed ${shedDays}d ago`);

  return (
    <TouchableOpacity
      onPress={onPress}
      onLongPress={onLongPress}
      style={[
        styles.card,
        {
          backgroundColor: colors.surface,
          borderColor: colors.border,
          borderRadius: layout.radius.md,
        },
      ]}
      accessibilityRole="button"
      accessibilityLabel={`${reptileTitle(row)}, ${row.taxon}, ${
        pendingFeeding?.fed
          ? pendingFeeding.label
          : days == null
            ? 'never fed'
            : statusText.toLowerCase()
      }`}
      accessibilityHint="Opens the detail screen. Long press for quick actions."
    >
      {/* Photo — full-bleed left column, no inset, no overlays. */}
      {row.photo_url ? (
        <Image source={{ uri: row.photo_url }} style={styles.cardImage} />
      ) : (
        <View
          style={[
            styles.cardImage,
            styles.cardImageEmpty,
            { backgroundColor: colors.surfaceRaised },
          ]}
        >
          <Text style={{ fontSize: 28 }}>{taxonGlyph}</Text>
        </View>
      )}

      <View style={styles.cardBody}>
        {/* Name + sex glyph */}
        <View style={styles.cardTitleRow}>
          <Text
            style={[styles.cardTitle, { color: colors.textPrimary }]}
            numberOfLines={1}
          >
            {reptileTitle(row)}
          </Text>
          <MaterialCommunityIcons
            name={
              row.sex === 'female'
                ? 'gender-female'
                : row.sex === 'male'
                  ? 'gender-male'
                  : 'help-circle-outline'
            }
            size={17}
            color={
              row.sex === 'female'
                ? '#ec4899'
                : row.sex === 'male'
                  ? '#3b82f6'
                  : colors.textTertiary
            }
          />
        </View>

        {row.scientific_name && (
          <Text
            style={[styles.cardSubtitle, { color: colors.textTertiary }]}
            numberOfLines={1}
          >
            {row.scientific_name}
          </Text>
        )}

        {/* Status line — dot + feeding delta, then the secondary facts. */}
        <View style={styles.statusRow}>
          {pendingFeeding?.fed ? (
            <>
              <MaterialCommunityIcons name="cloud-upload-outline" size={14} color={colors.textSecondary} />
              <Text style={[styles.statusText, { color: colors.textSecondary }]} numberOfLines={1}>
                {` ${pendingFeeding.label}`}
              </Text>
            </>
          ) : (
            <>
              <View
                style={[
                  styles.statusDot,
                  { backgroundColor: days == null ? colors.textTertiary : statusColor },
                ]}
              />
              <Text
                style={[
                  styles.statusText,
                  { color: days == null ? colors.textTertiary : statusColor },
                ]}
                numberOfLines={1}
              >
                {statusText}
              </Text>
            </>
          )}
          {secondary.length > 0 && (
            <Text
              style={[styles.statusSecondary, { color: colors.textTertiary }]}
              numberOfLines={1}
            >
              {` · ${secondary.join(' · ')}`}
            </Text>
          )}
        </View>
        {pendingFeeding && !pendingFeeding.fed ? (
          <Text style={[styles.statusSecondary, { color: colors.textSecondary }]} numberOfLines={1}>
            {pendingFeeding.label}
          </Text>
        ) : null}

        {/* Actions. These were long-press-only until now. */}
        <View style={styles.actionRow}>
          {/* Not while "Fed · waiting to send" shows: a second tap would be a
              second meal. Disabled, not hidden, so the row keeps its layout. */}
          <TouchableOpacity
            onPress={onFed}
            disabled={fedBusy || !fedAllowed}
            style={[
              styles.actionPrimary,
              { backgroundColor: colors.primary, opacity: fedBusy || !fedAllowed ? 0.6 : 1 },
            ]}
            accessibilityRole="button"
            accessibilityState={{ disabled: !!fedBusy || !fedAllowed }}
            accessibilityLabel={
              row.feeds_on_cgd
                ? `Log a fresh CGD serving for ${reptileTitle(row)}`
                : `Log a feeding for ${reptileTitle(row)}`
            }
          >
            <Text style={styles.actionPrimaryText}>
              {fedBusy ? '…' : row.feeds_on_cgd ? 'Refresh CGD' : 'Fed'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => router.push(`/reptile/log-shed/${row.id}?name=${encodeURIComponent(reptileTitle(row))}` as never)}
            style={[styles.actionIconBtn, { borderColor: colors.border }]}
            accessibilityRole="button"
            accessibilityLabel={`Log a shed for ${reptileTitle(row)}`}
          >
            <MaterialCommunityIcons
              name="weather-windy"
              size={15}
              color={colors.textSecondary}
            />
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => router.push(`/reptile/log-weight/${row.id}?name=${encodeURIComponent(reptileTitle(row))}` as never)}
            style={[styles.actionIconBtn, { borderColor: colors.border }]}
            accessibilityRole="button"
            accessibilityLabel={`Log a weight for ${reptileTitle(row)}`}
          >
            <MaterialCommunityIcons
              name="scale-bathroom"
              size={15}
              color={colors.textSecondary}
            />
          </TouchableOpacity>
        </View>
      </View>
    </TouchableOpacity>
  );
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const styles = StyleSheet.create({
  safeArea: { flex: 1 },
  centerContent: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },

  // Empty state
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 8,
    textAlign: 'center',
  },
  emptyText: {
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: 24,
    maxWidth: 320,
  },
  emptyButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 20,
  },
  emptyButtonText: { color: '#0B0B0B', fontSize: 15, fontWeight: '700' },

  // List
  listContent: { padding: 12, paddingBottom: 96 },

  // Taxon filter bar
  filterBar: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
  },
  diedChip: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  groupHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 12, paddingBottom: 8, paddingHorizontal: 4 },
  groupTitle: { flex: 1, fontSize: 13, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  groupCount: { fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  diedDot: { width: 7, height: 7, borderRadius: 3.5 },
  archiveLink: { marginTop: 16, minHeight: 44, justifyContent: 'center' },
  filterChipText: {
    fontSize: 13,
    fontWeight: '600',
  },
  errorBanner: {
    padding: 12,
    borderWidth: 1,
    borderRadius: 8,
    marginBottom: 12,
  },
  errorBannerText: { color: '#dc2626', fontSize: 13 },

  // Card
  // Header band
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingBottom: 14,
    gap: 12,
  },
  headerText: { flex: 1, minWidth: 0 },
  headerIconGap: { marginRight: 18 },
  headerTitle: { fontSize: 20, fontWeight: '700', color: '#fff' },
  headerSubtitle: {
    fontSize: 12,
    fontWeight: '400',
    color: 'rgba(255,255,255,0.72)',
    marginTop: 2,
  },
  searchWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 14,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.16)',
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: '#fff',
    // Height is pinned so the band doesn't jump between platforms —
    // Android's TextInput carries extra intrinsic padding.
    padding: 0,
  },

  // Card — photo is a full-bleed column, so the card itself has no
  // padding and clips its children instead.
  card: {
    flexDirection: 'row',
    marginBottom: 8,
    borderWidth: 1,
    overflow: 'hidden',
  },
  cardImage: {
    width: 96,
    // No fixed height: alignSelf stretch makes the photo match the body's
    // height, so the column stays full-bleed as the body grows.
    alignSelf: 'stretch',
  },
  cardImageEmpty: { alignItems: 'center', justifyContent: 'center' },
  cardBody: {
    flex: 1,
    minWidth: 0,
    paddingTop: 12,
    paddingRight: 12,
    paddingBottom: 12,
    paddingLeft: 14,
    gap: 7,
  },
  cardTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  cardTitle: { flex: 1, minWidth: 0, fontSize: 16, fontWeight: '600' },
  cardSubtitle: {
    fontSize: 12,
    fontStyle: 'italic',
    // gap on cardBody handles the rhythm; a margin here would double it.
    marginTop: -3,
  },

  // Status line
  statusRow: { flexDirection: 'row', alignItems: 'center' },
  statusDot: { width: 7, height: 7, borderRadius: 4, marginRight: 6 },
  statusText: { fontSize: 12, fontWeight: '600' },
  statusSecondary: { flex: 1, minWidth: 0, fontSize: 12 },

  // Action row
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  actionPrimary: {
    flex: 1,
    paddingVertical: 7,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionPrimaryText: { color: '#0B0B0B', fontSize: 12, fontWeight: '700' },
  actionIconBtn: {
    width: 38,
    height: 30,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },

  // FAB
  fab: {
    position: 'absolute',
    right: 20,
    bottom: 24,
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 8,
  },
});

export default withErrorBoundary(CollectionScreen, 'collection');
