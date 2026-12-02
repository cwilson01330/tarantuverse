import React from 'react';
import { Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';

import { useTheme } from '../contexts/ThemeContext';
import { TYPE } from '../theme/type';
import { NOT_AVAILABLE_OFFLINE } from '../lib/offline/copy';

/**
 * Shown instead of a spinner or an error when a screen's data failed to load
 * offline AND this phone has no copy of it. A real server error (404, 500...)
 * never lands here; screens keep their usual error for those.
 */
export function NotAvailableOffline({
  onRetry,
  onBack,
  style,
}: {
  onRetry?: () => void;
  /** For pushed screens with no header of their own (iOS has no back key). */
  onBack?: () => void;
  style?: StyleProp<ViewStyle>;
}) {
  const { colors, layout } = useTheme();
  const SPACING = layout.spacing;
  const button = {
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.sm,
    borderRadius: layout.radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
  };
  return (
    <View
      style={[
        { flex: 1, alignItems: 'center', justifyContent: 'center', padding: SPACING.xl, gap: SPACING.md },
        style,
      ]}
    >
      <MaterialCommunityIcons name="cloud-off-outline" size={40} color={colors.textTertiary} />
      <Text accessibilityRole="header" style={[TYPE.subheading, { color: colors.textPrimary, textAlign: 'center' }]}>
        {NOT_AVAILABLE_OFFLINE}
      </Text>
      {onRetry ? (
        <TouchableOpacity
          onPress={onRetry}
          accessibilityRole="button"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={button}
        >
          <Text style={[TYPE.label, { color: colors.primary }]}>Try again</Text>
        </TouchableOpacity>
      ) : null}
      {onBack ? (
        <TouchableOpacity
          onPress={onBack}
          accessibilityRole="button"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={button}
        >
          <Text style={[TYPE.label, { color: colors.textSecondary }]}>Go back</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export default NotAvailableOffline;
