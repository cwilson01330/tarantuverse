/**
 * Collection grid card — one component for every taxon.
 *
 * WHY THIS EXISTS
 * ---------------
 * `(tabs)/collection.tsx` had FIVE near-identical card renderers
 * (renderTarantula / renderScorpion / renderCentipede / renderWhipSpider /
 * renderInvert) that had already drifted apart: some showed a feeding badge,
 * some didn't; some rendered the sex chip for 'unknown', some skipped it.
 * Any change to the card had to be made five times, which is exactly how the
 * drift happened. One component, five call sites.
 *
 * DESIGN (handoff screen 2)
 * -------------------------
 * - Photo is `aspectRatio: 4/5`, not a fixed 150pt — animals are portrait.
 * - AT MOST TWO OVERLAYS. The old card stacked four (feeding pill, premolt
 *   badge, sex chip, taxon glyph) and two of them collided: premolt and taxon
 *   glyph were both pinned `bottom/left: 8`. Worse, the taxon glyph duplicated
 *   the placeholder emoji rendered directly behind it. Feeding status moved
 *   OUT of the photo into a real footer, where it can be a sentence.
 * - The body drops its third line. The card printed the common name in the
 *   title AND again below it for most animals.
 * - Status footer reads "Fed 1d ago" / "17d overdue" / "Not yet fed" — words,
 *   not an emoji-prefixed day count.
 */
import React, { useState } from 'react';
import { View, Text, Image, TouchableOpacity, StyleSheet } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';

import { getImageUrl } from '../utils/image-url';
import { taxonMdiIcon } from '../lib/inverts';
import { feedingStatusText } from '../lib/first-feeding';
import { pauseLabel } from '../lib/post-molt';
import { quickFedAllowed } from '../lib/offline/pending';
import { TYPE } from '../theme/tokens';

/** Fully rounded pill (not a themed card radius). */
const PILL_RADIUS = 999;

export interface AnimalCardFeeding {
  /** null / undefined = never fed (or no ACCEPTED feeding). Not the same as 0. */
  daysSince?: number | null;
  isOverdue?: boolean;
  isPaused?: boolean;
  /** From /inverts/feeding-status: reminders are paused after a molt until this day (YYYY-MM-DD). */
  postMoltPauseUntil?: string | null;
  /** Recommended days between feedings, from /inverts/feeding-status. Needed to
   *  say how far PAST DUE an animal is; without it the card says "Overdue"
   *  rather than guessing a number. */
  intervalDays?: number | null;
  /** From /inverts/feeding-status: due for a first meal that was never logged. */
  needsFirstFeeding?: boolean;
}

export interface AnimalCardProps {
  displayName: string;
  scientificName?: string | null;
  photoUrl?: string | null;
  /** 'male' | 'female' | 'unknown' | undefined */
  sex?: string | null;
  taxon: string;
  feeding?: AnimalCardFeeding;
  /** "L5" style stage chip (jumping spiders etc.). Shown in the footer row, not on the photo. */
  stageChip?: string | null;
  /** "Mature · 3 mo". Shown in the footer row. */
  matureBadge?: string | null;
  /** Renders the premolt pill. Only pass true when a prediction is active. */
  premolt?: boolean;
  /** A feeding logged offline that is waiting to send (offline outbox):
   *  `label` is "Fed · waiting to send" / "Refused · waiting to send". `fed`
   *  hides the due / overdue status line - the phone never works out due
   *  dates, it only stops calling a just-fed animal overdue. */
  pendingFeeding?: { label: string; fed: boolean } | null;
  /** Marks this as something other than a single animal — currently "Colony".
   *
   *  When set, the sex chip is suppressed (a colony has no one sex) and this
   *  label takes its place, with `countLabel` shown opposite. Colonies used to
   *  have a hand-rolled card built on the pre-AnimalCard styles, which is why
   *  they read as second-class next to the animals in the same grid. A tarantula
   *  communal is a first-class entry in a collection and should look like one. */
  kindLabel?: string;
  /** Population, e.g. "11" or "≈11". Only meaningful alongside kindLabel. */
  countLabel?: string;
  onPress: () => void;
  onLongPress?: () => void;
  /** Logs an accepted feeding for this animal, today.
   *
   *  Restores the path a keeper reported losing (2026-07-28): "I liked the
   *  simplicity of going to the collection and logging feedings that way."
   *  The capability never went away — it moved behind a long press, which is
   *  invisible. Feeding Day remains the batch flow; this is the one-off. */
  onQuickFeed?: () => void;
  /** Logs a REFUSED feeding for this animal, today.
   *
   *  Exists because the app was structurally collecting the wrong signal.
   *  Both one-tap paths hardcoded `accepted: true`, while logging a refusal
   *  meant opening the animal, opening the feeding form, toggling a switch
   *  and saving. Acceptances were free; refusals cost four steps.
   *
   *  Refusals are the ENTIRE behavioural input to premolt prediction — 91% of
   *  live tarantulas have no molt history, so the refusal-streak branch is the
   *  only one that can fire for them. Making the cheap tap the one the model
   *  can't use was the single biggest constraint on prediction quality. */
  onQuickRefuse?: () => void;
  /** Disables both quick buttons while a log is in flight. */
  quickFeedBusy?: boolean;
  colors: any;
  /** Extra style for the root. The default is `flex: 1, margin: 8`, which is
   *  what the collection grid relies on — it sizes columns with flex inside
   *  FlatList's `numColumns`, not with explicit widths. */
  style?: any;
}

