import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  RefreshControl,
  Image,
  Modal,
  TextInput,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { AppHeader } from '../../src/components/AppHeader';
import { PrimaryButton } from '../../src/components/PrimaryButton';
import { apiClient } from '../../src/services/api';
import { useTheme } from '../../src/contexts/ThemeContext';
import { TYPE } from '../../src/theme/tokens';
import { INVERT_TAXA, isGrazer, type InvertTaxon } from '../../src/lib/inverts';
import { lifeStageLabel } from '../../src/lib/taxon-modules';
import { LocationSheet } from '../../src/components/LocationPicker';
import PremiumIntroCard, { shouldShowPremiumIntro } from '../../src/components/PremiumIntroCard';
import { bulkSetLocation, groupByLocation, listLocations, type LocationItem } from '../../src/lib/locations';
import { maybeRequestReview } from '../../src/lib/reviewPrompt';
import { feedingStatusText } from '../../src/lib/first-feeding';
import { pauseLabel } from '../../src/lib/post-molt';
import { markCached, useScreenOffline } from '../../src/lib/offline/state';
import { isOfflineError } from '../../src/lib/offline/detect';
import { OfflineBar } from '../../src/components/OfflineBar';
import { NotAvailableOffline } from '../../src/components/NotAvailableOffline';
import { notifyQueued, queueBulkFeedings } from '../../src/lib/offline/logs';
import { useAttemptIds } from '../../src/lib/offline/attempts';
import { usePendingLogs } from '../../src/lib/offline/usePendingLogs';
import { pendingFeedingTag } from '../../src/lib/offline/pending';
import { useRefetchOnOutboxSent } from '../../src/lib/offline/useOutboxSent';
import { showReminderToast } from '../../src/components/ReminderToast';

interface FeedingStatus {
  id: string;
  name: string | null;
  common_name: string | null;
  scientific_name: string | null;
  taxon: string;
  photo_url: string | null;
  life_stage: string | null;
  /** Room / rack / shelf, when the keeper set one. */
  location?: string | null;
  last_feeding_date: string | null;
  days_since_last_feeding: number | null;
  is_feeding_paused: boolean;
  /** Automatic post-molt wait: reminders resume on this day (YYYY-MM-DD, local). */
  post_molt_pause_until?: string | null;
  is_overdue: boolean;
  /** Never fed and due for a first meal that was never logged (server rule). */
  needs_first_feeding?: boolean;
  interval_days: number | null;
  /** 'species' = from the care sheet; 'stage_default' / 'generic_default' = a
   *  guess. Never render a default as a species schedule. */
  interval_source: string | null;
}

type FilterKey = 'all' | 'overdue' | 'never';

const FOOD_CHIPS = ['Crickets', 'Dubia', 'Roaches', 'Mealworms'];

const STATUS = {
  overdue: '#dc2626',
  paused: '#d97706',
  ok: '#16a34a',
};

function taxonEmoji(taxon: string): string {
  return INVERT_TAXA[taxon as InvertTaxon]?.glyph ?? '🐛';
}

function displayName(a: FeedingStatus): string {
  return a.name || a.common_name || a.scientific_name || 'Unnamed';
}

