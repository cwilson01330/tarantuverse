import React, { useEffect, useState } from 'react';
import { Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';

import { useTheme } from '../contexts/ThemeContext';
import { TYPE } from '../theme/type';
import { offlineBarText } from '../lib/offline/copy';

/**
 * Thin bar under a screen's header while any of its data came from the
 * offline read cache: "Offline · showing what you last loaded 2 h ago".
 * `since` = the oldest cached piece on screen (useScreenOffline().offlineSince);
 * null renders nothing. The age re-renders every minute while shown.
 */
export function OfflineBar({ since, style }: { since: number | null; style?: StyleProp<ViewStyle> }) {
  const { colors, layout } = useTheme();
  const SPACING = layout.spacing;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, [since]);

  if (since === null) return null;
  const text = offlineBarText(now - since);
  return (
    <View
      accessibilityRole="text"
      accessibilityLiveRegion="polite"
      accessibilityLabel={text}
      style={[
        {
          flexDirection: 'row',
          alignItems: 'center',
          gap: SPACING.sm,
          paddingHorizontal: SPACING.lg,
          paddingVertical: SPACING.xs + 2,
          backgroundColor: colors.surfaceRaised,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        },
        style,
      ]}
    >
      <MaterialCommunityIcons name="cloud-off-outline" size={16} color={colors.warning} />
      <Text style={[TYPE.caption, { flex: 1, color: colors.textSecondary }]} numberOfLines={2}>
        {text}
      </Text>
    </View>
  );
}

export default OfflineBar;