/** Status line content + colour. Words, because "17d overdue" tells you what
 *  to do and "⚠️ 17d ago" makes you work it out. */
function feedingLine(f: AnimalCardFeeding | undefined, colors: any, mealWaiting = false) {
  if (!f) return null;
  if (f.isPaused) return { text: 'Feeding paused', color: colors.textTertiary };
  // The keeper's own pause wins above; this one is the automatic post-molt wait,
  // shown quiet like a pause — never the red overdue treatment.
  const afterMolt = pauseLabel(f.postMoltPauseUntil ?? null);
  if (afterMolt) return { text: afterMolt, color: colors.textTertiary };
  // A meal waiting to send hides only the due / overdue / days-since text
  // (the pause labels above stay): the server hasn't seen the meal yet.
  if (mealWaiting) return null;
  // No logged feeding at all: "First meal not logged" / "Due · no meal logged yet".
  // Anything else falls through to the sentences below.
  const noMeal = feedingStatusText({
    needs_first_feeding: f.needsFirstFeeding,
    is_overdue: f.isOverdue,
    days_since_last_feeding: f.daysSince,
  });
  if (noMeal) {
    return f.isOverdue && !f.needsFirstFeeding
      ? { text: noMeal, color: colors.error, strong: true }
      : { text: noMeal, color: colors.textTertiary };
  }
  if (f.daysSince === undefined || f.daysSince === null) {
    // Never fed is a real, common state for a newly added animal — say so
    // rather than rendering nothing or a phantom day count.
    return { text: 'Not yet fed', color: colors.textTertiary };
  }
  const d = f.daysSince;
  // Semantic colors come from the theme — they're immutable across aesthetic
  // presets, but they still differ between light and dark mode (#ef4444 vs
  // #dc2626), so hardcoding the dark value washes out on a light background.
  if (f.isOverdue) {
    // `d` is days SINCE FEEDING, not days PAST DUE. Rendering it as
    // "20d overdue" for an animal on an 18-day cadence overstates it by the
    // whole interval — it's 2 days late, not 20. With the interval we can say
    // it properly; without one, don't invent a number.
    const past = f.intervalDays != null ? d - f.intervalDays : null;
    return {
      text: past == null ? 'Overdue' : past > 0 ? `${past}d overdue` : 'Due today',
      color: colors.error,
      strong: true,
    };
  }
  if (d === 0) return { text: 'Fed today', color: colors.textSecondary };
  return { text: `Fed ${d}d ago`, color: colors.textSecondary };
}

