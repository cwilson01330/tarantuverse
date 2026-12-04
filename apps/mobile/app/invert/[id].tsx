/**
 * Generic invert detail screen — ADR-007.
 *
 * One screen for every non-tarantula taxon. Resolves taxon from the fetched
 * record and reads the registry for glyph / size label. Logs route through
 * the generic /invert/* log screens. Safe-area inset on the hero actions
 * (Android status-bar fix).
 */
import React, { useCallback, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, Image, Linking, ScrollView, Share, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { markCached, useScreenOffline } from '../../src/lib/offline/state';
import { isOfflineError } from '../../src/lib/offline/detect';
import { OfflineBar } from '../../src/components/OfflineBar';
import { NotAvailableOffline } from '../../src/components/NotAvailableOffline';
import { NotSavedError, notifyQueued } from '../../src/lib/offline/logs';
import { useAttemptIds } from '../../src/lib/offline/attempts';
import { usePendingLogs } from '../../src/lib/offline/usePendingLogs';
import {
  FED_WAITING, QUEUED_TOAST, isFedWhilePending, waitingRowsFor,
} from '../../src/lib/offline/pending';
import { useRefetchOnOutboxSent } from '../../src/lib/offline/useOutboxSent';
import { showReminderToast } from '../../src/components/ReminderToast';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '../../src/contexts/ThemeContext';
import { withErrorBoundary } from '../../src/components/ErrorBoundary';
import { getImageUrl } from '../../src/utils/image-url';
import {
  INVERT_TAXA, deleteInvert, getInvert, invertDisplayName,
  listInvertFeedings, listInvertMolts, listInvertPhotos, listInvertSubstrateChanges,
  deleteInvertFeeding, deleteInvertMolt, deleteInvertSubstrateChange,
  setInvertMainPhoto, deleteInvertPhoto, setPhotoTakenAt, getInvertGrowth, listInvertPairings,
  reviveInvert, listInvertEvents, deleteAnimalEvent, ANIMAL_EVENT_LABELS,
  type AnimalEvent,
  createInvertTransfer, createInvertFeeding, getInvertFeedingStats,
  type InvertFeedingStats,
  type Invert, type InvertFeedingLog, type InvertMoltLog, type InvertPhoto, type InvertSubstrateChange,
  type InvertGrowthAnalytics, type InvertPairing,
  listInvertCareLogs, deleteInvertCareLog, CARE_LOG_LABELS,
  type InvertCareLog,
  getInvertSpecies,
  foodVocabularyFor,
} from '../../src/lib/inverts';
import { SectionCard, InfoRow as UIInfoRow, InfoGrid, type InfoGridItem } from '../../src/components/ui';
import { SPACING, TYPE } from '../../src/theme/tokens';
import {
  taxonHasModule, growthLengthLabel, clutchSectionLabel, offspringNoun, taxonLaysClutch, showGrowthChart, lastMoltAgo,
  tracksInstars, formatStage, stageSummary, elapsedSince, adultStageHint, countsPrey,
} from '../../src/lib/taxon-modules';
import GrowthChart from '../../src/components/GrowthChart';
import { MoltNote } from '../../src/components/MoltNote';
import PremoltPredictionCard from '../../src/components/PremoltPredictionCard';
import { matureBadge, matureMaleNote, preyLabel } from '../../src/lib/everyday-logging';
import { maturedAtFromMolts } from '../../src/lib/everyday-logging-ui';
import PhotoViewer from '../../src/components/PhotoViewer';
import PhotoTimeline from '../../src/components/PhotoTimeline';
import CostOfKeepingCard from '../../src/components/CostOfKeepingCard';
import { EggSacsCard } from '../../src/components/EggSacsCard';
import type { EggSac, Parentage } from '../../src/lib/egg-sacs';
import { listInvertEggSacs } from '../../src/lib/egg-sacs-api';
import QRSheet from '../../src/components/QRSheet';
import { PauseFeedingSheet } from '../../src/components/PauseFeedingSheet';
import { FeedingCadenceSheet } from '../../src/components/FeedingCadenceSheet';
import { SpeciesLinkBanner } from '../../src/components/SpeciesLinkBanner';
import { getErrorMessage } from '../../src/utils/errors';
import { MarkDiedSheet } from '../../src/components/MarkDiedSheet';
import {
  OverflowMenuSheet,
  type OverflowMenuRow,
} from '../../src/components/OverflowMenuSheet';
import { COPY as LIFECYCLE_COPY, historicalRecordLine, pronounsFor, tenureLabel } from '../../src/lib/lifecycle-copy';
import { parseLocalDate } from '../../src/utils/date';
import { clearMarkDied, hasMarkDied } from '../../src/lib/pending-intent';
import { useAuth } from '../../src/contexts/AuthContext';
import { formatLengthMm, formatTempRange, stripUnit } from '../../src/lib/units';
import { feedingStatusText } from '../../src/lib/first-feeding';
import { pauseLabel } from '../../src/lib/post-molt';
import { NOTE_CLAMP_LINES, isLongSubtitle, logSubtitle } from '../../src/lib/log-notes';
import { ROLE_HELP, ROLE_LABEL, attribution, can, canChangeEntry, useCollectionRole } from '../../src/lib/co-keepers';

function InvertDetailScreen() {
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { colors, layout } = useTheme();
  const insets = useSafeAreaInsets();

  const [invert, setInvert] = useState<Invert | null>(null);
  const [feedings, setFeedings] = useState<InvertFeedingLog[]>([]);
  const [molts, setMolts] = useState<InvertMoltLog[]>([]);
  const [substrate, setSubstrate] = useState<InvertSubstrateChange[]>([]);
  const [careLogs, setCareLogs] = useState<InvertCareLog[]>([]);
  const [photos, setPhotos] = useState<InvertPhoto[]>([]);
  const [events, setEvents] = useState<AnimalEvent[]>([]);
  const [growth, setGrowth] = useState<InvertGrowthAnalytics | null>(null);
  // Care sheet's sourced "molts to adult" (typical_instars_to_maturity), for the Stages card.
  const [moltsToAdult, setMoltsToAdult] = useState<number | null>(null);
  // Linked species' family, from the same species read (jumping-spider male sentence).
  const [speciesFamily, setSpeciesFamily] = useState<string | null>(null);
  const [pairings, setPairings] = useState<InvertPairing[]>([]);
  // Egg sacs (null = not loaded / not applicable). Loaded with the focus
  // reload only; the sac screen refreshes its own list.
  const [eggSacs, setEggSacs] = useState<EggSac[] | null>(null);
  // Only ever set from a GET: PUT / died / change-taxon responses carry
  // parentage: null and must not wipe a known value.
  const [parentage, setParentage] = useState<Parentage | null>(null);
  const [transferring, setTransferring] = useState(false);
  const [loading, setLoading] = useState(true);
  // Bumped when fetchAll finishes; the cost card refetches on it (not on focus).
  const [costKey, setCostKey] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // Offline mode: bar while anything shown came from the phone's copy;
  // `offlineMiss` = the animal itself failed offline and isn't on this phone.
  const offline = useScreenOffline();
  // Offline outbox: this animal's feedings waiting to send (spec 2026-12-01 s4).
  const { pending: pendingLogs } = usePendingLogs(id);
  const feedAttempts = useAttemptIds();
  const [offlineMiss, setOfflineMiss] = useState(false);
  const loadedOnce = useRef(false);
  /** Slices that failed to load on the last fetch (empty = all good). */
  const [partialFailure, setPartialFailure] = useState<string[]>([]);
  // Lets the hero's photo-count chip jump to the gallery section.
  const scrollRef = useRef<ScrollView | null>(null);
  const photosY = useRef<number | null>(null);
  // Timeline filter + paging replace three `showAll…` toggles and three
  // independent hard caps.
  const [timelineFilter, setTimelineFilter] = useState<'all' | TimelineKind>('all');
  const [timelineLimit, setTimelineLimit] = useState(12);
  const [feedingStats, setFeedingStats] = useState<InvertFeedingStats | null>(null);
  const [markingFed, setMarkingFed] = useState(false);
  const [pauseOpen, setPauseOpen] = useState(false);
  const [cadenceOpen, setCadenceOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [diedOpen, setDiedOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [reviving, setReviving] = useState(false);
  // Which reference rows are open. All collapsed by default — see CollapsibleRow.
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  const toggleRow = (key: string) =>
    setOpenRows((prev) => ({ ...prev, [key]: !prev[key] }));
  // Fullscreen gallery. Tapping a thumbnail used to do nothing on this screen —
  // only long-press (set hero / delete) was wired.
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  // Photo timeline — read-only, so it opens for died/transferred animals too.
  const [timelineOpen, setTimelineOpen] = useState(false);

  // Co-keepers (rung 3): what the viewer may do here. Hides controls that
  // would fail — the API checks every request. Nothing write-shaped shows
  // until the role resolves.
  const { user, units } = useAuth();
  const { role, ownerName } = useCollectionRole(user?.id, invert?.user_id);
  const isOwner = role === 'owner';
  // A died or transferred animal is a historical record (ADR-015 §14.3):
  // readable, closed to new logs — the API answers 409 for both
  // (utils/closed_animals). canKeep stays so Undo / Edit details remain.
  const canLog = can(role, 'logger') && !invert?.died_at && !invert?.transferred_out_at;
  const canKeep = can(role, 'keeper');
  const mayChange = (e: { logged_by_user_id?: string | null }) => canChangeEntry(role, user?.id, e);

  const handleTransfer = useCallback(async () => {
    if (!id || transferring) return;
    // Confirm intent first — generating a claim link is the start of handing
    // the animal off. (Claiming itself happens on the web claim page by design.)
    Alert.alert(
      'Transfer this animal?',
      'Generate a one-time claim link to hand this animal to its new keeper. The buyer adds it to their collection — pre-loaded with species, provenance, and photos. We never process the sale.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Generate link',
          onPress: async () => {
            try {
              setTransferring(true);
              const res = await createInvertTransfer(id, { include_photos: true });
              await Share.share({
                message: `I'm sending you my ${invertDisplayName(invert!)} on Tarantuverse — claim it here: ${res.claim_url}`,
              });
            } catch (err) {
              Alert.alert('Could not create transfer', getErrorMessage(err));
            } finally {
              setTransferring(false);
            }
          },
        },
      ],
    );
  }, [id, invert, transferring]);

  const fetchAll = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    setOfflineMiss(false);
    try {
      const i = await getInvert(id);
      setInvert(i);
      setParentage(((i as unknown as { parentage?: Parentage | null }).parentage) ?? null);
      // Each slice still degrades on its own so one bad endpoint doesn't blank
      // the screen — but a failure is RECORDED, not swallowed. `.catch(() => [])`
      // on its own made a failed load indistinguishable from "nothing logged"
      // (design handoff §14.8: three states — loading, empty, error).
      const failed: string[] = [];
      const soft = <T,>(p: Promise<T>, fallback: T, what: string): Promise<T> =>
        p.catch(() => { failed.push(what); return fallback; });
      const [f, m, sub, p, g, pr, fs, ev, care, sacs] = await Promise.all([
        soft(listInvertFeedings(i.taxon, id), [] as InvertFeedingLog[], 'feedings'),
        soft(listInvertMolts(i.taxon, id), [] as InvertMoltLog[], 'molts'),
        soft(listInvertSubstrateChanges(i.taxon, id), [] as InvertSubstrateChange[], 'substrate changes'),
        soft(listInvertPhotos(i.taxon, id), [] as InvertPhoto[], 'photos'),
        // Growth module is registry-gated (ADR-008) — only fetch where enabled
        taxonHasModule(i.taxon, 'growth')
          ? soft(getInvertGrowth(id), null, 'growth')
          : Promise.resolve(null),
        // Breeding module is registry-gated (ADR-021 Phase D)
        taxonHasModule(i.taxon, 'breeding')
          ? soft(listInvertPairings(id), [] as InvertPairing[], 'pairings')
          : Promise.resolve([] as InvertPairing[]),
        // Registry-gated: detritivores/omnivores have no feeding cadence, so
        // a "next feeding" verdict would be fabricated for them.
        taxonHasModule(i.taxon, 'feedingStats')
          ? soft(getInvertFeedingStats(id), null, 'feeding status')
          : Promise.resolve(null),
        soft(listInvertEvents(id), [] as AnimalEvent[], 'events'),
        // Not registry-gated. Every taxon on this screen needs water in some
        // form, even the ones that never touch a dish — those get misted.
        soft(listInvertCareLogs(id), [] as InvertCareLog[], 'water logs'),
        // Keepers only (viewers get 403): a failure just hides the card.
        taxonHasModule(i.taxon, 'eggSacs') && i.sex !== 'male'
          ? listInvertEggSacs(id).catch(() => null)
          : Promise.resolve(null),
      ]);
      offline.reset();
      loadedOnce.current = true;
      markCached(offline, i, f, m, sub, p, g, pr, fs, ev, care, sacs);
      setEggSacs(sacs);
      // Optional hint only, so a failure here isn't reported as missing data.
      if (tracksInstars(i.taxon) && i.species_id) {
        getInvertSpecies(i.species_id)
          .then((sp) => { markCached(offline, sp); setMoltsToAdult(sp.typical_instars_to_maturity ?? null); setSpeciesFamily(sp.family ?? null); })
          .catch(() => { setMoltsToAdult(null); setSpeciesFamily(null); });
      } else {
        setMoltsToAdult(null);
        setSpeciesFamily(null);
      }
      setPartialFailure(failed);
      setFeedings(f); setMolts(m); setSubstrate(sub); setPhotos(p); setGrowth(g); setPairings(pr);
      setEvents(ev);
      setCareLogs(care);
      setFeedingStats(fs);
    } catch (err) {
      // Offline and never opened on this phone: "Not available offline".
      if (isOfflineError(err)) {
        setOfflineMiss(true);
        // This animal is already on screen from an earlier load: keep the bar, with its true age.
        if (loadedOnce.current) offline.reset({ keptOld: true });
      } else setError(err instanceof Error ? err.message : "Couldn't load this animal.");
    } finally {
      // Before setLoading(false): the cost card is unmounted while `loading`
      // is true, so it mounts once with the new key and fetches once per reload.
      setCostKey((k) => k + 1);
      setLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- offline's functions are stable
  }, [id]);

  useFocusEffect(useCallback(() => { fetchAll(); }, [fetchAll]));
  // Waiting entries were sent: reload, so the verdict and premolt come from the server.
  useRefetchOnOutboxSent(() => fetchAll());

  // Refresh only what an in-place action changed (2026-10-20). A quick "Fed"
  // used to rerun fetchAll: all ~11 requests again, plus the full-screen
  // spinner. Render logs showed it as every detail visit "loading twice".
  // Focus still reloads everything (another screen may have changed anything);
  // this is for actions taken ON this screen. A failed slice falls back to a
  // full reload so nothing is left stale. Premolt reads feedings + molts, so
  // its card is remounted (it fetches on mount) when either changes.
  const [premoltKey, setPremoltKey] = useState(0);
  const refreshSlices = useCallback(async (slices: DetailSlice[]) => {
    if (!id || !invert) { await fetchAll(); return; }
    const taxon = invert.taxon;
    const want = new Set(slices);
    const jobs: Promise<unknown>[] = [];
    // Set the state and hand the value on, so the offline bar can see it.
    const keep = <T,>(set: (v: T) => void) => (v: T) => { set(v); return v; };
    if (want.has('invert')) jobs.push(getInvert(id).then(keep(setInvert)));
    if (want.has('feedings')) jobs.push(listInvertFeedings(taxon, id).then(keep(setFeedings)));
    if (want.has('feedingStats') && taxonHasModule(taxon, 'feedingStats')) jobs.push(getInvertFeedingStats(id).then(keep(setFeedingStats)));
    if (want.has('molts')) jobs.push(listInvertMolts(taxon, id).then(keep(setMolts)));
    if (want.has('growth') && taxonHasModule(taxon, 'growth')) jobs.push(getInvertGrowth(id).then(keep(setGrowth)));
    if (want.has('substrate')) jobs.push(listInvertSubstrateChanges(taxon, id).then(keep(setSubstrate)));
    if (want.has('photos')) jobs.push(listInvertPhotos(taxon, id).then(keep(setPhotos)));
    if (want.has('events')) jobs.push(listInvertEvents(id).then(keep(setEvents)));
    if (want.has('care')) jobs.push(listInvertCareLogs(id).then(keep(setCareLogs)));
    const results = await Promise.allSettled(jobs);
    markCached(offline, ...results.map((r) => (r.status === 'fulfilled' ? r.value : null)));
    if (results.some((r) => r.status === 'rejected')) { await fetchAll(); return; }
    if (want.has('feedings') || want.has('molts')) setPremoltKey((k) => k + 1);
  }, [id, invert, fetchAll]);

  // Arriving from a molt logged as fatal whose keeper chose "Mark as died"
  // (handoff §14.9). Waits for the animal AND the viewer's role before acting
  // — consuming the note while either is still loading would drop it. The
  // sheet itself is still the confirm.
  useFocusEffect(useCallback(() => {
    if (!invert || role === null || !hasMarkDied(id)) return;
    clearMarkDied();
    if (canKeep && !invert.died_at) setDiedOpen(true);
  }, [id, canKeep, invert, role]));

  /** Undo a mark-as-died.
   *
   *  Confirmed, but gently — this is a correction, not a destructive act. It
   *  can push a free-tier keeper back over the cap and we allow it anyway:
   *  refusing to let someone fix a mistake because of a billing limit would be
   *  indefensible.
   */
  const handleRevive = () => {
    if (!invert) return;
    Alert.alert(
      `Restore ${invertDisplayName(invert)} to your collection?`,
      'They’ll count toward your plan again and reappear in your reminders.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Restore',
          onPress: async () => {
            setReviving(true);
            try {
              await reviveInvert(String(id));
              await fetchAll();
            } catch (e) {
              Alert.alert('Could not restore', getErrorMessage(e));
            } finally {
              setReviving(false);
            }
          },
        },
      ],
    );
  };

  const handleDelete = () => {
    if (!invert) return;
    Alert.alert('Delete?', `This permanently removes ${invertDisplayName(invert)} and all its logs and photos. This cannot be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => {
        try { await deleteInvert(id!); router.back(); }
        catch (err) { Alert.alert('Error', err instanceof Error ? err.message : 'Could not delete.'); }
      } },
    ]);
  };

  // ── Inline log management (ADR-008) ──────────────────────────────────────
  // Delete confirms then refetches; edit routes to the matching add-* screen
  // in edit mode (logId + prefilled values via params).
  /** Edit/delete menu for one timeline entry. Shared by tap and long-press so
   *  both gestures do the same thing rather than one silently doing nothing. */
  const openTimelineActions = (e: {
    title: string;
    at: string;
    onEdit: () => void;
    onDelete: () => void;
  }) => {
    Alert.alert(e.title, fmtDate(e.at), [
      { text: 'Edit', onPress: e.onEdit },
      { text: 'Delete', style: 'destructive', onPress: e.onDelete },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const confirmDeleteLog = (label: string, run: () => Promise<void>, slices: DetailSlice[]) => {
    Alert.alert('Delete this log?', `This removes the ${label} entry. This cannot be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete', style: 'destructive', onPress: async () => {
        try { await run(); await refreshSlices(slices); }
        catch (err) { Alert.alert('Error', err instanceof Error ? err.message : 'Could not delete.'); }
      } },
    ]);
  };

  const editFeeding = (f: InvertFeedingLog) => router.push(
    `/invert/add-feeding?id=${id}&logId=${f.id}&fed_at=${encodeURIComponent(f.fed_at)}&food_type=${encodeURIComponent(f.food_type ?? '')}&food_size=${encodeURIComponent(f.food_size ?? '')}&accepted=${f.accepted}&quantity=${f.quantity ?? 1}&notes=${encodeURIComponent(f.notes ?? '')}` as any,
  );
  const editMolt = (m: InvertMoltLog) => router.push(
    `/invert/add-molt?id=${id}&logId=${m.id}&molted_at=${encodeURIComponent(m.molted_at)}&notes=${encodeURIComponent(m.notes ?? '')}` as any,
  );
  const editCareLog = (c: InvertCareLog) => router.push(
    `/invert/add-care-log?id=${id}&logId=${c.id}&log_type=${c.log_type}&logged_at=${encodeURIComponent(c.logged_at)}&notes=${encodeURIComponent(c.notes ?? '')}` as any,
  );

  const editSubstrate = (c: InvertSubstrateChange) => router.push(
    `/invert/add-substrate-change?id=${id}&logId=${c.id}&changed_at=${encodeURIComponent(c.changed_at)}&substrate_type=${encodeURIComponent(c.substrate_type ?? '')}&substrate_depth=${encodeURIComponent(c.substrate_depth ?? '')}&reason=${encodeURIComponent(c.reason ?? '')}&notes=${encodeURIComponent(c.notes ?? '')}` as any,
  );

  // ── Hero / photo management (ADR-008) ────────────────────────────────────
  const handlePhotoLongPress = (photo: InvertPhoto) => {
    const isHero = invert?.photo_url === photo.url;
    Alert.alert('Photo options', photo.caption || 'Manage this photo', [
      { text: 'Cancel', style: 'cancel' },
      ...(!isHero ? [{ text: 'Set as hero photo', onPress: async () => {
        try { await setInvertMainPhoto(photo.id); await refreshSlices(['invert', 'photos']); }
        catch (err) { Alert.alert('Error', err instanceof Error ? err.message : 'Could not set hero photo.'); }
      } }] : []),
      { text: 'Delete photo', style: 'destructive' as const, onPress: () => {
        confirmDeleteLog('photo', () => deleteInvertPhoto(photo.id), ['invert', 'photos']);
      } },
    ]);
  };

  // Photo timeline "Date taken": uploads are dated by upload time, so the
  // keeper sets the real day and the photo moves into place.
  const handleSetPhotoDate = async (photoId: string, takenAt: string) => {
    try {
      const saved = await setPhotoTakenAt(photoId, takenAt);
      setPhotos((prev) => prev.map((p) => (p.id === photoId ? { ...p, taken_at: saved } : p)));
    } catch (err) {
      throw new Error(getErrorMessage(err, 'Could not save the date.'));
    }
  };

  const styles = makeStyles(colors);

  if (loading) {
    return <View style={[styles.flex, styles.center]}><ActivityIndicator color={colors.primary} size="large" /></View>;
  }
  if (!invert && offlineMiss) {
    return (
      <View style={[styles.flex, { paddingTop: insets.top }]}>
        <NotAvailableOffline onRetry={fetchAll} onBack={router.canGoBack() ? () => router.back() : undefined} />
      </View>
    );
  }
  if (error || !invert) {
    return (
      <View style={[styles.flex, styles.center]}>
        <Text style={styles.errorText}>{error || 'Not found.'}</Text>
        <TouchableOpacity style={styles.retryButton} onPress={fetchAll}><Text style={styles.retryText}>Retry</Text></TouchableOpacity>
      </View>
    );
  }

  const meta = INVERT_TAXA[invert.taxon];

  // Display name (name → common → scientific → "Unnamed <taxon>"). Rendered
  // ONCE, in the hero — the old arrangement had it in an AppHeader as well.
  const headerTitle = invertDisplayName(invert);

  // Overflow replaces the old header's edit/delete pair. Delete sitting one
  // tap away in a permanent header button was a lot of exposure for an
  // irreversible action on the app's most-visited screen.
  //
  // This was an Alert.alert until 2026-08-06. Android's native dialog renders
  // at most THREE buttons and React Native drops the rest silently, so "Delete
  // record" — fourth in the list — did not exist on Android. A keeper who added
  // an animal by mistake had no way to remove it. iOS showed all five, which is
  // why it went unnoticed. See components/OverflowMenuSheet.
  const allOverflowRows: (OverflowMenuRow & { need: 'keeper' | 'owner' })[] = [
    {
      need: 'keeper',
      key: 'edit',
      label: 'Edit',
      icon: 'pencil-outline',
      onPress: () => router.push(`/invert/edit?id=${id}` as any),
    },
    // QR was tarantula-only until the generic upload-session route landed.
    {
      need: 'owner',
      key: 'qr',
      label: 'QR label & upload',
      icon: 'qrcode',
      onPress: () => setQrOpen(true),
    },
    // Mark as died sits ABOVE delete and without destructive styling. Delete
    // stops being the only exit for an animal that died — it survives for
    // records added by mistake, which is what it's actually for.
    invert.died_at
      ? {
          need: 'keeper' as const,
          key: 'revive',
          label: 'Restore to collection',
          icon: 'backup-restore',
          onPress: handleRevive,
        }
      : {
          need: 'keeper' as const,
          key: 'died',
          label: LIFECYCLE_COPY.menuItem,
          icon: 'weather-night',
          onPress: () => setDiedOpen(true),
        },
    // ADR-017. Sits with the other "how this animal is handled" controls rather
    // than on the edit form — a keeper adding their first sling has no basis
    // for answering this and should never be asked. Wording is an offer, not a
    // setting, because most keepers never need it.
    // No feeding schedule for an animal that's gone.
    ...(invert.died_at || invert.transferred_out_at ? [] : [{
      need: 'keeper' as const,
      key: 'cadence',
      label: invert.feeding_interval_days
        ? `Feeding schedule — every ${invert.feeding_interval_days}d`
        : 'Feed on my own schedule',
      icon: 'calendar-clock' as const,
      onPress: () => setCadenceOpen(true),
    }]),
    {
      need: 'owner',
      key: 'delete',
      label: 'Delete record',
      icon: 'trash-can-outline',
      destructive: true,
      onPress: handleDelete,
    },
  ];
  // Deleting, transferring and QR sessions stay with the owner (rung 3).
  const overflowRows: OverflowMenuRow[] = allOverflowRows
    .filter((row) => (row.need === 'owner' ? isOwner : canKeep))
    .map(({ need: _need, ...row }) => row);

  const openOverflow = () => setMenuOpen(true);

  const handleShare = () => {
    router.push(`/share/${id}?kind=profile` as any);
  };

  const sexGlyph =
    invert.sex === 'female' ? 'gender-female'
      : invert.sex === 'male' ? 'gender-male'
        : null;
  const sexColor =
    invert.sex === 'female' ? colors.female
      : invert.sex === 'male' ? colors.male
        : colors.textTertiary;

  /** Floating hero button — circular, translucent, legible over any photo. */
  const heroButton = (icon: string, label: string, onPress: () => void) => (
    <TouchableOpacity
      style={styles.heroButton}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
    >
      <MaterialCommunityIcons name={icon as any} size={20} color="#fff" />
    </TouchableOpacity>
  );

  // Husbandry as a rich icon grid (shared InfoGrid) — the convergence look.
  const husbandryItems: InfoGridItem[] = [];
  if (invert.location) husbandryItems.push({ icon: 'map-marker-outline', label: 'Location', value: invert.location });
  if (invert.enclosure_type) husbandryItems.push({ icon: 'shape-outline', label: 'Type', value: invert.enclosure_type });
  if (invert.enclosure_size) husbandryItems.push({ icon: 'cube-outline', label: 'Enclosure', value: invert.enclosure_size });
  if (invert.substrate_type) husbandryItems.push({ icon: 'layers', label: 'Substrate', value: invert.substrate_depth ? `${invert.substrate_type} (${invert.substrate_depth})` : invert.substrate_type });
  if (invert.target_temp_min || invert.target_temp_max) husbandryItems.push({ icon: 'thermometer', label: 'Temperature', value: formatTempRange(invert.target_temp_min, invert.target_temp_max, units) ?? '—' });
  if (invert.target_humidity_min || invert.target_humidity_max) husbandryItems.push({ icon: 'water-percent', label: 'Humidity', value: `${invert.target_humidity_min ?? '?'}–${invert.target_humidity_max ?? '?'}%` });
  husbandryItems.push({ icon: 'cup-water', label: 'Water dish', value: invert.water_dish ? 'Yes' : 'No' });

  // ── Feeding verdict ───────────────────────────────────────────────────────
  // A sentence, not a number. "Fed 11d ago" makes the keeper do the arithmetic
  // against a cadence they'd have to remember; "Feed in 3 days" answers the
  // question they actually opened the screen with.
  //
  // Every branch below is backed by data we hold. When the species has no
  // recorded feeding frequency (interval_days === null) we say so plainly
  // rather than inventing a schedule — that's the case where a made-up
  // "feed every 7 days" would quietly become husbandry advice.
  const lastPrey = feedings.find((f) => f.accepted)?.food_type?.trim() || null;
  const feedingVerdict = (() => {
    // A died or transferred animal has no next feeding — no countdown, no
    // "overdue" nag.
    if (!feedingStats || invert?.died_at || invert?.transferred_out_at) return null;
    const d = feedingStats.days_since_last_feeding;
    const iv = feedingStats.interval_days;

    if (feedingStats.is_feeding_paused) {
      return {
        tone: 'muted' as const,
        icon: 'pause-circle-outline',
        headline: 'Feeding paused',
        detail: feedingStats.feeding_paused_reason
          ? feedingStats.feeding_paused_until
            ? `${feedingStats.feeding_paused_reason} · until ${fmtDate(feedingStats.feeding_paused_until)}`
            : feedingStats.feeding_paused_reason
          : 'Resume from the ⋯ menu when she starts taking food again.',
      };
    }
    // The automatic post-molt wait: same muted treatment as a keeper pause,
    // never the overdue red. (The keeper's own pause wins above.)
    const afterMolt = pauseLabel(feedingStats.post_molt_pause_until ?? null);
    if (afterMolt) {
      return {
        tone: 'muted' as const,
        icon: 'pause-circle-outline',
        headline: afterMolt,
        detail: 'Feeding reminders pick up again on their own.',
      };
    }
    // A meal waiting to send: no due / overdue claim until the server has it
    // (the pause verdicts above stay).
    if (id && isFedWhilePending(id, pendingLogs)) {
      return {
        tone: 'muted' as const,
        icon: 'cloud-upload-outline',
        headline: FED_WAITING,
        detail: QUEUED_TOAST,
      };
    }
    if (d === null || d === undefined) {
      // Same words the lists use: "Due · no meal logged yet" when it is
      // overdue with no feeding on record, "First meal not logged" when a first
      // meal is due (feedingStatusText decides, needs_first_feeding wins).
      const noMeal = feedingStatusText(feedingStats);
      const dueNoMeal = !!feedingStats.is_overdue && !feedingStats.needs_first_feeding;
      return {
        tone: dueNoMeal ? ('bad' as const) : ('muted' as const),
        icon: dueNoMeal ? 'alert-circle-outline' : 'silverware-fork-knife',
        headline: noMeal ?? 'Not yet fed',
        detail: 'Log the first feeding to start tracking a cadence.',
      };
    }
    // The backend supplies a fallback interval for animals with no linked
    // species, so `iv` is almost never null — meaning the "no cadence on file"
    // branch below was effectively dead and every animal got a confident
    // "Feed in N days". interval_source is what actually distinguishes a
    // care-sheet cadence from a default, so say which one this is.
    // ADR-017 adds a third kind: a cadence the KEEPER set. It must not be
    // described as a default (it isn't a guess) nor as a species claim (it
    // isn't ours) — it's their own schedule reflected back to them.
    const ivFromKeeper = feedingStats.interval_source === 'keeper';
    const ivFromSpecies = feedingStats.interval_source === 'species';
    // A countdown is only honest when someone actually stated the cadence —
    // the keeper, or the care sheet. On a default we still flag overdue as a
    // safety net, but we don't say "Feed in 4 days" as though we knew.
    const ivIsStated = ivFromKeeper || ivFromSpecies;
    const reasoning = [
      iv
        ? ivFromKeeper
          ? `Every ${iv}d (your schedule)`
          : ivFromSpecies
            ? `Every ${iv}d`
            : `Every ${iv}d (default — no species cadence on file)`
        : 'No species cadence on file',
      feedingStats.total_feedings > 0
        ? `${Math.round(feedingStats.acceptance_rate)}% accepted (${feedingStats.total_feedings})`
        : null,
      // Same reasoning as the timeline rows — carry the date, not just the gap.
      feedingStats.last_feeding_date
        ? `fed ${d === 0 ? 'today' : `${d}d ago`} (${fmtDate(feedingStats.last_feeding_date)})`
        : `fed ${d === 0 ? 'today' : `${d}d ago`}`,
    ].filter(Boolean).join(' · ');

    if (feedingStats.is_overdue) {
      // `is_overdue` fires at days >= interval, so the day the interval is
      // reached gives d - iv === 0 and this read "Feed now — 0d overdue",
      // which is a contradiction. Zero days past due means it's due today.
      const daysPast = iv != null ? d - iv : 0;
      return {
        tone: 'bad' as const,
        icon: 'alert-circle-outline',
        headline: daysPast > 0 ? `Feed now — ${daysPast}d overdue` : 'Feed today',
        detail: reasoning,
      };
    }
    // Countdown only when the cadence was actually stated — by the keeper or
    // by a care sheet. See ivIsStated above.
    if (iv && ivIsStated) {
      const due = iv - d;
      return {
        tone: 'good' as const,
        icon: 'silverware-fork-knife',
        headline: due <= 0 ? 'Feed today' : `Feed in ${due} ${due === 1 ? 'day' : 'days'}`,
        detail: reasoning,
      };
    }
    return {
      tone: 'muted' as const,
      icon: 'silverware-fork-knife',
      headline: d === 0 ? 'Fed today' : `Fed ${d}d ago`,
      detail: reasoning,
    };
  })();

  const verdictColor = (tone?: 'good' | 'bad' | 'muted') =>
    tone === 'bad' ? colors.error : tone === 'good' ? colors.success : colors.textSecondary;

  const handleMarkFed = async () => {
    if (!invert || markingFed) return;
    setMarkingFed(true);
    const key = `${id}|fed`;
    try {
      const res = await createInvertFeeding(invert.taxon, id!, {
        fed_at: new Date().toISOString(),
        food_type: lastPrey,
        accepted: true,
      }, { clientId: feedAttempts.idFor(key), label: invertDisplayName(invert) });
      if (res.queued) {
        // Shown below as "Fed · waiting to send"; the server isn't reachable to refresh from.
        notifyQueued(res, showReminderToast);
        return;
      }
      await refreshSlices(['invert', 'feedings', 'feedingStats']);
    } catch (err) {
      Alert.alert('Could not log feeding', err instanceof NotSavedError ? err.message : getErrorMessage(err));
    } finally {
      feedAttempts.settle(key);
      setMarkingFed(false);
    }
  };

  // ── Timeline ──────────────────────────────────────────────────────────────
  // Three independent log lists became one. The old arrangement forced the
  // keeper to hold three separate chronologies in their head: "she refused on
  // the 3rd, molted on the 5th" was two lists three sections apart. It also
  // hard-capped each at 5 entries with no way to see more — a year of feedings
  // was simply unreachable on this screen.
  const timeline: TimelineEntry[] = [
    // Logged on this phone while offline, not sent yet (feedings and molts):
    // plain rows, no edit or delete (there is nothing on the server to change
    // yet). A waiting molt moves no instar count or premolt card; the server
    // works those out once it arrives and outbox:sent refetches this screen.
    ...(id ? waitingRowsFor(id, pendingLogs) : []).map((w): TimelineEntry => ({
      id: `p-${w.id}`,
      kind: w.kind,
      at: w.at,
      title: w.title,
      trailing: w.trailing,
      trailingTone: 'muted',
      subtitle: w.note,
      canChange: false,
      onEdit: () => undefined,
      onDelete: () => undefined,
    })),
    ...feedings.map((f): TimelineEntry => ({
      id: `f-${f.id}`,
      kind: 'feeding',
      at: f.fed_at,
      // Size goes in front of the prey — "a medium cricket". Omitted entirely
      // when unrecorded rather than substituted, so a blank stays a blank.
      title: (() => {
        const kind = [f.food_size?.trim().toLowerCase(), f.food_type?.trim().toLowerCase()]
          .filter(Boolean)
          .join(' ');
        // More than one item: "3 × medium cricket" instead of "a medium cricket".
        const many = (f.quantity ?? 1) > 1 && countsPrey(invert?.taxon ?? '');
        const prey = many ? preyLabel(kind || null, f.quantity) : kind;
        // Grazers are fed leaf litter or veg, not "a" prey item.
        if (!foodVocabularyFor(invert?.taxon).preySize) {
          return f.accepted ? `Fed ${prey || 'food'}` : `Refused ${prey || 'food'}`;
        }
        if (many) return f.accepted ? `Ate ${prey}` : `Refused ${prey}`;
        return f.accepted
          ? `Ate ${prey ? `a ${prey}` : 'a feeder'}`
          : `Refused ${prey ? `a ${prey}` : 'food'}`;
      })(),
      trailing: f.accepted ? 'Accepted' : 'Refused',
      trailingTone: f.accepted ? 'good' : 'bad',
      // Attribution only for sitters and co-keepers; the owner's own need no label.
      subtitle: logSubtitle(f.notes, attribution(f)),
      canChange: mayChange(f),
      onEdit: () => editFeeding(f),
      onDelete: () => confirmDeleteLog('feeding', () => deleteInvertFeeding(f.id), ['invert', 'feedings', 'feedingStats']),
    })),
    ...molts.map((m): TimelineEntry => ({
      id: `m-${m.id}`,
      kind: 'molt',
      at: m.molted_at,
      title: 'Molted',
      subtitle: logSubtitle(m.notes, attribution(m)),
      canChange: mayChange(m),
      onEdit: () => editMolt(m),
      onDelete: () => confirmDeleteLog('molt', () => deleteInvertMolt(m.id), ['invert', 'molts', 'growth']),
    })),
    ...events.map((e): TimelineEntry => ({
      id: `e-${e.id}`,
      kind: 'event',
      // A DATE, not a timestamp — timelineOrder puts it at the foot of its
      // day rather than pretending it happened at midnight.
      at: e.occurred_at,
      title: ANIMAL_EVENT_LABELS[e.event_type],
      // Severity only exists for injury and illness; showing it elsewhere
      // would imply a judgment the keeper never made.
      trailing: e.severity ? e.severity[0].toUpperCase() + e.severity.slice(1) : undefined,
      trailingTone: e.event_type === 'recovered' ? 'good'
        : e.severity === 'severe' ? 'bad' : 'muted',
      subtitle: joinLines(e.notes, attribution(e)),
      canChange: mayChange(e),
      onEdit: () => router.push(`/invert/add-event?id=${id}&logId=${e.id}` as any),
      onDelete: () => confirmDeleteLog('event', () => deleteAnimalEvent(e.id), ['invert', 'events']),
    })),
    ...substrate.map((c): TimelineEntry => ({
      id: `s-${c.id}`,
      kind: 'substrate',
      at: c.changed_at,
      title: c.substrate_type ? `Substrate changed — ${c.substrate_type}` : 'Substrate changed',
      trailing: c.substrate_depth ?? undefined,
      trailingTone: 'muted',
      subtitle: logSubtitle(c.notes, attribution(c)),
      canChange: mayChange(c),
      onEdit: () => editSubstrate(c),
      onDelete: () => confirmDeleteLog('substrate change', () => deleteInvertSubstrateChange(c.id), ['invert', 'substrate']),
    })),
    ...careLogs.map((c): TimelineEntry => ({
      id: `w-${c.id}`,
      kind: 'care',
      at: c.logged_at,
      title: CARE_LOG_LABELS[c.log_type],
      // No trailing badge. There's nothing to grade here — a watering isn't
      // accepted or refused, and it isn't early or late, because this feature
      // has no schedule to be late against.
      subtitle: joinLines(c.notes, attribution(c)),
      canChange: mayChange(c),
      onEdit: () => editCareLog(c),
      onDelete: () => confirmDeleteLog('water log', () => deleteInvertCareLog(c.id), ['care']),
    })),
  ].sort(timelineOrder);

  const visibleTimeline = timeline
    .filter((e) => timelineFilter === 'all' || e.kind === timelineFilter)
    .slice(0, timelineLimit);
  const filteredTotal = timeline.filter((e) => timelineFilter === 'all' || e.kind === timelineFilter).length;

  const trailingColor = (tone?: TimelineEntry['trailingTone']) =>
    tone === 'good' ? colors.success : tone === 'bad' ? colors.error : colors.textTertiary;

  return (
    <View style={styles.flex}>
      {/* Full-bleed screen with no header: the bar takes the status-bar inset
          itself, and the hero's own buttons then skip theirs (below). */}
      <OfflineBar since={offline.offlineSince} style={{ paddingTop: insets.top + SPACING.xs }} />
      <ScrollView ref={scrollRef} contentContainerStyle={styles.scroll}>
        {/* Status card — design handoff 1a frame 4.
            Sits ABOVE the hero because it changes what everything below means.
            The mark is a filled dot: a full stop at the end of a sentence.
            Slate, never colors.error — red means destructive action everywhere
            else in this app, and this doesn't destroy anything. */}
        {invert.died_at ? (
          <View style={styles.diedCard}>
            <View style={styles.diedHeadRow}>
              <View style={styles.diedDot} />
              <Text style={styles.diedTitle}>Died {fmtDate(invert.died_at)}</Text>
            </View>
            {(() => {
              const t = tenureLabel(invert.date_acquired, invert.died_at);
              return t ? <Text style={styles.diedTenure}>In your care {t}</Text> : null;
            })()}
            <Text style={styles.diedBody}>
              {historicalRecordLine(invert.death_cause, pronounsFor(invert.sex).subject)}
            </Text>
            {invert.death_notes ? (
              <Text style={styles.diedNotes}>{invert.death_notes}</Text>
            ) : null}
            {canKeep && <View style={styles.diedActions}>
              {/* Undo persists here rather than in a snackbar — /revive
                  deserves longer than four seconds. */}
              <TouchableOpacity onPress={handleRevive} disabled={reviving} accessibilityRole="button">
                <Text style={styles.diedAction}>
                  {reviving ? 'Restoring…' : LIFECYCLE_COPY.undo}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setDiedOpen(true)} accessibilityRole="button">
                <Text style={styles.diedAction}>{LIFECYCLE_COPY.editDetails}</Text>
              </TouchableOpacity>
            </View>}
          </View>
        ) : null}

        {/* Full-bleed hero. Replaces the AppHeader + inset image + separate
            identity block. On the tarantula screen that arrangement printed
            the animal's name THREE times — header title, 28pt title, then
            common_name again on the next line (because `name` already falls
            back to common_name). One name, in one place, over the photo. */}
        <View style={styles.hero}>
          {invert.photo_url ? (
            <Image source={{ uri: getImageUrl(invert.photo_url) }} style={styles.heroImage} />
          ) : (
            <View style={[styles.heroImage, styles.heroPlaceholder]}>
              <Text style={{ fontSize: 64 }}>{meta?.glyph ?? '🐾'}</Text>
            </View>
          )}

          {/* Scrim — without it, white text over a pale photo is unreadable. */}
          <LinearGradient
            pointerEvents="none"
            colors={['transparent', 'rgba(0,0,0,0.82)']}
            style={StyleSheet.absoluteFill as any}
          />

          <View style={[styles.heroActions, { top: (offline.offlineSince === null ? insets.top : 0) + 8 }]}>
            {heroButton('chevron-left', 'Back', () => router.back())}
            <View style={{ flex: 1 }} />
            {canKeep && heroButton('share-variant', 'Share', handleShare)}
            {overflowRows.length > 0 && heroButton('dots-horizontal', 'More actions', openOverflow)}
          </View>

          {/* Photo count → the gallery. The hero shows one photo and the rest
              sit most of a screen further down, so the chip scrolls there
              rather than opening the add-photo form (which is what a naive
              "photos" tap target would do — and would be a trap). */}
          {photos.length > 1 ? (
            <TouchableOpacity
              style={styles.photoCountChip}
              onPress={() => {
                if (photosY.current != null) {
                  scrollRef.current?.scrollTo({ y: Math.max(0, photosY.current - 12), animated: true });
                }
              }}
              accessibilityRole="button"
              accessibilityLabel={`${photos.length} photos. Scrolls to the gallery.`}
            >
              <MaterialCommunityIcons name="image-multiple-outline" size={13} color="#fff" />
              <Text style={styles.photoCountText}>{photos.length}</Text>
            </TouchableOpacity>
          ) : null}

          <View style={styles.heroCaption}>
            <View style={styles.heroNameRow}>
              <Text style={styles.heroName} numberOfLines={2}>{headerTitle}</Text>
              {sexGlyph ? (
                <MaterialCommunityIcons
                  name={sexGlyph as any}
                  size={17}
                  color={sexColor}
                  accessibilityLabel={invert.sex === 'female' ? 'Female' : 'Male'}
                />
              ) : null}
            </View>
            <View style={styles.heroSubtitleRow}>
              {invert.scientific_name ? (
                <Text style={styles.heroScientific} numberOfLines={1}>{invert.scientific_name}</Text>
              ) : null}
              {/* NB: the handoff's subtitle includes {age}. There is no honest
                  source for it — `date_acquired` is when the KEEPER got the
                  animal, not when it hatched, and the mobile Invert type has no
                  life_stage. Molt count is the real proxy keepers use, so that's
                  what's shown when we have it. */}
              {invert.current_instar ? (
                <Text style={styles.heroMeta}>· {formatStage(invert.taxon, invert.current_instar)}</Text>
              ) : null}
              {matureBadge(maturedAtFromMolts(molts), new Date()) ? (
                <Text style={styles.heroMeta}>· {matureBadge(maturedAtFromMolts(molts), new Date())}</Text>
              ) : null}
              {lastMoltAgo(molts) ? (
                <Text style={styles.heroMeta}>· molted {lastMoltAgo(molts)}</Text>
              ) : null}
              <Text style={styles.heroMeta}>· {meta?.label ?? 'Invert'}</Text>
            </View>
            {parentage && (parentage.colony || parentage.mother) ? (
              <View style={styles.heroSubtitleRow}>
                <Text style={styles.heroMeta}>From</Text>
                {parentage.colony ? (
                  <Text
                    style={[styles.heroMeta, styles.heroLink]}
                    onPress={() => router.push(`/colony/${parentage.colony!.id}` as any)}
                    accessibilityRole="link"
                  >
                    {parentage.colony.name}
                  </Text>
                ) : null}
                {parentage.colony && parentage.mother ? <Text style={styles.heroMeta}>·</Text> : null}
                {parentage.mother ? (
                  <>
                    <Text style={styles.heroMeta}>mother</Text>
                    <Text
                      style={[styles.heroMeta, styles.heroLink]}
                      onPress={() => router.push(`/invert/${parentage.mother!.id}` as any)}
                      accessibilityRole="link"
                    >
                      {parentage.mother.name}
                    </Text>
                  </>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>

      {partialFailure.length > 0 && (
        <View
          style={[styles.partialFail, { borderColor: colors.error + '66', backgroundColor: colors.error + '14' }]}
          accessibilityRole="alert"
        >
          <Text style={[TYPE.body, { color: colors.textPrimary }]}>
            Couldn&apos;t load {joinList(partialFailure)}, so parts of this page may be missing or out of date.
          </Text>
          <TouchableOpacity onPress={fetchAll} accessibilityRole="button" style={styles.partialFailRetry}>
            <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>Try again</Text>
          </TouchableOpacity>
        </View>
      )}

      {role && !isOwner && (
        <Text style={[s.empty, { color: colors.textSecondary, marginHorizontal: SPACING.lg, marginTop: SPACING.sm, fontStyle: 'normal' }]}>
          {ownerName ? `${ownerName}'s animal. ` : ''}You're a {ROLE_LABEL[role]} — {ROLE_HELP[role]}
        </Text>
      )}

      {/* Typed species name matches a care sheet (or another taxon): offer it. */}
      <SpeciesLinkBanner invert={invert} canEdit={canKeep} onChanged={fetchAll} />

      {/* Feeding card — the question the keeper opened the screen to answer,
          answered first. Registry-gated: a millipede has no feeding cadence,
          so it gets no card rather than a fabricated one. */}
      {/* Not for a died animal — "Feed now, 40 days overdue" on a record of
          one that's gone is exactly the nudge ADR-015 exists to stop. */}
      {feedingVerdict && !invert.died_at && (
        <SectionCard>
          <View style={styles.feedHead}>
            <View
              style={[
                styles.feedIcon,
                { backgroundColor: verdictColor(feedingVerdict.tone) + '24' },
              ]}
            >
              <MaterialCommunityIcons
                name={feedingVerdict.icon as any}
                size={22}
                color={verdictColor(feedingVerdict.tone)}
              />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[styles.feedHeadline, { color: verdictColor(feedingVerdict.tone) }]}>
                {feedingVerdict.headline}
              </Text>
              <Text style={styles.feedDetail}>{feedingVerdict.detail}</Text>
            </View>
          </View>

          {/* ADR-017 Phase 2 — the offer, shown only to the person it's for.
              Someone flagged overdue against a number they never chose is the
              only keeper who needs this, so it appears there and nowhere else.
              Suppressed once they've set their own cadence: at that point the
              flag means they're genuinely past their own intention, which is
              the signal we want to keep sharp. */}
          {canKeep
            && feedingStats?.is_overdue
            && feedingStats.interval_source !== 'keeper'
            && !feedingStats.is_feeding_paused && (
            <TouchableOpacity
              onPress={() => setCadenceOpen(true)}
              accessibilityRole="button"
              style={[styles.cadenceOffer, { borderTopColor: colors.border }]}
            >
              <MaterialCommunityIcons
                name="calendar-clock"
                size={15}
                color={colors.textTertiary}
              />
              <Text style={[styles.cadenceOfferText, { color: colors.textSecondary }]}>
                {feedingStats.interval_days
                  ? `Feed on a different schedule than every ${feedingStats.interval_days}d?`
                  : 'Feed on your own schedule?'}
              </Text>
            </TouchableOpacity>
          )}

          {canLog && !feedingStats?.is_feeding_paused && (
            <View style={styles.feedActions}>
              <TouchableOpacity
                style={[styles.feedPrimary, { backgroundColor: colors.primary }]}
                onPress={handleMarkFed}
                disabled={markingFed}
                accessibilityRole="button"
                accessibilityLabel={lastPrey ? `Log a feeding of ${lastPrey}` : 'Log a feeding'}
              >
                <MaterialCommunityIcons name="check" size={17} color="#fff" />
                <Text style={styles.feedPrimaryText}>
                  {markingFed ? 'Saving…' : lastPrey ? `Fed — ${lastPrey}` : 'Fed'}
                </Text>
              </TouchableOpacity>
              {/* The full form, for a different prey item / date / refusal. */}
              <TouchableOpacity
                style={[styles.feedSecondary, { borderColor: colors.border }]}
                onPress={() => router.push(`/invert/add-feeding?id=${id}` as any)}
                accessibilityRole="button"
                accessibilityLabel="Log a feeding with full details"
              >
                <MaterialCommunityIcons name="tune-variant" size={18} color={colors.textSecondary} />
              </TouchableOpacity>
              {canKeep && <TouchableOpacity
                style={[styles.feedSecondary, { borderColor: colors.border }]}
                onPress={() => setPauseOpen(true)}
                accessibilityRole="button"
                accessibilityLabel="Pause feeding reminders"
              >
                <MaterialCommunityIcons name="pause" size={18} color={colors.textSecondary} />
              </TouchableOpacity>}
            </View>
          )}

          {/* Paused animals get the way back out in the same place. */}
          {canKeep && feedingStats?.is_feeding_paused && (
            <TouchableOpacity
              style={{ marginTop: SPACING.md }}
              onPress={() => setPauseOpen(true)}
              accessibilityRole="button"
              accessibilityLabel="Change or end the feeding pause"
            >
              <Text style={[styles.timelineMore, { color: colors.accent }]}>Manage pause</Text>
            </TouchableOpacity>
          )}
        </SectionCard>
      )}

      <Section title="Identity">
        <InfoRow label="Sex" value={fmtSex(invert.sex)} colors={colors} />
        <InfoRow label="Molts" value={invert.current_instar ? String(invert.current_instar) : '—'} colors={colors} />
        <InfoRow label={stripUnit(meta?.sizeLabel ?? 'Size')} value={(invert.current_length_mm ? formatLengthMm(invert.current_length_mm, units) : null) ?? '—'} colors={colors} />
        <InfoRow label="Acquired" value={invert.date_acquired ?? '—'} colors={colors} />
      </Section>

      {hasHusbandry(invert) && (
        <CollapsibleRow
          icon="home-variant-outline"
          title="Husbandry"
          // Substrate is what a keeper actually glances for; enclosure type is
          // the fallback when substrate hasn't been recorded.
          preview={
            invert.substrate_type
              ? [invert.substrate_type, invert.substrate_depth].filter(Boolean).join(' · ')
              : invert.enclosure_type || null
          }
          expanded={!!openRows.husbandry}
          onToggle={() => toggleRow('husbandry')}
          colors={colors}
        >
          <InfoGrid items={husbandryItems} />
        </CollapsibleRow>
      )}

      {/* Cost of keeping (expense tracking, 2026-10-22). Keeper and up only, so
          loggers and viewers cost no request; shown on died/transferred animals
          too. Reloads when `costKey` changes (end of a full reload), so it is NOT in refreshSlices. */}
      {canKeep && id ? <CostOfKeepingCard kind="invert" id={id} ownerId={invert.user_id} reloadKey={costKey} /> : null}

      {/* Provenance (BRIEF §6) — render only the facts we actually have. */}
      {invert.provenance && (
        <CollapsibleRow
          icon="account-arrow-right-outline"
          title="Provenance"
          preview={
            invert.provenance.breeder_handle
              ? `@${invert.provenance.breeder_handle}`
              : invert.provenance.transferred_at
                ? `Acquired ${fmtDate(invert.provenance.transferred_at)}`
                : null
          }
          expanded={!!openRows.provenance}
          onToggle={() => toggleRow('provenance')}
          colors={colors}
        >
          {invert.provenance.breeder_handle ? (
            <InfoRow label="Bred / sold by" value={`@${invert.provenance.breeder_handle}`} colors={colors} />
          ) : null}
          {invert.provenance.dam_scientific_name ? (
            <InfoRow label="Dam" value={invert.provenance.dam_scientific_name} colors={colors} />
          ) : null}
          {invert.provenance.sire_scientific_name ? (
            <InfoRow label="Sire" value={invert.provenance.sire_scientific_name} colors={colors} />
          ) : null}
          {invert.provenance.sac_laid_date ? (
            <InfoRow label="Sac laid" value={invert.provenance.sac_laid_date} colors={colors} />
          ) : null}
          {invert.provenance.transferred_at ? (
            <InfoRow label="Acquired via transfer" value={fmtDate(invert.provenance.transferred_at)} colors={colors} />
          ) : null}
        </CollapsibleRow>
      )}

      {/* Transfer / rehome (BRIEF §6). Claiming happens on the web claim page.
          A transferred-out animal stays expanded — that's a status, not
          reference material, and collapsing it would hide the fact that this
          record is historical. */}
      {!isOwner ? null : invert.transferred_out_at ? (
        <Section title="Transfer / rehome">
          <Text style={[s.empty, { color: colors.textTertiary }]}>
            ✓ Transferred {fmtDate(invert.transferred_out_at)}. This is a historical record.
          </Text>
        </Section>
      ) : (
        <CollapsibleRow
          icon="swap-horizontal"
          title="Transfer / rehome"
          preview="Generate a claim link for a buyer"
          expanded={!!openRows.transfer}
          onToggle={() => toggleRow('transfer')}
          colors={colors}
        >
          <Text style={[s.empty, { color: colors.textTertiary }]}>
            Sold or rehoming this animal? Generate a claim link the buyer can use to
            add it to their collection — pre-loaded with species, provenance, and
            photos. We never process the sale.
          </Text>
          {/* The action lives inside the expanded body now — CollapsibleRow has
              no header action slot, and putting "Generate claim link" on a
              collapsed row would sit one stray tap from handing an animal away. */}
          <TouchableOpacity
            onPress={handleTransfer}
            disabled={transferring}
            style={{ marginTop: SPACING.sm }}
            accessibilityRole="button"
          >
            <Text style={[styles.timelineMore, { color: colors.accent }]}>
              {transferring ? 'Working…' : 'Generate claim link'}
            </Text>
          </TouchableOpacity>
        </CollapsibleRow>
      )}

      {/* End of record (design handoff §14.1).

          Mark as died already existed, but ONLY behind the ⋯ hero button — an
          unlabeled 38px circle. This is a discoverability fix, not new
          capability: it puts the action in the body where someone looks for
          it, and states the consequence in the helper text so "will this
          delete my logs?" is answered before the tap rather than after.

          The case for it is the brief's, not a reported incident: delete was
          the only *visible* exit from a record, so the keeper of an animal
          that died had one obvious button and it was the one that discards
          every feeding, molt and photo. Reordering that is the point.

          Register per the brief: respectful and out of the way, not tender.
          The button is `surfaceElevated` with a neutral border — deliberately
          NOT colors.primary (a user-chosen accent shouldn't celebrate this)
          and NOT colors.error (red means destructive, and this destroys
          nothing). Delete keeps the red confirm, but it is no longer the only
          exit from a record, nor the visually dominant one.

          Hidden once the animal is already dead — the status card above
          covers that state, and offering it again would be noise. */}
      {canKeep && !invert.died_at && (
        <CollapsibleRow
          icon="circle-slice-8"
          title="End of record"
          preview="Mark as died, or remove this record"
          expanded={!!openRows.endOfRecord}
          onToggle={() => toggleRow('endOfRecord')}
          colors={colors}
        >
          <TouchableOpacity
            onPress={() => setDiedOpen(true)}
            style={[
              s.endOfRecordBtn,
              { backgroundColor: colors.surfaceElevated, borderColor: colors.border },
            ]}
            accessibilityRole="button"
            accessibilityLabel={`Mark ${headerTitle} as died`}
            accessibilityHint="Keeps every log. Removes the animal from your collection and reminders."
          >
            <Text style={[s.endOfRecordBtnText, { color: colors.textPrimary }]}>
              Mark as died
            </Text>
          </TouchableOpacity>

          <Text style={[s.empty, { color: colors.textTertiary, marginTop: SPACING.sm }]}>
            {/* Pronoun from recorded sex via the shared helper — the same one
                MarkDiedSheet uses, so the row and the sheet it opens speak
                about the animal the same way. Unsexed falls back to "them",
                which is correct rather than merely neutral for a sling. */}
            Keeps every feeding, molt and photo. Removes{' '}
            {pronounsFor(invert.sex).object} from your collection, your
            reminders, and your plan&rsquo;s animal count.
          </Text>

          {isOwner && <>
          <View
            style={[s.endOfRecordDivider, { borderTopColor: colors.border }]}
          />

          {/* Delete stays reachable but demoted — it is the answer to "I added
              this by mistake", not to "this animal died". Framing it that way
              is what stops a keeper reaching for it and losing the history. */}
          <Text style={[s.empty, { color: colors.textTertiary }]}>
            Added by mistake?{' '}
            <Text
              onPress={handleDelete}
              style={{ color: colors.textTertiary, textDecorationLine: 'underline' }}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${headerTitle} permanently`}
            >
              Delete record
            </Text>
          </Text>
          </>}
        </CollapsibleRow>
      )}

      {/* The animal's own notes, open and directly above the history so a keeper
          reads what they wrote without hunting for it. Keepers get an Edit
          button; nothing renders when there are no notes. */}
      {invert.notes?.trim() ? (
        <View
          style={{
            marginHorizontal: SPACING.lg,
            marginVertical: SPACING.xs,
            borderRadius: layout.radius.md,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.border,
            backgroundColor: colors.surface,
            paddingVertical: 11,
            paddingHorizontal: 14,
            gap: SPACING.sm,
          }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: SPACING.md }}>
            <MaterialCommunityIcons name="note-text-outline" size={18} color={colors.accent} />
            <Text style={[TYPE.bodyStrong, { color: colors.textPrimary, flex: 1 }]}>Notes</Text>
            {canKeep ? (
              <TouchableOpacity
                onPress={() => router.push(`/invert/edit?id=${id}` as any)}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                accessibilityRole="button"
                accessibilityLabel="Edit notes"
              >
                <Text style={[TYPE.bodyStrong, { color: colors.accent }]}>Edit</Text>
              </TouchableOpacity>
            ) : null}
          </View>
          <Text style={styles.notes}>{invert.notes}</Text>
        </View>
      ) : null}

      {/* One interleaved history. Long-press a row to edit or delete it —
          the same gesture the photo strip already uses. Putting a pencil and
          a bin on every row (the old LogSection treatment) meant three tap
          targets per entry competing with the entry itself. */}
      {/* "Add event" lives on the History header. Feedings and molts already
          have their own add screens reachable from the action bar; events had
          no entry point at all, and a log nobody can reach is not a log. */}
      <Section
        title="History"
        actionLabel={canLog ? 'Add event' : undefined}
        onAction={canLog ? () => router.push(`/invert/add-event?id=${id}` as any) : undefined}
      >
        <View style={styles.timelineChips}>
          {(['all', 'feeding', 'molt', 'substrate', 'care', 'event'] as const).map((k) => {
            const active = timelineFilter === k;
            const count = k === 'all' ? timeline.length : timeline.filter((e) => e.kind === k).length;
            if (k !== 'all' && count === 0) return null;
            return (
              <TouchableOpacity
                key={k}
                style={[
                  styles.timelineChip,
                  { borderColor: colors.border },
                  active && { backgroundColor: colors.primary, borderColor: colors.primary },
                ]}
                onPress={() => { setTimelineFilter(k); setTimelineLimit(12); }}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
              >
                <Text style={[styles.timelineChipText, { color: active ? '#fff' : colors.textSecondary }]}>
                  {k === 'all' ? 'All' : TIMELINE_META[k].label} {count}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* Mobile merges molts into History, so the per-taxon molt note
            (a millipede buried for weeks is molting — leave it) sits here,
            on the All and Molt views. Nothing renders for other taxa. */}
        {(timelineFilter === 'all' || timelineFilter === 'molt') && (
          <MoltNote taxon={invert.taxon} style={{ marginBottom: SPACING.md }} />
        )}
        {visibleTimeline.length === 0 ? (
          <Text style={[s.empty, { color: colors.textTertiary }]}>
            Nothing logged yet. Use the bar at the bottom to record a feeding, watering, molt or
            substrate change.
          </Text>
        ) : (
          visibleTimeline.map((e) => (
            <TouchableOpacity
              key={e.id}
              style={[styles.timelineRow, { backgroundColor: colors.surfaceElevated }]}
              // TAP, not just long-press. This row previously had no onPress at
              // all: tapping the entry you wanted to correct did nothing, and
              // the only way to reach Edit/Delete was a gesture nothing
              // advertised. A keeper reading that as "logs can't be edited" is
              // the correct inference from the behaviour they saw.
              // Long-press stays wired for anyone who already learned it.
              // Rows you can't change (a viewer, or a logger looking at someone
              // else's entry) read as plain history — no menu that would 403.
              disabled={!e.canChange}
              onPress={() => openTimelineActions(e)}
              onLongPress={() => openTimelineActions(e)}
              accessibilityRole={e.canChange ? 'button' : 'text'}
              accessibilityLabel={`${e.title}, ${fmtRelative(e.at)}${e.trailing ? `, ${e.trailing}` : ''}`}
              accessibilityHint={e.canChange ? 'Opens edit and delete options for this entry.' : undefined}
            >
              <View style={[styles.timelineIcon, { backgroundColor: colors.primary + '1F' }]}>
                <MaterialCommunityIcons name={TIMELINE_META[e.kind].icon as any} size={16} color={colors.accent} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.timelineTitle} numberOfLines={1}>{e.title}</Text>
                {/* Relative AND absolute. "4d ago" answers "is she due?" at a
                    glance; the date answers "when exactly did I feed her?",
                    which is the question a written record exists for. The date
                    was previously only reachable by long-pressing the row,
                    which nothing advertised — a keeper asked for it back
                    (2026-07-29). */}
                <Text style={styles.timelineDate}>
                  {fmtRelative(e.at)} · {fmtDate(e.at)}
                  {/* Handoff §14.7: say so rather than imply one. Timed rows
                      don't show a clock either — form-logged feedings carry a
                      noon placeholder, and printing it would be a fabrication. */}
                  {hasClockTime(e.at) ? '' : ' · No time recorded'}
                </Text>
                {/* The keeper's own words. On an event row this is usually the
                    most useful thing in the list — "lost most of leg III right
                    in a fall from the lid" is the record; "Injury" is a label. */}
                {e.subtitle ? (
                  <TimelineSubtitle
                    text={e.subtitle}
                    style={styles.timelineSubtitle}
                    linkColor={colors.accent}
                  />
                ) : null}
              </View>
              {e.trailing ? (
                <Text style={[styles.timelineTrailing, { color: trailingColor(e.trailingTone) }]}>
                  {e.trailing}
                </Text>
              ) : null}
              {/* Makes the row read as interactive. Without it the entry looks
                  like a static list item, which is why nobody found the
                  edit menu. */}
              {e.canChange && <MaterialCommunityIcons
                name="dots-horizontal"
                size={18}
                color={colors.textTertiary}
                style={{ marginLeft: 6 }}
              />}
            </TouchableOpacity>
          ))
        )}

        {filteredTotal > visibleTimeline.length ? (
          <TouchableOpacity
            onPress={() => setTimelineLimit((n) => n + 24)}
            accessibilityRole="button"
            style={{ paddingTop: SPACING.sm }}
          >
            <Text style={[styles.timelineMore, { color: colors.accent }]}>
              Show {Math.min(24, filteredTotal - visibleTimeline.length)} more
            </Text>
          </TouchableOpacity>
        ) : null}
      </Section>

      {/* Premolt module (registry-gated). Tarantula-only today — the model is
          tuned on tarantula feeding-refusal + molt-interval signal and isn't
          validated elsewhere. Rendering it here rather than only on the old
          tarantula screen is what makes that screen safe to retire. */}
      {taxonHasModule(invert.taxon, 'premolt') && (
        <View style={{ marginHorizontal: SPACING.lg, marginVertical: SPACING.xs }}>
          <PremoltPredictionCard
            key={premoltKey}
            invertId={id!}
            canAnswer={canKeep && !invert.died_at && !invert.transferred_out_at}
            onAnswered={() => { refreshSlices(['invert', 'feedingStats']); }}
          />
        </View>
      )}

      {/* Mature males: one sourced sentence about lifespan after the final
          molt (tarantulas, and jumping-spider males via the species family; the helper decides). Never a countdown. */}
      {maturedAtFromMolts(molts) && (() => {
        const note = matureMaleNote(invert.taxon, invert.sex, speciesFamily);
        if (!note) return null;
        return (
          <View style={{ marginHorizontal: SPACING.lg, marginVertical: SPACING.xs }}>
            <Text style={[TYPE.caption, { color: colors.textSecondary }]}>
              {note.text}{' '}
              <Text
                style={{ color: colors.primary, textDecorationLine: 'underline' }}
                accessibilityRole="link"
                accessibilityLabel="Source for this sentence"
                onPress={() => { void Linking.openURL(note.sourceUrl).catch(() => {}); }}
              >
                Source
              </Text>
            </Text>
          </View>
        );
      })()}

      {/* Stages (2026-10-07): for instar animals the stage, not size, is what
          keepers track — each molt as the stage it reached, days per stage,
          problem molts, and time since adulthood. Plus the care sheet's
          typical molts to adult when it has a sourced figure — a hint, never
          a countdown. */}
      {tracksInstars(invert.taxon) && (molts.length > 0 || invert.current_instar != null) && (() => {
        const st = stageSummary(molts, invert.current_instar);
        const now = invert.current_instar != null ? formatStage(invert.taxon, invert.current_instar) : null;
        const typical = st.adultSince ? null : adultStageHint(invert.taxon, moltsToAdult);
        const preview = [
          st.adultSince ? `Adult for ${elapsedSince(st.adultSince)}` : now,
          st.averageDaysPerStage != null ? `~${st.averageDaysPerStage} days per stage` : null,
          st.problemCount ? `${st.problemCount} problem ${st.problemCount === 1 ? 'molt' : 'molts'}` : null,
        ].filter(Boolean).join(' · ');
        return (
          <CollapsibleRow
            icon="stairs-up"
            title="Stages"
            preview={preview || `${molts.length} ${molts.length === 1 ? 'molt' : 'molts'} logged`}
            expanded={!!openRows.stages}
            onToggle={() => toggleRow('stages')}
            colors={colors}
          >
            <View style={{ gap: SPACING.xs }}>
              {now ? <Text style={[TYPE.body, { color: colors.textPrimary }]}>Now {now}{st.adultSince ? ` · adult for ${elapsedSince(st.adultSince)}` : ''}</Text> : null}
              {typical ? <Text style={[TYPE.caption, { color: colors.textSecondary }]}>{typical}</Text> : null}
              {st.averageDaysPerStage != null ? (
                <Text style={[TYPE.caption, { color: colors.textSecondary }]}>About {st.averageDaysPerStage} days between molts so far</Text>
              ) : null}
              {st.problemSummary ? (
                <Text style={[TYPE.caption, { color: colors.warning }]}>{st.problemCount} of {molts.length} molts had problems ({st.problemSummary})</Text>
              ) : null}
              {st.entries.map((e) => (
                <View key={e.id} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: SPACING.xs, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }}>
                  <Text style={[TYPE.bodyStrong, { color: colors.textPrimary }]}>
                    {e.stage != null ? formatStage(invert.taxon, e.stage) : 'Molt'}{e.isFinal ? ' · adult' : ''}
                    {e.outcome && e.outcome !== 'successful' ? ` · ${e.outcome === 'lost_limb' ? 'lost a limb' : e.outcome}` : ''}
                  </Text>
                  <Text style={[TYPE.caption, { color: colors.textSecondary }]}>
                    {fmtDate(e.molted_at)}{e.daysSincePrevious != null ? ` · ${e.daysSincePrevious}d` : ''}
                  </Text>
                </View>
              ))}
              {invert.current_instar == null ? (
                <Text style={[TYPE.caption, { color: colors.textTertiary }]}>Set the current instar in Edit and every molt will be numbered.</Text>
              ) : null}
            </View>
          </CollapsibleRow>
        );
      })()}

      {/* Growth module (registry-gated — ADR-008 rollout, scorpion pilot).
          GrowthChart renders its own card, so no Section wrapper. */}
      {growth && showGrowthChart(invert.taxon, growth as any) && (
        <CollapsibleRow
          icon="chart-line"
          title="Growth"
          preview={`${growth.total_molts} ${growth.total_molts === 1 ? 'molt' : 'molts'} recorded`}
          expanded={!!openRows.growth}
          onToggle={() => toggleRow('growth')}
          colors={colors}
        >
          <GrowthChart data={growth as any} lengthLabel={growthLengthLabel(invert.taxon)} />
        </CollapsibleRow>
      )}

      {/* Breeding module (registry-gated — ADR-021 Phase D).
          Copy comes from BREEDING_VOCABULARY so each taxon reads natively: a
          mantis lays an ootheca of nymphs, a scorpion gives live birth to a
          brood and has no egg stage at all. Hard-coding "egg sac" here is what
          made the scorpion pilot feel bolted on. */}
      {isOwner && taxonHasModule(invert.taxon, 'breeding') && (
        <Section title="Breeding" actionLabel="New pairing" onAction={() => router.push(`/invert/add-pairing?id=${id}` as any)}>
          {pairings.length === 0 ? (
            <Text style={[s.empty, { color: colors.textTertiary }]}>
              No pairings yet. Pair this animal with another to start tracking
              {taxonLaysClutch(invert.taxon)
                ? ` ${clutchSectionLabel(invert.taxon).toLowerCase()} and ${offspringNoun(invert.taxon)}`
                : ` ${offspringNoun(invert.taxon)}`}.
            </Text>
          ) : (
            pairings.map((p) => {
              // Parents now arrive resolved from the server (breeding_service),
              // so this no longer needs the old fetch-all-tarantulas map — which
              // is exactly why it used to render blank for non-tarantulas.
              const mate =
                p.male_parent?.id === id ? p.female_parent : p.male_parent;
              return (
                <View key={p.id} style={styles.breedRow}>
                  <Text style={styles.logRowTitle}>
                    {mate ? `Paired with ${mate.display_name}` : 'Pairing'}
                  </Text>
                  <Text style={styles.logRowMeta}>
                    {fmtDate(p.paired_date)} · {(p.outcome || '').replace(/_/g, ' ')}
                    {mate?.scientific_name ? ` · ${mate.scientific_name}` : ''}
                  </Text>
                </View>
              );
            })
          )}
        </Section>
      )}

      {/* Egg sacs: keepers + co-keepers, females / unknown sex. Stays on a
          closed animal (a mother that died after laying still has sacs to
          hatch); only "Log ..." goes. */}
      <EggSacsCard
        invert={{ id: invert.id, taxon: invert.taxon, sex: invert.sex, name: invertDisplayName(invert) }}
        canKeep={canKeep}
        isClosed={!!invert.died_at || !!invert.transferred_out_at}
        sacs={eggSacs}
      />

      <View onLayout={(e) => { photosY.current = e.nativeEvent.layout.y; }}>
      <Section title="Photos" actionLabel={canLog ? 'Add photo' : undefined} onAction={canLog ? () => router.push(`/invert/add-photo?id=${id}` as any) : undefined}>
        {photos.length === 0 ? (
          <Text style={[s.empty, { color: colors.textTertiary }]}>No photos yet.</Text>
        ) : (
          <>
            <FlatList horizontal data={photos} keyExtractor={(p) => p.id} showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: SPACING.sm }}
              renderItem={({ item, index }) => {
                const isHero = invert.photo_url === item.url;
                return (
                  <TouchableOpacity activeOpacity={0.8} onPress={() => setViewerIndex(index)} onLongPress={canKeep ? () => handlePhotoLongPress(item) : undefined} accessibilityRole="imagebutton" accessibilityLabel={isHero ? 'Hero photo. Opens full screen.' : 'Photo. Opens full screen.'}>
                    <Image source={{ uri: getImageUrl(item.thumbnail_url ?? item.url) }} style={styles.photoThumb} />
                    {/* Visible manage control. Tap-to-view is the right default,
                        but "set as hero" and "delete" were reachable only by
                        long-press, so a keeper who wanted to change their hero
                        photo had no way to discover it. Nested Touchable — the
                        inner responder wins, so this doesn't also open the
                        viewer. */}
                    {canKeep && <TouchableOpacity
                      style={styles.photoManage}
                      onPress={() => handlePhotoLongPress(item)}
                      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                      accessibilityRole="button"
                      accessibilityLabel="Photo options"
                      accessibilityHint="Set as hero photo or delete"
                    >
                      <MaterialCommunityIcons name="dots-horizontal" size={16} color="#fff" />
                    </TouchableOpacity>}
                    {isHero && (
                      <View style={styles.heroTag}>
                        <MaterialCommunityIcons name="star" size={11} color="#fff" />
                        <Text style={styles.heroTagText}>Hero</Text>
                      </View>
                    )}
                  </TouchableOpacity>
                );
              }} />
            <Text style={[s.empty, { color: colors.textTertiary, fontStyle: 'normal' }]}>{canKeep ? 'Tap to view full screen. Long-press to set as hero or delete.' : 'Tap to view full screen.'}</Text>
            {photos.length >= 2 && (
              <TouchableOpacity
                onPress={() => setTimelineOpen(true)}
                style={s.timelineBtn}
                accessibilityRole="button"
                accessibilityLabel="Photo timeline"
                accessibilityHint="Every photo in date order, grouped by molt"
              >
                <MaterialCommunityIcons name="timeline-clock-outline" size={18} color={colors.primary} />
                <Text style={[TYPE.bodyStrong, { color: colors.primary }]}>Photo timeline</Text>
              </TouchableOpacity>
            )}
          </>
        )}
      </Section>
      </View>

      </ScrollView>

      {/* Pinned action bar. Inverts had NO quick-log affordance at all — the
          only way to record a scorpion feeding was to scroll until you found
          the "Log feeding" text link on the Feedings section. The tarantula
          screen has had this bar all along; the split is why it never crossed
          over. Labels stay identical across taxa so muscle memory transfers.
          Safe-area inset or it overhangs the Android nav bar. */}
      {canLog && <View
        style={[
          styles.actionBar,
          { paddingBottom: insets.bottom + SPACING.sm, borderTopColor: colors.border },
        ]}
      >
        {([
          { icon: 'silverware-fork-knife', label: 'Feed', route: `/invert/add-feeding?id=${id}` },
          { icon: 'cup-water', label: 'Water', route: `/invert/add-care-log?id=${id}` },
          { icon: 'arrow-expand-vertical', label: 'Molt', route: `/invert/add-molt?id=${id}&from=detail` },
          { icon: 'layers-outline', label: 'Substrate', route: `/invert/add-substrate-change?id=${id}` },
          { icon: 'camera-outline', label: 'Photo', route: `/invert/add-photo?id=${id}` },
        ] as const).map((a) => (
          <TouchableOpacity
            key={a.label}
            style={styles.actionBarItem}
            onPress={() => router.push(a.route as any)}
            accessibilityRole="button"
            accessibilityLabel={`Log ${a.label.toLowerCase()}`}
          >
            <MaterialCommunityIcons name={a.icon as any} size={20} color={colors.accent} />
            {/* Five items now share this bar rather than four, so "Substrate"
                has ~72dp on a narrow phone. Clamp to one line: ellipsis is
                recoverable, a wrapped label that changes the bar's height
                shifts every other tap target. */}
            <Text style={styles.actionBarLabel} numberOfLines={1}>{a.label}</Text>
          </TouchableOpacity>
        ))}
      </View>}

      {/* `resource="inverts"` — PUT /inverts/{id} takes the same two pause
          fields and works for every taxon, so this no longer has to be the
          tarantula screen's exclusive feature. */}
      <PauseFeedingSheet
        visible={pauseOpen}
        onClose={() => setPauseOpen(false)}
        tarantulaId={id!}
        resource="inverts"
        tarantulaName={headerTitle}
        currentReason={feedingStats?.feeding_paused_reason ?? null}
        currentUntil={feedingStats?.feeding_paused_until ?? null}
        onChange={fetchAll}
      />

      {/* Counts come from the fetch this screen already ran, so the sheet's
          key line ("her 41 feedings, 9 molts and 12 photos stay") costs no
          extra request. */}
      <OverflowMenuSheet
        visible={menuOpen}
        title={headerTitle}
        rows={overflowRows}
        onClose={() => setMenuOpen(false)}
      />

      <FeedingCadenceSheet
        visible={cadenceOpen}
        invertId={id!}
        current={invert.feeding_interval_days ?? null}
        derivedDays={feedingStats?.interval_days ?? null}
        derivedSource={feedingStats?.interval_source ?? null}
        onClose={() => setCadenceOpen(false)}
        onSaved={fetchAll}
      />

      <MarkDiedSheet
        visible={diedOpen}
        onClose={() => setDiedOpen(false)}
        invertId={id!}
        name={headerTitle}
        sex={invert.sex}
        counts={{ feedings: feedings.length, molts: molts.length, photos: photos.length }}
        onDone={() => { setDiedOpen(false); fetchAll(); }}
      />

      <QRSheet
        visible={qrOpen}
        onClose={() => setQrOpen(false)}
        tarantulaId={id!}
        resource="inverts"
        tarantulaName={headerTitle}
        scientificName={invert.scientific_name}
        onPhotoAdded={fetchAll}
      />

      {timelineOpen && photos.length >= 2 && (
        <PhotoTimeline
          visible
          onClose={() => setTimelineOpen(false)}
          animalName={invertDisplayName(invert)}
          taxon={invert.taxon}
          currentInstar={invert.current_instar}
          photos={photos}
          molts={molts}
          onSetDate={canKeep ? handleSetPhotoDate : undefined}
        />
      )}

      <PhotoViewer
        visible={viewerIndex !== null}
        photos={photos as any}
        initialIndex={viewerIndex ?? 0}
        onClose={() => setViewerIndex(null)}
      />
    </View>
  );
}

/**
 * A history row's second line: the keeper's note, cut off at three lines with
 * "More" to read the rest. The control is its own touch target, so tapping it
 * does not open the row's edit menu. Module scope (see CollapsibleRow).
 */
function TimelineSubtitle({ text, style, linkColor }: { text: string; style: any; linkColor: string }) {
  const [open, setOpen] = useState(false);
  const long = isLongSubtitle(text);
  return (
    <View>
      <Text style={style} numberOfLines={open ? undefined : NOTE_CLAMP_LINES}>{text}</Text>
      {long ? (
        <TouchableOpacity
          onPress={() => setOpen((v) => !v)}
          hitSlop={{ top: 6, bottom: 6, left: 6, right: 12 }}
          accessibilityRole="button"
          accessibilityLabel={open ? 'Show less of this note' : 'Show the whole note'}
        >
          <Text style={[TYPE.caption, { color: linkColor, marginTop: 2 }]}>{open ? 'Less' : 'More'}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

/** "feedings, molts and photos" */
function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** Two optional lines as one subtitle — the keeper's note, then who logged it. */
function joinLines(...parts: (string | null | undefined)[]): string | undefined {
  const kept = parts.filter((p): p is string => !!p && !!p.trim());
  return kept.length ? kept.join('\n') : undefined;
}

function fmtSex(sex: Invert['sex']): string { if (!sex || sex === 'unknown') return '—'; return sex.charAt(0).toUpperCase() + sex.slice(1); }
// Routes through parseLocalDate. A bare "YYYY-MM-DD" from a DATE column is
// parsed by `new Date()` as UTC midnight, and toLocaleDateString then rewinds
// it a day for everyone west of Greenwich — so a substrate change dated the
// 28th printed as the 27th for every keeper in the Americas. The helper in
// utils/date has anchored pure dates to the local calendar since it was
// written; these local copies simply never used it.
function fmtDate(iso: string): string {
  const d = parseLocalDate(iso);
  return d ? d.toLocaleDateString() : iso;
}

/**
 * Relative date for timeline rows — "Today" / "3d ago" / "2mo ago".
 *
 * Calendar-day based, in the keeper's own zone. A raw millisecond delta
 * flips "today" to "1d ago" at UTC midnight rather than theirs, which reads
 * as broken to anyone who isn't on UTC.
 */
function fmtRelative(iso: string): string {
  try {
    // parseLocalDate, not new Date(): a date-only value ('2026-09-29') parses
    // to UTC midnight, which west of Greenwich is the PREVIOUS evening — so a
    // substrate change logged today read "Yesterday".
    const then = parseLocalDate(iso);
    if (!then) return '';
    const a = new Date(then.getFullYear(), then.getMonth(), then.getDate());
    const n = new Date();
    const b = new Date(n.getFullYear(), n.getMonth(), n.getDate());
    const days = Math.round((b.getTime() - a.getTime()) / 86400000);
    if (days <= 0) return 'Today';
    if (days === 1) return 'Yesterday';
    if (days < 7) return `${days}d ago`;
    if (days < 60) return `${Math.floor(days / 7)}w ago`;
    if (days < 365) return `${Math.floor(days / 30)}mo ago`;
    return `${Math.floor(days / 365)}y ago`;
  } catch {
    return fmtDate(iso);
  }
}

/** One row in the merged timeline, whatever kind of log produced it. */
// A fourth KIND, not a fourth section. ADR-013 already merged this screen's
// logs into one History list, so events join the merge — the Event chip is
// what stops three rows a year drowning in 38 feedings. Filtering, not
// placement, is the answer on a merged screen.
type TimelineKind = 'feeding' | 'molt' | 'substrate' | 'event' | 'care';
/** What an in-place action can have changed — see refreshSlices. */
type DetailSlice = 'invert' | 'feedings' | 'feedingStats' | 'molts' | 'growth' | 'substrate' | 'photos' | 'events' | 'care';
interface TimelineEntry {
  id: string;
  kind: TimelineKind;
  /** ISO timestamp OR a bare YYYY-MM-DD. The distinction matters — see
   *  timelineOrder. */
  at: string;
  /** Sentence, not a label — "Ate a cricket" beats "Feeding · accepted". */
  title: string;
  /** Right-aligned outcome or delta. */
  trailing?: string;
  /** Optional second line. Events carry the keeper's own words, which are
   *  usually the most useful thing in the row. */
  subtitle?: string;
  trailingTone?: 'good' | 'bad' | 'muted';
  /** Whether the viewer may edit/delete it (co-keepers: loggers only their own). */
  canChange: boolean;
  onEdit: () => void;
  onDelete: () => void;
}

/** Does this row carry a real clock time, or only a calendar date?
 *
 *  feeding_logs.fed_at and molt_logs.molted_at are timestamps. But
 *  substrate_changes.changed_at and animal_events.occurred_at are DATE columns,
 *  and `new Date('2026-06-28')` parses to midnight UTC.
 */
function hasClockTime(at: string): boolean {
  return at.includes('T');
}

/**
 * Newest first, with an honest same-day rule.
 *
 * THIS WAS A LIVE BUG. The sort was `new Date(b.at) - new Date(a.at)` with no
 * tiebreak, so a date-only substrate change parsed to midnight and therefore
 * sorted ABOVE every feeding on the same day — including one recorded at 14:20.
 * The screen stated an order of events it had no basis for, which is worse than
 * declining to: a keeper reading a stuck molt and a substrate change on one day
 * would draw a causal conclusion from an artefact of parsing.
 *
 * Now: compare calendar day first. Within a day, a row that knows its time
 * beats one that doesn't, and two timed rows compare on the clock. A date-only
 * row sinks to the bottom of its day — "sometime that day" is what we actually
 * know, and the bottom is where it makes the fewest false claims.
 */
/** The keeper's calendar day for a value. Slicing a UTC timestamp gives the
 *  UTC day — a 9pm feeding in Tennessee would land on tomorrow. */
function localDayKey(at: string): string {
  const d = parseLocalDate(at);
  if (!d) return at.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function timelineOrder(a: TimelineEntry, b: TimelineEntry): number {
  const dayA = localDayKey(a.at);
  const dayB = localDayKey(b.at);
  if (dayA !== dayB) return dayA < dayB ? 1 : -1;

  const timedA = hasClockTime(a.at);
  const timedB = hasClockTime(b.at);
  if (timedA !== timedB) return timedA ? -1 : 1;
  if (!timedA) return 0; // both date-only: leave insertion order alone

  return new Date(b.at).getTime() - new Date(a.at).getTime();
}

/**
 * Collapsed detail row with a preview.
 *
 * Husbandry, provenance, growth, transfer and notes are reference material —
 * a keeper opens this screen to feed an animal or check when it last molted,
 * not to re-read its substrate depth. Fully expanded they pushed the timeline
 * (the part that changes) most of a screen down. The preview means collapsing
 * them doesn't hide the answer when the answer is one line: "Coco fibre · 3in"
 * is the whole husbandry summary most of the time.
 *
 * Hoisted to module scope on purpose. A component defined inside the screen
 * function is a new component TYPE on every render, which unmounts its subtree
 * — the bug that once ate keystrokes in the collection search field.
 */
function CollapsibleRow({
  icon, title, preview, expanded, onToggle, colors, children,
}: {
  icon: string;
  title: string;
  preview?: string | null;
  expanded: boolean;
  onToggle: () => void;
  colors: ReturnType<typeof useTheme>['colors'];
  children: React.ReactNode;
}) {
  return (
    <View style={{
      marginHorizontal: SPACING.lg,
      marginVertical: SPACING.xs,
      borderRadius: 13,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      overflow: 'hidden',
    }}>
      <TouchableOpacity
        onPress={onToggle}
        style={{ flexDirection: 'row', alignItems: 'center', gap: SPACING.md, paddingVertical: 11, paddingHorizontal: 14 }}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={preview ? `${title}. ${preview}` : title}
        accessibilityHint={expanded ? 'Collapses this section.' : 'Expands this section.'}
      >
        <MaterialCommunityIcons name={icon as any} size={18} color={colors.accent} />
        <View style={{ flex: 1 }}>
          <Text style={[TYPE.bodyStrong, { color: colors.textPrimary }]}>{title}</Text>
          {!expanded && preview ? (
            <Text style={[TYPE.caption, { color: colors.textTertiary }]} numberOfLines={1}>{preview}</Text>
          ) : null}
        </View>
        <MaterialCommunityIcons
          name={expanded ? 'chevron-up' : 'chevron-down'}
          size={20}
          color={colors.textTertiary}
        />
      </TouchableOpacity>
      {expanded ? (
        <View style={{ paddingHorizontal: 14, paddingBottom: 14 }}>{children}</View>
      ) : null}
    </View>
  );
}

// Icon names verified against the installed MaterialCommunityIcons glyphmap —
// an unknown name renders an empty box with no warning.
const TIMELINE_META: Record<TimelineKind, { icon: string; label: string }> = {
  feeding: { icon: 'silverware-fork-knife', label: 'Feed' },
  molt: { icon: 'arrow-expand-vertical', label: 'Molt' },
  substrate: { icon: 'layers-outline', label: 'Sub' },
  event: { icon: 'alert-circle-outline', label: 'Event' },
  care: { icon: 'cup-water', label: 'Water' },
};
function hasHusbandry(s: Invert): boolean {
  return Boolean(s.enclosure_type || s.enclosure_size || s.substrate_type || s.substrate_depth || s.target_temp_min || s.target_temp_max || s.target_humidity_min || s.target_humidity_max);
}

// Thin wrappers that preserve this screen's call sites while delegating to
// the shared, preset-aware primitives (ADR-007). `colors` on InfoRow is now
// unused — the shared primitive reads theme itself — but kept in the
// signature so the many call sites don't need touching.
function Section({ title, actionLabel, onAction, children }: { title: string; actionLabel?: string; onAction?: () => void; children: React.ReactNode }) {
  return (
    <SectionCard title={title} actionLabel={actionLabel} onAction={onAction}>
      {children}
    </SectionCard>
  );
}

function InfoRow({ label, value }: { label: string; value: string; colors?: ReturnType<typeof useTheme>['colors'] }) {
  return <UIInfoRow label={label} value={value} />;
}

// NB: `LogSection` was deleted here along with the three lists that used it.
// One merged History section replaced Feedings / Molts / Substrate changes,
// so there's nothing left that renders a per-type log list.

const s = StyleSheet.create({
  timelineBtn: { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs, alignSelf: 'flex-start', paddingVertical: SPACING.xs },
  // End of record (design handoff 14.1). Neutral by design: surfaceElevated
  // fill with a plain border, never colors.primary (a user-chosen accent
  // shouldn't celebrate this) and never colors.error (red means destructive
  // everywhere else, and marking a death destroys nothing).
  endOfRecordBtn: {
    paddingVertical: 13,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  endOfRecordBtnText: { fontSize: 15, fontWeight: '600' },
  endOfRecordDivider: {
    borderTopWidth: 1,
    marginTop: SPACING.md,
    marginBottom: SPACING.sm,
  },

  empty: { ...TYPE.label, fontStyle: 'italic' },
});

const makeStyles = (colors: ReturnType<typeof useTheme>['colors']) =>
  StyleSheet.create({
    partialFail: {
      marginHorizontal: SPACING.lg,
      marginTop: SPACING.md,
      padding: SPACING.md,
      borderWidth: 1,
      borderRadius: SPACING.md,
      gap: SPACING.xs,
    },
    partialFailRetry: { alignSelf: 'flex-start', minHeight: 44, justifyContent: 'center' },
    // Death treatment — one mark, replacing 💀 / ✝️ / ☠. A filled dot reads as
    // a full stop: neutral, secular, carrying no opinion about how anyone
    // should feel. Slate, never colors.error.
    timelineSubtitle: {
      ...TYPE.label, color: colors.textTertiary, marginTop: 2,
    },
    diedCard: {
      marginHorizontal: 16, marginTop: 12, marginBottom: 4, padding: 16,
      borderRadius: 14, borderWidth: 1, borderColor: colors.border,
      backgroundColor: colors.surface, gap: 6,
    },
    diedHeadRow: { flexDirection: 'row', alignItems: 'center', gap: 9 },
    diedDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: '#64748b' },
    diedTitle: { fontSize: 16, fontWeight: '700', color: colors.textPrimary },
    // Flat, deliberately. Tenure turns maudlin the moment it's decorated —
    // no icon, no larger type than the row around it.
    diedTenure: { fontSize: 13, color: colors.textSecondary },
    diedBody: { fontSize: 13, lineHeight: 20, color: colors.textSecondary, marginTop: 2 },
    diedNotes: {
      fontSize: 13, lineHeight: 20, color: colors.textTertiary,
      fontStyle: 'italic', marginTop: 2,
    },
    diedActions: { flexDirection: 'row', gap: 20, marginTop: 8 },
    diedAction: { fontSize: 14, fontWeight: '600', color: colors.textSecondary },
    flex: { flex: 1, backgroundColor: colors.background },
    center: { alignItems: 'center', justifyContent: 'center' },
    // Clears the pinned action bar — content used to end flush with the
    // screen bottom, so the last section sat under the bar.
    scroll: { paddingBottom: 96 },
    actionBar: {
      flexDirection: 'row',
      borderTopWidth: StyleSheet.hairlineWidth,
      backgroundColor: colors.surface,
      paddingTop: SPACING.sm,
    },
    actionBarItem: { flex: 1, alignItems: 'center', gap: 3, paddingVertical: 2 },
    actionBarLabel: { ...TYPE.caption, color: colors.textSecondary, fontWeight: '600' },
    hero: { position: 'relative', height: 214, justifyContent: 'flex-end' },
    heroImage: { ...StyleSheet.absoluteFillObject, width: undefined, height: undefined },
    heroPlaceholder: { backgroundColor: colors.surfaceElevated, alignItems: 'center', justifyContent: 'center' },
    heroActions: {
      position: 'absolute',
      left: SPACING.md,
      right: SPACING.md,
      flexDirection: 'row',
      alignItems: 'center',
      gap: SPACING.sm,
    },
    heroButton: {
      width: 38,
      height: 38,
      borderRadius: 19,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: 'rgba(10,10,15,0.55)',
    },
    photoCountChip: {
      position: 'absolute',
      right: SPACING.md,
      bottom: 76,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 9,
      backgroundColor: 'rgba(10,10,15,0.62)',
    },
    photoCountText: { ...TYPE.caption, color: '#fff', fontWeight: '700' },
    heroCaption: { paddingHorizontal: SPACING.lg, paddingBottom: SPACING.md, gap: 2 },
    heroNameRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
    heroName: { ...TYPE.title, color: '#fff', flexShrink: 1 },
    heroSubtitleRow: { flexDirection: 'row', alignItems: 'center', gap: 4, flexWrap: 'wrap' },
    heroScientific: { ...TYPE.label, color: 'rgba(255,255,255,0.86)', fontStyle: 'italic' },
    heroMeta: { ...TYPE.label, color: 'rgba(255,255,255,0.72)' },
    heroLink: { textDecorationLine: 'underline' },
    logRowTitle: { ...TYPE.bodyStrong, color: colors.textPrimary, flex: 1 },
    logRowMeta: { ...TYPE.caption, color: colors.textTertiary },
    feedHead: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md },
    feedIcon: { width: 42, height: 42, borderRadius: 13, alignItems: 'center', justifyContent: 'center' },
    feedHeadline: { ...TYPE.bodyStrong, fontWeight: '700' },
    feedDetail: { ...TYPE.caption, color: colors.textTertiary, marginTop: 2 },
    feedActions: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginTop: SPACING.md },
    // Quiet by design — an offer, not a call to action. It sits below a red
    // overdue headline and must not compete with the Fed button beside it.
    cadenceOffer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: SPACING.xs,
      marginTop: SPACING.md,
      paddingTop: SPACING.sm,
      borderTopWidth: 1,
    },
    cadenceOfferText: { ...TYPE.caption, flex: 1 },
    feedPrimary: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      paddingVertical: 11,
      borderRadius: 12,
    },
    feedPrimaryText: { ...TYPE.bodyStrong, color: '#fff', fontWeight: '700' },
    feedSecondary: {
      width: 44,
      height: 44,
      borderRadius: 12,
      borderWidth: 1,
      alignItems: 'center',
      justifyContent: 'center',
    },
    timelineChips: { flexDirection: 'row', gap: 7, marginBottom: SPACING.sm, flexWrap: 'wrap' },
    timelineChip: { paddingHorizontal: 11, paddingVertical: 6, borderRadius: 10, borderWidth: 1 },
    timelineChipText: { ...TYPE.caption, fontWeight: '600' },
    timelineRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: SPACING.sm,
      paddingVertical: 9,
      paddingHorizontal: 12,
      borderRadius: 13,
      marginBottom: 6,
    },
    timelineIcon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
    timelineTitle: { ...TYPE.bodyStrong, color: colors.textPrimary },
    timelineDate: { ...TYPE.caption, color: colors.textTertiary },
    timelineTrailing: { ...TYPE.caption, fontWeight: '700' },
    timelineMore: { ...TYPE.label, fontWeight: '700' },
    breedRow: { paddingVertical: SPACING.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
    photoThumb: { width: 96, height: 96, borderRadius: 8, backgroundColor: colors.surfaceElevated },
    heroTag: { position: 'absolute', top: 6, left: 6, flexDirection: 'row', alignItems: 'center', gap: 2, backgroundColor: 'rgba(0,0,0,0.65)', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 },
    heroTagText: { ...TYPE.caption, color: '#fff' },
    photoManage: {
      position: 'absolute',
      bottom: 4,
      right: 4,
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: 'rgba(0,0,0,0.65)',
    },
    notes: { ...TYPE.body, color: colors.textSecondary },
    errorText: { ...TYPE.body, color: colors.textPrimary, marginBottom: SPACING.lg },
    retryButton: { paddingVertical: SPACING.sm, paddingHorizontal: SPACING.lg, backgroundColor: colors.primary, borderRadius: 8 },
    retryText: { ...TYPE.bodyStrong, color: '#fff' },
  });

export default withErrorBoundary(InvertDetailScreen);
