/**
 * "1 entry couldn't be saved" (offline mode spec section 4). Lists the
 * entries the server refused when they were sent later (the animal died or
 * was transferred on another phone, it no longer exists, a co-keeper lost
 * logging rights ...), each with the server's own message and a Dismiss
 * button. Nothing the keeper logged disappears without them seeing it here.
 *
 * Renders nothing while the list is empty. Mounted on Home (the dashboard).
 * Mirrors apps/mobile/src/components/OutboxNotice.tsx; HV theme (dark-first,
 * `danger` for the warning colour).
 */
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';

import { useTheme } from '../contexts/ThemeContext';
import { TYPE } from '../theme/type';
import { usePendingLogs } from '../lib/offline/usePendingLogs';
import { describeEntry, entryLabel, rejectedNoticeTitle } from '../lib/offline/pending';

export function OutboxNotice({ nameFor }: { nameFor?: (animalId: string) => string | null | undefined }) {
  const { colors, layout } = useTheme();
  const { rejected, dismiss } = usePendingLogs();
  if (rejected.length === 0) return null;
  const title = rejectedNoticeTitle(rejected.length);
  const SPACING = layout.spacing;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: colors.surface,
          borderColor: colors.danger,
          borderRadius: layout.radius.lg,
          paddingHorizontal: SPACING.lg,
          paddingTop: SPACING.md,
          paddingBottom: SPACING.xs,
          marginBottom: SPACING.md,
        },
      ]}
    >
      <View style={[styles.header, { gap: SPACING.sm, marginBottom: SPACING.sm }]}>
        <MaterialCommunityIcons name="alert-circle-outline" size={18} color={colors.danger} />
        <Text style={[TYPE.subheading, styles.flex, { color: colors.textPrimary }]} accessibilityRole="header">
          {title}
        </Text>
      </View>
      {rejected.map((e) => {
        const what = describeEntry(e, entryLabel(e, nameFor));
        return (
          <View
            key={e.id}
            style={[styles.row, { borderTopColor: colors.border, gap: SPACING.md, paddingVertical: SPACING.sm }]}
          >
            <View style={styles.flex}>
              <Text style={[TYPE.bodyStrong, { color: colors.textPrimary }]} numberOfLines={1}>
                {what}
              </Text>
              <Text style={[TYPE.caption, { color: colors.textSecondary }]}>{e.message}</Text>
            </View>
            <TouchableOpacity
              onPress={() => dismiss(e.id)}
              style={[
                styles.dismiss,
                {
                  borderColor: colors.border,
                  borderRadius: layout.radius.xl,
                  paddingHorizontal: SPACING.md,
                  paddingVertical: SPACING.xs,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Dismiss: ${what}. ${e.message}`}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Text style={[TYPE.label, { color: colors.textSecondary }]}>Dismiss</Text>
            </TouchableOpacity>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1 },
  header: { flexDirection: 'row', alignItems: 'center' },
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', borderTopWidth: 1 },
  dismiss: { borderWidth: 1 },
});

export default OutboxNotice;