export function AnimalCard({
  displayName,
  scientificName,
  photoUrl,
  sex,
  taxon,
  feeding,
  premolt,
  pendingFeeding,
  stageChip,
  matureBadge,
  kindLabel,
  countLabel,
  onPress,
  onLongPress,
  onQuickFeed,
  onQuickRefuse,
  quickFeedBusy,
  colors,
  style,
}: AnimalCardProps) {
  // A photo URL that 404s would otherwise leave an empty frame — several
  // catalog images hotlink hosts that reject non-browser clients.
  const [imgFailed, setImgFailed] = useState(false);
  const styles = makeStyles(colors);
  const status = feedingLine(feeding, colors, !!pendingFeeding?.fed);
  const showPhoto = !!photoUrl && !imgFailed;
  // Like Home: no one-tap buttons while "Fed · waiting to send" shows, so a
  // second tap can't become a second meal. Refused goes too: alone it would
  // stretch into the spot where Fed was, and a stray refusal feeds premolt.
  const quickAllowed = quickFedAllowed(pendingFeeding);
  const quickFeed = quickAllowed ? onQuickFeed : undefined;
  const quickRefuse = quickAllowed ? onQuickRefuse : undefined;

  const sexKnown = sex === 'male' || sex === 'female';
  const a11ySex = sexKnown ? sex : 'unknown sex';

  return (
    <TouchableOpacity
      style={[styles.card, style]}
      onPress={onPress}
      onLongPress={onLongPress}
      activeOpacity={0.85}
      accessibilityRole="button"
      accessibilityLabel={[
        displayName,
        scientificName ?? undefined,
        a11ySex,
        status?.text,
        pendingFeeding?.label,
        stageChip,
        matureBadge,
      ]
        .filter(Boolean)
        .join(', ')}
      accessibilityHint={
        onLongPress
          ? "Opens this animal's detail page. Long press for quick actions."
          : "Opens this animal's detail page."
      }
    >
      <View style={styles.photo}>
        {showPhoto ? (
          <Image
            source={{ uri: getImageUrl(photoUrl!) }}
            style={StyleSheet.absoluteFill as any}
            resizeMode="cover"
            onError={() => setImgFailed(true)}
            accessibilityElementsHidden
            importantForAccessibility="no"
          />
        ) : (
          <View style={styles.placeholder} accessibilityElementsHidden importantForAccessibility="no">
            <MaterialCommunityIcons
              name={taxonMdiIcon(taxon) as any}
              size={38}
              color={colors.textTertiary}
            />
          </View>
        )}

        {/* Overlay 1 — sex, top right. Rendered for unknown too, because a
            keeper who hasn't sexed an animal yet still wants to see that at a
            glance; it just uses the neutral treatment.
            Suppressed for colonies: a group has no single sex, so the slot
            carries the kind label instead. */}
        {kindLabel ? (
          <View style={styles.kindChip}>
            <Text style={styles.kindChipText}>{kindLabel}</Text>
          </View>
        ) : (
        <View
          style={[
            styles.sexChip,
            sex === 'female'
              ? { backgroundColor: colors.female }
              : sex === 'male'
              ? { backgroundColor: colors.male }
              : { backgroundColor: 'rgba(10,10,15,0.7)' },
          ]}
        >
          <MaterialCommunityIcons
            name={
              sex === 'female'
                ? 'gender-female'
                : sex === 'male'
                ? 'gender-male'
                : 'help-circle-outline'
            }
            size={14}
            color="#fff"
          />
        </View>
        )}

        {/* Population count, top left — the equivalent "at a glance" number
            for a colony that days-since-fed is for an animal. */}
        {!!countLabel && (
          <View style={styles.countChip}>
            <Text style={styles.countChipText}>{countLabel}</Text>
          </View>
        )}

        {/* Overlay 2 — premolt, bottom left, ONLY when active. This used to
            share its position with a taxon glyph that duplicated the
            placeholder behind it. */}
        {premolt && (
          <View style={styles.premoltPill}>
            <MaterialCommunityIcons name="butterfly-outline" size={11} color="#fff" />
            <Text style={styles.premoltText}>Premolt</Text>
          </View>
        )}
      </View>

      <View style={styles.body}>
        <Text style={styles.name} numberOfLines={1}>
          {displayName}
        </Text>
        {!!scientificName && (
          <Text style={styles.sci} numberOfLines={1}>
            {scientificName}
          </Text>
        )}

        {(!!status || !!pendingFeeding || !!stageChip || !!matureBadge) && (
          <View style={styles.statusRow}>
            {!!status && (
              <>
                <View style={[styles.dot, { backgroundColor: status.color }]} />
                <Text
                  style={[
                    styles.statusText,
                    { color: status.color },
                    (status as any).strong && { fontWeight: '700' },
                  ]}
                  numberOfLines={1}
                >
                  {status.text}
                </Text>
              </>
            )}
            {!!pendingFeeding && (
              <>
                <MaterialCommunityIcons name="cloud-upload-outline" size={13} color={colors.textSecondary} />
                <Text style={[styles.statusText, { color: colors.textSecondary }]} numberOfLines={1}>
                  {pendingFeeding.label}
                </Text>
              </>
            )}
            {!!stageChip && (
              <View style={styles.footChip}>
                <Text style={styles.footChipText} numberOfLines={1}>{stageChip}</Text>
              </View>
            )}
            {!!matureBadge && (
              <View style={styles.footChip}>
                <Text style={styles.footChipText} numberOfLines={1}>{matureBadge}</Text>
              </View>
            )}
          </View>
        )}

        {/* Visible one-tap logging. Nested Touchables inside the card's own
            Touchable: taps here must NOT also open the detail screen, which RN
            handles because the inner responder wins.

            ASYMMETRIC HIT SLOP, DELIBERATELY. The two buttons sit side by side
            on a dense grid, so their touch targets must not overlap — the
            facing edges get 2px, the outer edges keep 8. A mis-tap is not
            equally bad in both directions: a stray "Fed" is a wrong row in a
            log, while a stray "Refused" feeds the premolt model a symptom that
            never happened and can push an animal to "likely in premolt" on
            fabricated evidence. Refused is the one that must be hard to hit
            by accident. */}
        {(!!quickFeed || !!quickRefuse) && (
          <View style={styles.quickRow}>
            {!!quickFeed && (
              <TouchableOpacity
                style={[
                  styles.feedButton,
                  { borderColor: colors.border },
                  quickFeedBusy && { opacity: 0.5 },
                ]}
                onPress={quickFeed}
                disabled={quickFeedBusy}
                accessibilityRole="button"
                accessibilityLabel={`Log an accepted feeding for ${displayName}`}
                accessibilityState={{ disabled: !!quickFeedBusy }}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 2 }}
              >
                <MaterialCommunityIcons
                  name="silverware-fork-knife"
                  size={13}
                  color={colors.textSecondary}
                />
                <Text style={styles.feedButtonText} numberOfLines={1}>
                  {quickFeedBusy ? 'Saving…' : 'Fed'}
                </Text>
              </TouchableOpacity>
            )}

            {!!quickRefuse && (
              <TouchableOpacity
                style={[
                  styles.feedButton,
                  { borderColor: colors.border },
                  quickFeedBusy && { opacity: 0.5 },
                ]}
                onPress={quickRefuse}
                disabled={quickFeedBusy}
                accessibilityRole="button"
                accessibilityLabel={`Log a refused feeding for ${displayName}`}
                accessibilityHint="Refusals are what the premolt prediction reads."
                accessibilityState={{ disabled: !!quickFeedBusy }}
                hitSlop={{ top: 8, bottom: 8, left: 2, right: 8 }}
              >
                <MaterialCommunityIcons
                  name="food-off-outline"
                  size={13}
                  color={colors.textSecondary}
                />
                <Text style={styles.feedButtonText} numberOfLines={1}>
                  {quickFeedBusy ? 'Saving…' : 'Refused'}
                </Text>
              </TouchableOpacity>
            )}
          </View>
        )}
      </View>
    </TouchableOpacity>
  );
}