// Bottom tab (was a pushed screen). The tab bar already clears the bottom inset,
// so the selection action bar uses plain padding; modal sheets still add insets.
export default function FeedingDayScreen() {
  const router = useRouter();
  const { colors, layout } = useTheme();
  const insets = useSafeAreaInsets();
  const iconColor = layout.useGradient ? '#fff' : colors.textPrimary;

  const [items, setItems] = useState<FeedingStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState('');
  // Offline mode: bar while the list came from the phone's copy; `offlineMiss`
  // = the list failed offline and this phone has no copy of it.
  const offline = useScreenOffline();
  const [offlineMiss, setOfflineMiss] = useState(false);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());

  // Group the list by location so the screen matches walking the shelves.
  // Device-local like the collection view mode — it's a display preference.
  // Only offered once at least one animal HAS a location; a keeper who never
  // set one sees exactly the screen they had before.
  const [groupByLoc, setGroupByLoc] = useState(false);
  const [locations, setLocations] = useState<LocationItem[]>([]);
  const [locSheetOpen, setLocSheetOpen] = useState(false);
  const [locBusy, setLocBusy] = useState(false);
  // The one-time "here's what you get" card — server decides, see the component.
  const [introOpen, setIntroOpen] = useState(false);
  useEffect(() => {
    AsyncStorage.getItem('feeding_day_group_by_location')
      .then((v) => setGroupByLoc(v === '1'))
      .catch(() => {});
  }, []);
  const toggleGroupByLoc = () => {
    const next = !groupByLoc;
    setGroupByLoc(next);
    AsyncStorage.setItem('feeding_day_group_by_location', next ? '1' : '0').catch(() => {});
  };
  const hasLocations = useMemo(() => items.some((i) => !!i.location), [items]);

  // Batch sheet
  const [sheetOpen, setSheetOpen] = useState(false);
  const [outcome, setOutcome] = useState<'fed' | 'refused'>('fed');
  const [foodType, setFoodType] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // Offline outbox: each animal keeps one client_id per outcome for a short
  // while, so pressing Mark fed again (or a retry) can't log a second meal.
  const feedAttempts = useAttemptIds();
  const { pending: pendingLogs } = usePendingLogs();

  const itemsLoaded = useRef(false);
  const fetchStatus = useCallback(async () => {
    try {
      const tz = new Date().getTimezoneOffset();
      const res = await apiClient.get<FeedingStatus[]>(
        `/inverts/feeding-status?tz_offset_minutes=${tz}`
      );
      setItems(res.data ?? []);
      setLoadError('');
      setOfflineMiss(false);
      itemsLoaded.current = true;
      offline.reset();
      markCached(offline, res);
      // Best effort — the picker just starts empty if this fails.
      listLocations()
        .then((rows) => {
          markCached(offline, rows);
          setLocations(rows);
        })
        .catch(() => {});
    } catch (e: any) {
      if (e?.response?.status === 401) return;
      if (isOfflineError(e)) {
        // No copy on this phone: "Not available offline", not an error card.
        setOfflineMiss(true);
        setLoadError('');
        // A list from an earlier load is still showing: keep the bar, with its true age.
        if (itemsLoaded.current) offline.reset({ keptOld: true });
        return;
      }
      setLoadError(e?.response?.data?.detail || e?.message || 'Failed to load animals');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- offline's functions are stable
  }, []);

  // Waiting feedings were sent: reload so the server's due dates come back.
  useRefetchOnOutboxSent(() => fetchStatus());

  useFocusEffect(
    useCallback(() => {
      fetchStatus();
      // Leaving the tab drops the multi-select so an animal fed elsewhere
      // can't be batch-logged again on return.
      return () => setSelected(new Set());
    }, [fetchStatus])
  );

  const counts = useMemo(
    () => ({
      all: items.length,
      overdue: items.filter((i) => i.is_overdue).length,
      never: items.filter((i) => i.days_since_last_feeding === null).length,
    }),
    [items]
  );

  const shown = useMemo(() => {
    if (filter === 'overdue') return items.filter((i) => i.is_overdue);
    if (filter === 'never') return items.filter((i) => i.days_since_last_feeding === null);
    return items;
  }, [items, filter]);

  const shownIds = useMemo(() => shown.map((i) => i.id), [shown]);
  const allShownSelected = shownIds.length > 0 && shownIds.every((id) => selected.has(id));

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllShown = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allShownSelected) {
        shownIds.forEach((id) => next.delete(id));
      } else {
        shownIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  // Cleared on the next fetch; purely informational.
  const [resumedNote, setResumedNote] = useState('');

  const [resumingId, setResumingId] = useState<string | null>(null);

  /** Lift a pause from the list, with a confirmation.
   *
   *  Confirmed rather than instant because a pause encodes a husbandry
   *  judgment — "this one is in premolt, leave it alone" — and an accidental
   *  tap would put the animal straight back into overdue nagging. Cheap to
   *  redo, but the tap is easy to make by accident while scanning a list.
   */
  const confirmResume = (a: FeedingStatus) => {
    Alert.alert(
      `Resume feeding for ${displayName(a)}?`,
      'It will start appearing in overdue checks again.',
      [
        { text: 'Keep paused', style: 'cancel' },
        {
          text: 'Resume',
          onPress: async () => {
            setResumingId(a.id);
            try {
              await apiClient.put(`/inverts/${a.id}`, {
                feeding_paused_reason: null,
                feeding_paused_until: null,
              });
              await fetchStatus();
            } catch (e: any) {
              setLoadError(
                e?.response?.data?.detail || e?.message || 'Could not resume feeding',
              );
            } finally {
              setResumingId(null);
            }
          },
        },
      ],
    );
  };

  /** Tag every selected animal with one location (or clear it). This is the
   *  path that makes locations usable on a big collection: one pass with
   *  multi-select instead of sixty edit forms. */
  const applyLocation = async (location: string | null) => {
    if (selected.size === 0) return;
    setLocBusy(true);
    try {
      const res = await bulkSetLocation(location, { invert_ids: Array.from(selected) });
      setSelected(new Set());
      setResumedNote(
        res.location
          ? `${res.updated} moved to ${res.location}.`
          : `Location cleared on ${res.updated}.`,
      );
      if (res.location && !groupByLoc) {
        // First location ever set — turn grouping on so the tag is visible.
        if (!hasLocations) toggleGroupByLoc();
      }
      await fetchStatus();
    } catch (e: any) {
      setLoadError(e?.response?.data?.detail || e?.message || 'Could not set location');
    } finally {
      setLocBusy(false);
    }
  };

  const submit = async () => {
    if (selected.size === 0 || submitting) return;
    setSubmitting(true);
    const ids = Array.from(selected);
    const keys = ids.map((id) => `${id}|${outcome}`);
    try {
      // Online: the same bulk request as before plus client_ids. Offline: one
      // waiting entry per animal (spec 2026-12-01 section 9 call 1).
      const clientIds: Record<string, string> = {};
      const labels: Record<string, string> = {};
      ids.forEach((id, i) => {
        clientIds[id] = feedAttempts.idFor(keys[i]);
        const row = items.find((a) => a.id === id);
        if (row) labels[id] = displayName(row);
      });
      const out = await queueBulkFeedings(
        {
          invert_ids: ids,
          accepted: outcome === 'fed',
          food_type: foodType.trim() || undefined,
          notes: notes.trim() || undefined,
        },
        { clientIds, labels },
      );
      if (out.queued) {
        setSheetOpen(false);
        setSelected(new Set());
        setFoodType('');
        setNotes('');
        setResumedNote('');
        if (out.queuedIds.length > 0) notifyQueued(out, showReminderToast);
        if (out.notSavedIds.length > 0) {
          Alert.alert(
            'Not saved',
            `${out.notSavedIds.length} of ${ids.length} couldn't be stored on this phone and were not saved. Try again when you're back online.`,
          );
        }
        return;
      }
      const res = { data: out.result };
      const n = res.data?.created_count ?? 0;
      const resumed = res.data?.resumed_ids?.length ?? 0;
      setSheetOpen(false);
      setSelected(new Set());
      setFoodType('');
      setNotes('');
      await fetchStatus();
      setLoadError('');
      // Resuming a pause is a state change the KEEPER made deliberately when
      // they paused, so undoing it silently would be wrong even though the
      // undo is correct. Say it happened; stay quiet on an ordinary feeding.
      setResumedNote(
        resumed > 0
          ? `${resumed} paused ${resumed === 1 ? 'animal' : 'animals'} resumed — they ate.`
          : '',
      );
      // After a keeper's FIRST completed batch, and only then, show what
      // stays free and what premium adds. The server says whether this is
      // that moment; a failed check means no card.
      // Otherwise a completed batch is a success moment for the store review
      // prompt (never both on the same batch).
      if (n > 0) {
        if (await shouldShowPremiumIntro()) setIntroOpen(true);
        else maybeRequestReview('feeding_day');
      }
    } catch (e: any) {
      setLoadError(e?.response?.data?.detail || e?.message || 'Failed to log feeding');
    } finally {
      keys.forEach((k) => feedAttempts.settle(k));
      setSubmitting(false);
    }
  };

  const renderAnimal = (a: FeedingStatus) => {
          const isSel = selected.has(a.id);
          const pill = statusPill(a);
          // A feeding waiting to send: tagged; an accepted one hides the due pill.
          const pendingTag = pendingFeedingTag(a.id, pendingLogs);
          return (
            <TouchableOpacity
              key={a.id}
              onPress={() => toggle(a.id)}
              activeOpacity={0.7}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: isSel }}
              accessibilityLabel={`${displayName(a)}, ${pendingTag?.fed ? pendingTag.label : pill.label}`}
              style={[
                styles.row,
                {
                  backgroundColor: colors.surface,
                  borderColor: isSel ? colors.primary : colors.border,
                  borderRadius: layout.radius.md,
                },
              ]}
            >
              <MaterialCommunityIcons
                name={isSel ? 'checkbox-marked' : 'checkbox-blank-outline'}
                size={24}
                color={isSel ? colors.primary : colors.textTertiary}
              />
              {a.photo_url ? (
                <Image source={{ uri: a.photo_url }} style={styles.thumb} />
              ) : (
                <View style={[styles.thumbPlaceholder, { backgroundColor: colors.background }]}>
                  <Text style={styles.thumbEmoji}>{taxonEmoji(a.taxon)}</Text>
                </View>
              )}
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[styles.rowName, { color: colors.textPrimary }]} numberOfLines={1}>
                  {displayName(a)}
                </Text>
                {a.scientific_name ? (
                  <Text style={[styles.rowSci, { color: colors.textTertiary }]} numberOfLines={1}>
                    {a.scientific_name}
                  </Text>
                ) : null}
                {(() => {
                  const stageLabel = a.life_stage ? lifeStageLabel(a.taxon, a.life_stage) : null;
                  // "every ~7d" is a claim about this species. Only make it
                  // when the number came from a care sheet — otherwise label
                  // it a default so our guess doesn't read as guidance.
                  const cadence = a.interval_days
                    ? a.interval_source === 'species'
                      ? `every ~${a.interval_days}d`
                      : `~${a.interval_days}d (default)`
                    : isGrazer(a.taxon)
                      ? 'grazer'
                      : null;
                  const meta = [stageLabel, cadence].filter(Boolean).join(' · ');
                  return meta ? (
                    <Text style={[styles.rowMeta, { color: colors.textTertiary }]} numberOfLines={1}>
                      {meta}
                    </Text>
                  ) : null;
                })()}
                {pendingTag ? (
                  <Text style={[styles.rowMeta, { color: colors.textSecondary }]} numberOfLines={1}>
                    {pendingTag.label}
                  </Text>
                ) : null}
              </View>
              {/* The Paused pill is tappable — Feeding Day is where a keeper
                  notices a pause is stale ("this one's been paused since
                  April"), and until now the only way to lift it was to leave,
                  find the animal, and open its detail screen. That distance is
                  why pauses outlive their reason. */}
              {a.is_feeding_paused ? (
                <TouchableOpacity
                  onPress={() => confirmResume(a)}
                  disabled={resumingId === a.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${displayName(a)} is paused. Tap to resume feeding.`}
                  style={[styles.pill, { backgroundColor: `${pill.color}22` }]}
                >
                  <Text style={[styles.pillText, { color: pill.color }]}>
                    {resumingId === a.id ? 'Resuming…' : 'Paused ✕'}
                  </Text>
                </TouchableOpacity>
              ) : pendingTag?.fed ? null : (
                <View style={[styles.pill, { backgroundColor: `${pill.color}22` }]}>
                  <Text style={[styles.pillText, { color: pill.color }]}>{pill.label}</Text>
                </View>
              )}
            </TouchableOpacity>
          );
  };

  const statusPill = (a: FeedingStatus) => {
    if (a.is_feeding_paused) return { label: 'Paused', color: STATUS.paused };
    // The automatic post-molt wait looks like a pause (same colour), never overdue.
    const afterMolt = pauseLabel(a.post_molt_pause_until ?? null);
    if (afterMolt) return { label: afterMolt, color: STATUS.paused };
    // No logged feeding: the Day-one labels first, the old "Never fed" otherwise.
    const noMeal = feedingStatusText(a);
    if (noMeal) {
      return {
        label: noMeal,
        color: a.is_overdue && !a.needs_first_feeding ? STATUS.overdue : colors.textTertiary,
      };
    }
    if (a.days_since_last_feeding === null) return { label: 'Never fed', color: STATUS.overdue };
    if (a.is_overdue) return { label: `${a.days_since_last_feeding}d ago`, color: STATUS.overdue };
    return { label: `${a.days_since_last_feeding}d ago`, color: colors.textTertiary };
  };

  const FILTERS: { key: FilterKey; label: string }[] = [
    { key: 'all', label: `All (${counts.all})` },
    { key: 'overdue', label: `Overdue (${counts.overdue})` },
    { key: 'never', label: `Never fed (${counts.never})` },
  ];

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <AppHeader
        title="Feeding Day"
        subtitle="Log feeding for many at once"
        rightAction={
          <TouchableOpacity
            onPress={() => router.push('/care-sheet' as never)}
            accessibilityRole="button"
            accessibilityLabel="Care sheet for a sitter"
            style={{ padding: 4 }}
          >
            <MaterialCommunityIcons name="printer-outline" size={24} color={iconColor} />
          </TouchableOpacity>
        }
      />

      <OfflineBar since={offline.offlineSince} />

      {/* Filter chips */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.chipsRow}
        contentContainerStyle={styles.chipsInner}
      >
        {FILTERS.map((f) => {
          const active = filter === f.key;
          return (
            <TouchableOpacity
              key={f.key}
              onPress={() => setFilter(f.key)}
              accessibilityState={{ selected: active }}
              style={[
                styles.chip,
                {
                  backgroundColor: active ? colors.primary : colors.surface,
                  borderColor: active ? colors.primary : colors.border,
                  borderRadius: layout.radius.lg,
                },
              ]}
            >
              <Text style={[styles.chipText, { color: active ? '#fff' : colors.textSecondary }]}>
                {f.label}
              </Text>
            </TouchableOpacity>
          );
        })}
        {hasLocations && (
          <TouchableOpacity
            onPress={toggleGroupByLoc}
            accessibilityRole="switch"
            accessibilityState={{ checked: groupByLoc }}
            accessibilityLabel="Group by location"
            style={[
              styles.chip,
              styles.chipIcon,
              {
                backgroundColor: groupByLoc ? colors.primary : colors.surface,
                borderColor: groupByLoc ? colors.primary : colors.border,
                borderRadius: layout.radius.lg,
              },
            ]}
          >
            <MaterialCommunityIcons
              name="map-marker-outline"
              size={15}
              color={groupByLoc ? '#fff' : colors.textSecondary}
            />
            <Text style={[styles.chipText, { color: groupByLoc ? '#fff' : colors.textSecondary }]}>
              By location
            </Text>
          </TouchableOpacity>
        )}
      </ScrollView>

      {/* Select all shown */}
      {!loading && shown.length > 0 && (
        <TouchableOpacity onPress={toggleAllShown} style={styles.selectAllRow} accessibilityRole="button">
          <MaterialCommunityIcons
            name={allShownSelected ? 'checkbox-marked' : 'checkbox-blank-outline'}
            size={22}
            color={allShownSelected ? colors.primary : colors.textTertiary}
          />
          <Text style={[styles.selectAllText, { color: colors.textSecondary }]}>
            {allShownSelected ? 'Deselect all' : 'Select all shown'}
            {selected.size > 0 ? `  ·  ${selected.size} selected` : ''}
          </Text>
        </TouchableOpacity>
      )}

      <ScrollView
        style={styles.content}
        contentContainerStyle={[styles.contentInner, offlineMiss && !loading && items.length === 0 && { flexGrow: 1 }]}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); fetchStatus(); }} tintColor={colors.primary} />
        }
      >
        {loading && (
          <View style={styles.loadingWrap}>
            <ActivityIndicator color={colors.primary} />
          </View>
        )}

        {loadError !== '' && !loading && (
          <View style={[styles.errorCard, { backgroundColor: 'rgba(239, 68, 68, 0.12)', borderColor: colors.error ?? '#ef4444' }]}>
            <Text style={[styles.errorText, { color: colors.error ?? '#b91c1c' }]}>{loadError}</Text>
            <TouchableOpacity onPress={() => { setLoading(true); setLoadError(''); fetchStatus(); }}>
              <Text style={[styles.retryText, { color: colors.error ?? '#b91c1c' }]}>Retry</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* An accepted feeding resumes a paused animal server-side. Announce it
            rather than letting the Paused pill quietly vanish — the keeper set
            that pause on purpose and deserves to know it's been lifted. */}
        {resumedNote !== '' && (
          <View
            style={[
              styles.errorCard,
              { backgroundColor: 'rgba(34, 197, 94, 0.12)', borderColor: colors.success ?? '#22c55e' },
            ]}
            accessibilityLiveRegion="polite"
          >
            <Text style={[styles.errorText, { color: colors.success ?? '#15803d' }]}>
              {resumedNote}
            </Text>
            <TouchableOpacity onPress={() => setResumedNote('')} accessibilityLabel="Dismiss">
              <Text style={[styles.retryText, { color: colors.success ?? '#15803d' }]}>Got it</Text>
            </TouchableOpacity>
          </View>
        )}

        {offlineMiss && !loading && items.length === 0 && (
          <NotAvailableOffline onRetry={() => { setLoading(true); fetchStatus(); }} />
        )}

        {!loading && !loadError && !(offlineMiss && items.length === 0) && shown.length === 0 && (
          <View style={styles.emptyWrap}>
            <Text style={styles.emptyEmoji}>🍽️</Text>
            <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>Nothing here</Text>
            <Text style={[styles.emptySub, { color: colors.textSecondary }]}>
              {filter === 'all' ? 'Add animals to your collection to feed them here.' : 'No animals match this filter.'}
            </Text>
          </View>
        )}

        {!loading && !groupByLoc && shown.map(renderAnimal)}

        {!loading && groupByLoc && groupByLocation<FeedingStatus>(shown, (a) => a.location).map((g) => (
          <View key={g.key}>
            <View style={styles.groupHeader}>
              <MaterialCommunityIcons
                name={g.key === '__unassigned__' ? 'map-marker-off-outline' : 'map-marker-outline'}
                size={16}
                color={colors.textTertiary}
              />
              <Text style={[styles.groupTitle, { color: colors.textSecondary }]}>{g.label}</Text>
              <Text style={[styles.groupCount, { color: colors.textTertiary }]}>{g.rows.length}</Text>
            </View>
            {g.rows.map(renderAnimal)}
          </View>
        ))}

        <View style={{ height: 120 }} />
      </ScrollView>

      {/* Action bar */}
      {selected.size > 0 && (
        <View style={[styles.actionBar, { backgroundColor: colors.surface, borderTopColor: colors.border, paddingBottom: 16 }]}>
          <TouchableOpacity
            onPress={() => setLocSheetOpen(true)}
            disabled={locBusy}
            accessibilityRole="button"
            accessibilityLabel={`Set location for ${selected.size} selected`}
            style={[
              styles.locBtn,
              { borderColor: colors.border, backgroundColor: colors.background, borderRadius: layout.radius.lg },
            ]}
          >
            <MaterialCommunityIcons name="map-marker-plus-outline" size={22} color={locBusy ? colors.textTertiary : colors.textPrimary} />
          </TouchableOpacity>
          <PrimaryButton
            onPress={() => setSheetOpen(true)}
            style={styles.actionBtn}
            outerStyle={{ borderRadius: layout.radius.lg, flex: 1 }}
          >
            <Text style={styles.actionBtnText}>Log feeding for {selected.size}</Text>
          </PrimaryButton>
        </View>
      )}

      <PremiumIntroCard visible={introOpen} onClose={() => setIntroOpen(false)} />

      <LocationSheet
        visible={locSheetOpen}
        title={`Set location for ${selected.size}`}
        locations={locations}
        confirmLabel="Apply"
        onClose={() => setLocSheetOpen(false)}
        onPick={applyLocation}
      />

      {/* Batch sheet */}
      <Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={() => !submitting && setSheetOpen(false)}>
        <KeyboardAvoidingView style={styles.modalWrap} behavior={'padding'}>
          <View style={[styles.sheet, { backgroundColor: colors.surface, borderColor: colors.border, borderTopLeftRadius: layout.radius.lg, borderTopRightRadius: layout.radius.lg, paddingBottom: insets.bottom + 20 }]}>
            <View style={styles.sheetHandleWrap}>
              <View style={[styles.sheetHandle, { backgroundColor: colors.border }]} />
            </View>
            <Text style={[styles.sheetTitle, { color: colors.textPrimary }]}>
              {selected.size} {selected.size === 1 ? 'animal' : 'animals'}
            </Text>

            {/* Outcome toggle */}
            <View style={styles.outcomeRow}>
              {(['fed', 'refused'] as const).map((o) => {
                const active = outcome === o;
                return (
                  <TouchableOpacity
                    key={o}
                    onPress={() => setOutcome(o)}
                    style={[
                      styles.outcomeBtn,
                      {
                        backgroundColor: active ? colors.primary : colors.background,
                        borderColor: active ? colors.primary : colors.border,
                        borderRadius: layout.radius.md,
                      },
                    ]}
                  >
                    <Text style={[styles.outcomeText, { color: active ? '#fff' : colors.textSecondary }]}>
                      {o === 'fed' ? 'Fed' : 'Refused'}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {/* Food type */}
            <Text style={[styles.fieldLabel, { color: colors.textSecondary }]}>Food type (optional)</Text>
            <TextInput
              value={foodType}
              onChangeText={setFoodType}
              placeholder="e.g. Crickets"
              placeholderTextColor={colors.textTertiary}
              style={[styles.input, { backgroundColor: colors.background, borderColor: colors.border, color: colors.textPrimary, borderRadius: layout.radius.sm }]}
            />
            <View style={styles.foodChips}>
              {FOOD_CHIPS.map((f) => (
                <TouchableOpacity
                  key={f}
                  onPress={() => setFoodType(f)}
                  style={[styles.foodChip, { borderColor: colors.border, borderRadius: layout.radius.lg }]}
                >
                  <Text style={[styles.foodChipText, { color: colors.textSecondary }]}>{f}</Text>
                </TouchableOpacity>
              ))}
            </View>

            {/* Note */}
            <Text style={[styles.fieldLabel, { color: colors.textSecondary }]}>Note (optional)</Text>
            <TextInput
              value={notes}
              onChangeText={setNotes}
              placeholder="Applies to all selected"
              placeholderTextColor={colors.textTertiary}
              multiline
              style={[styles.input, styles.textarea, { backgroundColor: colors.background, borderColor: colors.border, color: colors.textPrimary, borderRadius: layout.radius.sm }]}
            />

            <View style={styles.sheetActions}>
              <TouchableOpacity
                onPress={() => setSheetOpen(false)}
                disabled={submitting}
                style={[styles.ghostBtn, { borderColor: colors.border, borderRadius: layout.radius.md }]}
              >
                <Text style={{ color: colors.textPrimary, fontWeight: '600' }}>Cancel</Text>
              </TouchableOpacity>
              <PrimaryButton
                onPress={submit}
                disabled={submitting}
                style={styles.confirmBtn}
                outerStyle={{ borderRadius: layout.radius.md, flex: 1 }}
              >
                <Text style={styles.actionBtnText}>
                  {submitting ? 'Saving…' : outcome === 'fed' ? `Mark ${selected.size} fed` : `Mark ${selected.size} refused`}
                </Text>
              </PrimaryButton>
            </View>
            <View style={{ height: 8 }} />
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { flex: 1 },
  contentInner: { padding: 16, paddingTop: 4 },
  chipsRow: { flexGrow: 0, paddingVertical: 12 },
  chipsInner: { paddingHorizontal: 16, gap: 8 },
  chip: { borderWidth: 1, paddingHorizontal: 14, paddingVertical: 7 },
  chipText: { fontSize: 13, fontWeight: '600' },
  selectAllRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingBottom: 8 },
  selectAllText: { fontSize: 13, fontWeight: '600' },
  loadingWrap: { paddingVertical: 48, alignItems: 'center' },
  errorCard: { padding: 14, borderWidth: 1, borderRadius: 12, marginBottom: 12, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
  errorText: { flex: 1, fontSize: 14 },
  retryText: { fontSize: 14, fontWeight: '600', textDecorationLine: 'underline' },
  emptyWrap: { alignItems: 'center', paddingVertical: 56, paddingHorizontal: 16 },
  emptyEmoji: { fontSize: 52, marginBottom: 12 },
  emptyTitle: { fontSize: 18, fontWeight: '700', marginBottom: 6 },
  emptySub: { fontSize: 14, textAlign: 'center', lineHeight: 20, maxWidth: 300 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1, padding: 12, marginBottom: 10 },
  thumb: { width: 42, height: 42, borderRadius: 8 },
  thumbPlaceholder: { width: 42, height: 42, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  thumbEmoji: { fontSize: 22 },
  rowName: { fontSize: 15, fontWeight: '600' },
  rowSci: { fontSize: 12, fontStyle: 'italic', marginTop: 2 },
  rowMeta: { fontSize: 11, marginTop: 2 },
  pill: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 10 },
  pillText: { fontSize: 11, fontWeight: '700' },
  actionBar: { position: 'absolute', left: 0, right: 0, bottom: 0, flexDirection: 'row', padding: 16, borderTopWidth: 1 },
  locBtn: { width: 52, alignItems: 'center', justifyContent: 'center', borderWidth: 1, marginRight: 10 },
  chipIcon: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  groupHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4, paddingTop: 10, paddingBottom: 6 },
  groupTitle: { flex: 1, ...TYPE.label, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.5 },
  groupCount: { ...TYPE.label, fontVariant: ['tabular-nums'] },
  actionBtn: { paddingVertical: 14 },
  actionBtnText: { color: '#fff', fontSize: 15, fontWeight: '700', textAlign: 'center' },
  modalWrap: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.5)' },
  sheet: { borderWidth: 1, padding: 20, paddingBottom: 28 },
  sheetHandleWrap: { alignItems: 'center', marginBottom: 8 },
  sheetHandle: { width: 40, height: 4, borderRadius: 2 },
  sheetTitle: { fontSize: 18, fontWeight: '700', marginBottom: 14 },
  outcomeRow: { flexDirection: 'row', gap: 10, marginBottom: 16 },
  outcomeBtn: { flex: 1, borderWidth: 1, paddingVertical: 12, alignItems: 'center' },
  outcomeText: { fontSize: 15, fontWeight: '700' },
  fieldLabel: { fontSize: 13, fontWeight: '600', marginBottom: 6 },
  input: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  textarea: { minHeight: 64, textAlignVertical: 'top', paddingTop: 10 },
  foodChips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8, marginBottom: 16 },
  foodChip: { borderWidth: 1, paddingHorizontal: 12, paddingVertical: 6 },
  foodChipText: { fontSize: 13, fontWeight: '600' },
  sheetActions: { flexDirection: 'row', gap: 10, marginTop: 4 },
  ghostBtn: { borderWidth: 1, paddingVertical: 12, paddingHorizontal: 18, alignItems: 'center', justifyContent: 'center' },
  confirmBtn: { paddingVertical: 12 },
});
