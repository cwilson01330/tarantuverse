/**
 * Small themed toast for notification-button results (Effortless logging).
 * `showReminderToast(text)` is a module-level emitter so the notification
 * handler (which lives outside React) can raise it. Colours: ThemeContext only.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../contexts/ThemeContext';
import { TYPE } from '../theme/tokens';

/** An optional second line under the toast text, led by an icon (e.g. a
 *  camera with "Not available offline" after a molt queued offline). */
export type ToastDetail = {
  icon: keyof typeof MaterialCommunityIcons.glyphMap;
  text: string;
  /** What the icon stands for, for screen readers. */
  iconLabel?: string;
};

type Listener = (text: string, detail?: ToastDetail) => void;
const listeners = new Set<Listener>();

export function showReminderToast(text: string, detail?: ToastDetail): void {
  listeners.forEach((fn) => fn(text, detail));
}

const VISIBLE_MS = 3000;

export function ReminderToast() {
  const { colors, layout } = useTheme();
  const insets = useSafeAreaInsets();
  const [text, setText] = useState<string | null>(null);
  const [detail, setDetail] = useState<ToastDetail | null>(null);
  const opacity = useRef(new Animated.Value(0)).current;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const onShow: Listener = (t, d) => {
      if (timer.current) clearTimeout(timer.current);
      setText(t);
      setDetail(d ?? null);
      Animated.timing(opacity, { toValue: 1, duration: 150, useNativeDriver: true }).start();
      timer.current = setTimeout(() => {
        Animated.timing(opacity, { toValue: 0, duration: 200, useNativeDriver: true }).start(() => setText(null));
      }, VISIBLE_MS);
    };
    listeners.add(onShow);
    return () => {
      listeners.delete(onShow);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [opacity]);

  if (!text) return null;
  return (
    <View pointerEvents="none" style={[styles.wrap, { top: insets.top + 8 }]}>
      <Animated.View
        accessibilityRole="alert"
        accessibilityLiveRegion="polite"
        style={[
          styles.toast,
          { opacity, backgroundColor: colors.surface, borderColor: colors.border, borderRadius: layout.radius.md },
        ]}
      >
        <Text style={[styles.text, { color: colors.textPrimary }]}>{text}</Text>
        {detail ? (
          <View style={styles.detail}>
            <MaterialCommunityIcons
              name={detail.icon}
              size={16}
              color={colors.textSecondary}
              accessible={!!detail.iconLabel}
              accessibilityLabel={detail.iconLabel}
            />
            <Text style={[styles.detailText, { color: colors.textSecondary }]}>{detail.text}</Text>
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 16, right: 16, alignItems: 'center', zIndex: 1000 },
  toast: { borderWidth: 1, paddingHorizontal: 16, paddingVertical: 12, maxWidth: 480 },
  text: { ...TYPE.bodyStrong, textAlign: 'center' },
  detail: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 4 },
  detailText: { ...TYPE.body },
});