const makeStyles = (colors: any) =>
  StyleSheet.create({
    card: {
      // flex + margin, not an explicit width: the collection grid sizes its
      // two columns via FlatList `numColumns`, and the card it replaced used
      // exactly this.
      flex: 1,
      margin: 8,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      overflow: 'hidden',
    },
    photo: {
      width: '100%',
      aspectRatio: 4 / 5,
      backgroundColor: colors.surfaceElevated,
      position: 'relative',
    },
    placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center' },
    sexChip: {
      position: 'absolute',
      top: 8,
      right: 8,
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    premoltPill: {
      position: 'absolute',
      bottom: 8,
      left: 8,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 9,
      paddingVertical: 4,
      borderRadius: 9,
      backgroundColor: 'rgba(139,92,246,0.92)',
    },
    premoltText: { fontSize: 11, fontWeight: '700', color: '#fff' },

    body: { paddingHorizontal: 12, paddingTop: 11, paddingBottom: 12 },
    name: { fontSize: 15, fontWeight: '600', color: colors.textPrimary },
    sci: { fontSize: 12, fontStyle: 'italic', color: colors.textTertiary, marginTop: 1 },

    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      flexWrap: 'wrap',
      marginTop: 9,
      paddingTop: 9,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    dot: { width: 7, height: 7, borderRadius: 3.5 },
    statusText: { fontSize: 12, fontWeight: '600', flexShrink: 1 },
    footChip: {
      paddingHorizontal: 7, paddingVertical: 2, borderRadius: PILL_RADIUS,
      backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border,
    },
    footChipText: { ...TYPE.caption, fontWeight: '600', color: colors.textSecondary },
    kindChip: {
      position: 'absolute', top: 8, right: 8,
      paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999,
      backgroundColor: 'rgba(10,10,15,0.7)',
    },
    kindChipText: { fontSize: 10, fontWeight: '700', color: '#fff', letterSpacing: 0.3 },
    countChip: {
      position: 'absolute', top: 8, left: 8,
      paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999,
      backgroundColor: 'rgba(10,10,15,0.7)',
    },
    countChipText: { fontSize: 11, fontWeight: '700', color: '#fff' },
    // Both quick buttons share a row and split it evenly (`flex: 1` below).
    // "Refused" is the longer word and sets the width; equal columns keep the
    // pair from looking like a primary and a secondary action, because they
    // aren't — one is not more correct than the other.
    quickRow: { flexDirection: 'row', gap: 6 },
    feedButton: {
      flex: 1,
      marginTop: 8,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 5,
      paddingVertical: 6,
      borderRadius: 10,
      borderWidth: 1,
      // Deliberately quiet — outline, not filled. On a two-column grid a
      // filled accent button on every card competes with the photos and makes
      // the collection read as a to-do list.
      backgroundColor: 'transparent',
    },
    feedButtonText: { fontSize: 12, fontWeight: '600', color: colors.textSecondary },
  });

export default AnimalCard;
