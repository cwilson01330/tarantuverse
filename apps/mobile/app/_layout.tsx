import React, { useEffect, useRef } from 'react';
import { View, ActivityIndicator, StyleSheet } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { openRoute } from '../src/lib/open-route';
import { AuthProvider, useAuth } from '../src/contexts/AuthContext';
import { ThemeProvider, useTheme } from '../src/contexts/ThemeContext';
import { ErrorBoundary } from '../src/components/ErrorBoundary';
import { UpdateBanner } from '../src/components/UpdateBanner';
import {
  identifyUser,
  initPostHog,
  resetPostHog,
} from '../src/services/posthog';
import { ReminderToast, showReminderToast } from '../src/components/ReminderToast';
import { apiClient } from '../src/services/api';
import {
  handleNotificationResponse,
  registerReminderCategories,
  type ResponseLike,
} from '../src/services/reminder-notifications';
import {
  cleanupQuickActions,
  setupQuickActions,
} from '../src/services/quick-actions';
import {
  flushForSignedInUser,
  reminderAlreadyLogged,
  startOutboxFlushTriggers,
} from '../src/lib/offline/flushTriggers';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { persistOptions, queryClient } from '../src/lib/query/client';

/**
 * Bridges auth state into PostHog. Initializes the SDK once, then
 * identifies or resets the distinct_id whenever the user changes so a
 * single keeper resolves to the same identity across sessions and
 * across surfaces (web Tarantuverse, web Herpetoverse, mobile
 * Herpetoverse, mobile Tarantuverse — all share one PostHog project).
 */
function PostHogBridge() {
  const { user, isLoading } = useAuth();

  useEffect(() => {
    // Fire-and-forget. Subsequent calls are no-ops.
    initPostHog();
  }, []);

  useEffect(() => {
    if (isLoading) return;
    if (user?.id) {
      identifyUser(user.id, {
        email: user.email,
        username: user.username,
        display_name: user.display_name ?? undefined,
        is_admin: user.is_admin || false,
        is_superuser: user.is_superuser || false,
      });
    } else {
      resetPostHog();
    }
  }, [
    isLoading,
    user?.id,
    user?.email,
    user?.username,
    user?.display_name,
    user?.is_admin,
    user?.is_superuser,
  ]);

  return null;
}

/**
 * Registers launcher app shortcuts (long-press the icon → Add Tarantula
 * / My Collection / Feeders) and routes taps via `router.push`. The
 * service is resilient — if a build doesn't have the native module
 * linked, setup is a no-op rather than a crash.
 */
function QuickActionsBridge() {
  const router = useRouter();

  useEffect(() => {
    setupQuickActions((href) => {
      try {
        router.push(href as never);
      } catch (error) {
        console.warn('[QuickActions] push failed for', href, error);
      }
    });
    return cleanupQuickActions;
  }, [router]);

  return null;
}

/**
 * Notification taps (Effortless logging). Registers the Fed / Refused /
 * Tomorrow button sets once, turns a button tap into one API call plus a toast,
 * and routes a body tap to its deeplink. The cold-start response is handled
 * once; handled response ids are remembered so a response is never run twice.
 * Everything native is guarded - a build without the module just does nothing.
 */
function ReminderBridge() {
  const router = useRouter();
  const { token } = useAuth();
  const tokenRef = useRef<string | null>(token);
  tokenRef.current = token;
  const handled = useRef<Set<string>>(new Set());

  useEffect(() => {
    let sub: { remove: () => void } | null = null;
    let cancelled = false;

    const run = (response: ResponseLike | null | undefined) => {
      if (!response) return;
      const key = `${response.notification?.request?.identifier ?? ''}|${response.actionIdentifier}`;
      if (handled.current.has(key)) return;
      handled.current.add(key);
      void handleNotificationResponse(response, {
        post: async (invertId, body) => {
          const res = await apiClient.post(`/inverts/${invertId}/reminder-action`, body);
          return res.data;
        },
        navigate: (href) => {
          try {
            openRoute(router, href);
          } catch (error) {
            console.warn('[Reminders] navigate failed for', href, error);
          }
        },
        showToast: showReminderToast,
        isSignedIn: () => !!tokenRef.current,
        // A meal logged offline and still waiting on this phone: send it and
        // don't log the reminder's Fed / Refused on top of it.
        alreadyLogged: reminderAlreadyLogged,
        dismiss: async (notificationId) => {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const Notifications = require('expo-notifications');
          await Notifications.dismissNotificationAsync(notificationId);
        },
      });
    };

    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const Notifications = require('expo-notifications');
      void registerReminderCategories();
      sub = Notifications.addNotificationResponseReceivedListener(run);
      Promise.resolve(Notifications.getLastNotificationResponseAsync?.())
        .then((last: ResponseLike | null) => {
          if (!cancelled) run(last);
        })
        .catch(() => {});
    } catch (error) {
      console.warn('[Reminders] notification responses unavailable', error);
    }

    return () => {
      cancelled = true;
      sub?.remove();
    };
  }, [router]);

  return null;
}

/**
 * Offline outbox (spec 2026-12-01 section 4): sends entries logged without a
 * connection on app open, on return to the foreground and after requests
 * succeed again. A sign-in sends that account's held entries at once, backoff
 * or not (connection mode). Signed out = nothing is sent.
 */
function OutboxBridge() {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  useEffect(() => startOutboxFlushTriggers(), []);
  // The first run is the start-up user (app open: respects backoff); every
  // later change of user id is a sign-in (connection mode) or a sign-out.
  const firstRun = useRef(true);
  useEffect(() => {
    const appOpen = firstRun.current;
    firstRun.current = false;
    void flushForSignedInUser(userId, { appOpen });
  }, [userId]);
  return null;
}

function RootLayoutContent() {
  const { user, isLoading } = useAuth();
  const { colors } = useTheme();

  // Hold on a themed loading view (not a blank screen) until the auth check
  // finishes. AuthContext caps the wait. (Who sees the welcome screen is decided
  // at sign-in and on cold start by src/lib/onboarding.ts - this layout used to
  // run its own check whose result routed nothing.)
  if (isLoading) {
    return (
      <View
        style={[launchStyles.loading, { backgroundColor: colors.background }]}
        accessibilityLabel="Loading"
      >
        <ActivityIndicator size="large" color={colors.primary} />
      </View>
    );
  }

  return (
    <>
      <PostHogBridge />
      <QuickActionsBridge />
      <ReminderBridge />
      <OutboxBridge />
      <UpdateBanner />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="login" />
        <Stack.Screen name="register" />
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
      </Stack>
      <ReminderToast />
    </>
  );
}

export default function RootLayout() {
  // Top-level ErrorBoundary — last line of defense. Any render crash
  // that escapes the per-tab boundaries surfaces here with a "Try again"
  // button so the app isn't permanently wedged on a blank screen.
  return (
    <ErrorBoundary scope="app-root">
      {/* TanStack Query (ADR-022): one client, its pilot queries kept on the
          phone per account under rq_cache_v1. Only screens that call useQuery
          use it; everything else is unchanged. */}
      <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
        <ThemeProvider>
          <AuthProvider>
            <RootLayoutContent />
          </AuthProvider>
        </ThemeProvider>
      </PersistQueryClientProvider>
    </ErrorBoundary>
  );
}

const launchStyles = StyleSheet.create({
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
});
