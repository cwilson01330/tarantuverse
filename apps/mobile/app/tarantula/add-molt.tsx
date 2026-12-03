import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  ScrollView,
  Alert,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import DateInput from '../../src/components/DateInput';
import { apiClient } from '../../src/services/api';
import { useTheme } from '../../src/contexts/ThemeContext';
import { AppHeader } from '../../src/components/AppHeader';
import { useUnitField } from '../../src/hooks/useUnitField';
import { PostMoltPauseLine, usePostMoltPause } from '../../src/components/PostMoltPauseLine';
import { toISODateLocal } from '../../src/utils/date';
import { createTarantulaMolt } from '../../src/lib/inverts';
import { NotSavedError, notifyQueued } from '../../src/lib/offline/logs';
import { useAttemptIds } from '../../src/lib/offline/attempts';
import { showReminderToast } from '../../src/components/ReminderToast';

const MOLT_OUTCOMES = [
  { value: 'successful', label: 'Went fine', color: (c: any) => c.success ?? '#22c55e' },
  { value: 'stuck', label: 'Stuck molt', color: (c: any) => c.warning ?? '#d97706' },
  { value: 'lost_limb', label: 'Lost a limb', color: (c: any) => c.warning ?? '#d97706' },
  { value: 'fatal', label: 'Died in molt', color: (c: any) => c.error ?? '#dc2626' },
];

export default function AddMoltScreen() {
  const router = useRouter();
  // `id` is the tarantula id; `moltId` is set in edit mode and flips
  // the screen to PUT/edit semantics.
  const { id, moltId } = useLocalSearchParams<{
    id?: string;
    moltId?: string;
  }>();
  const isEdit = Boolean(moltId);
  const { colors, layout } = useTheme();
  const iconColor = layout.useGradient ? '#fff' : colors.textPrimary;
  const [moltDate, setMoltDate] = useState(new Date());
  const [premoltDate, setPremoltDate] = useState<Date | null>(null);
  // Stored in inches; typed in the keeper's units.
  const legSpanBefore = useUnitField('length');
  const legSpanAfter = useUnitField('length');
  const [weightBefore, setWeightBefore] = useState('');
  const [weightAfter, setWeightAfter] = useState('');
  const [notes, setNotes] = useState('');
  /** Molt outcome (ADR-015). This legacy screen is still reachable from the
   *  collection's quick-log action, so it needs the field too — otherwise
   *  whether a keeper could record a bad molt would depend on which entry
   *  point they happened to use. */
  const [outcome, setOutcome] = useState('');
  const [complication, setComplication] = useState('');
  const [saving, setSaving] = useState(false);
  const pause = usePostMoltPause();
  // One client_id for this form: a second press of Save, or a retry after an
  // error, can only ever leave one molt (offline outbox, double-tap fix).
  const attempts = useAttemptIds(Infinity);

  useEffect(() => {
    if (isEdit && moltId) loadExistingMolt(moltId as string);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [moltId]);

  const loadExistingMolt = async (mid: string) => {
    try {
      const response = await apiClient.get(`/molts/${mid}`);
      const m = response.data;
      if (m.molted_at) setMoltDate(new Date(m.molted_at));
      if (m.premolt_started_at) setPremoltDate(new Date(m.premolt_started_at));
      legSpanBefore.load(m.leg_span_before);
      legSpanAfter.load(m.leg_span_after);
      if (m.weight_before != null) setWeightBefore(String(m.weight_before));
      if (m.weight_after != null) setWeightAfter(String(m.weight_after));
      setNotes(m.notes ?? '');
      if (m.outcome) setOutcome(m.outcome);
      if (m.complication_notes) setComplication(m.complication_notes);
      pause.load(m.feeding_pause_days);
    } catch (error) {
      console.error('Failed to load molt for edit:', error);
      Alert.alert('Error', "Couldn't load this molt to edit.");
      router.back();
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const payload = {
        molted_at: moltDate.toISOString(),
        premolt_started_at: premoltDate?.toISOString() || undefined,
        leg_span_before: legSpanBefore.toStorage() ?? undefined,
        leg_span_after: legSpanAfter.toStorage() ?? undefined,
        weight_before: weightBefore ? parseFloat(weightBefore) : undefined,
        weight_after: weightAfter ? parseFloat(weightAfter) : undefined,
        outcome: outcome || null,
        complication_notes: complication.trim() || null,
        notes: notes.trim() || undefined,
        ...pause.payload,
      };

      if (isEdit && moltId) {
        await apiClient.put(`/molts/${moltId}`, payload);
        Alert.alert('Saved', 'Molt log updated');
      } else {
        // This form has no photo step, so a molt kept on the phone just says so.
        const res = await createTarantulaMolt(id as string, payload, { clientId: attempts.idFor('form') });
        attempts.settle('form');
        if (res.queued) notifyQueued(res, showReminderToast);
        else Alert.alert('Success', 'Molt log added successfully');
      }
      router.back();
    } catch (error: any) {
      if (!isEdit) attempts.settle('form');
      console.error('Failed to save molt log:', error);
      if (error instanceof NotSavedError) Alert.alert('Not saved', error.message);
      else Alert.alert('Error', isEdit ? "Couldn't save changes" : 'Failed to save molt log');
    } finally {
      setSaving(false);
    }
  };

  const closeAction = (
    <TouchableOpacity onPress={() => router.back()} accessibilityLabel="Close">
      <MaterialCommunityIcons name="close" size={26} color={iconColor} />
    </TouchableOpacity>
  );
  const saveAction = (
    <TouchableOpacity
      onPress={handleSave}
      disabled={saving}
      style={{ opacity: saving ? 0.5 : 1, paddingHorizontal: 4 }}
      accessibilityLabel="Save"
    >
      <Text style={{ color: iconColor, fontSize: 16, fontWeight: '600' }}>
        {saving ? 'Saving…' : 'Save'}
      </Text>
    </TouchableOpacity>
  );

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <AppHeader title={isEdit ? 'Edit Molt' : 'Log Molt'} leftAction={closeAction} rightAction={saveAction} />

      <KeyboardAvoidingView style={{ flex: 1 }} behavior={'padding'}>
      <ScrollView style={styles.content} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        {/* Molt Date */}
        <View style={[styles.section, { borderBottomColor: colors.border }]}>
          <Text style={[styles.label, { color: colors.textPrimary }]}>Molt Date *</Text>
          <DateInput
            value={moltDate}
            onChange={setMoltDate}
            maximumDate={new Date()}
            label="Molt Date"
          />
        </View>

        <PostMoltPauseLine invertId={id} moltDate={toISODateLocal(moltDate)} override={pause.override} onChoose={pause.choose} />

        {/* Premolt Start Date */}
        <View style={[styles.section, { borderBottomColor: colors.border }]}>
          <Text style={[styles.label, { color: colors.textPrimary }]}>Premolt Started (Optional)</Text>
          <DateInput
            value={premoltDate || new Date()}
            onChange={setPremoltDate}
            maximumDate={new Date()}
            label="Premolt Start Date"
          />
          {premoltDate && (
            <TouchableOpacity
              style={styles.clearButton}
              onPress={() => setPremoltDate(null)}
            >
              <Text style={[styles.clearButtonText, { color: colors.error }]}>Clear</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Measurements */}
        <View style={[styles.section, { borderBottomColor: colors.border }]}>
          <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>Measurements (Optional)</Text>

          <View style={styles.row}>
            <View style={styles.measurementGroup}>
              <Text style={[styles.label, { color: colors.textPrimary }]}>Leg Span Before ({legSpanBefore.unit})</Text>
              <TextInput
                style={[styles.textInput, { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.textPrimary }]}
                value={legSpanBefore.value}
                onChangeText={legSpanBefore.setValue}
                placeholder="0.0"
                placeholderTextColor={colors.textTertiary}
                keyboardType="decimal-pad"
              />
            </View>
            <View style={styles.measurementGroup}>
              <Text style={[styles.label, { color: colors.textPrimary }]}>Leg Span After ({legSpanAfter.unit})</Text>
              <TextInput
                style={[styles.textInput, { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.textPrimary }]}
                value={legSpanAfter.value}
                onChangeText={legSpanAfter.setValue}
                placeholder="0.0"
                placeholderTextColor={colors.textTertiary}
                keyboardType="decimal-pad"
              />
            </View>
          </View>

          <View style={styles.row}>
            <View style={styles.measurementGroup}>
              <Text style={[styles.label, { color: colors.textPrimary }]}>Weight Before (grams)</Text>
              <TextInput
                style={[styles.textInput, { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.textPrimary }]}
                value={weightBefore}
                onChangeText={setWeightBefore}
                placeholder="0.0"
                placeholderTextColor={colors.textTertiary}
                keyboardType="decimal-pad"
              />
            </View>
            <View style={styles.measurementGroup}>
              <Text style={[styles.label, { color: colors.textPrimary }]}>Weight After (grams)</Text>
              <TextInput
                style={[styles.textInput, { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.textPrimary }]}
                value={weightAfter}
                onChangeText={setWeightAfter}
                placeholder="0.0"
                placeholderTextColor={colors.textTertiary}
                keyboardType="decimal-pad"
              />
            </View>
          </View>
        </View>

        {/* Outcome — molting is the most dangerous thing these animals do and
            the most common way one dies. */}
        <View style={[styles.section, { borderBottomColor: colors.border }]}>
          <Text style={[styles.label, { color: colors.textPrimary }]}>How did it go?</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
            {MOLT_OUTCOMES.map((o) => {
              const sel = o.value === outcome;
              const tint = o.color(colors);
              return (
                <TouchableOpacity
                  key={o.value}
                  onPress={() => setOutcome(sel ? '' : o.value)}
                  accessibilityRole="button"
                  accessibilityState={{ selected: sel }}
                  style={{
                    paddingHorizontal: 14,
                    paddingVertical: 8,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: sel ? tint : colors.border,
                    backgroundColor: sel ? tint : colors.surface,
                  }}
                >
                  <Text style={{ color: sel ? '#fff' : colors.textPrimary, fontWeight: '600', fontSize: 13 }}>
                    {o.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
          <Text style={{ color: colors.textTertiary, fontSize: 12, marginTop: 8 }}>
            Leave blank if it was unremarkable — we won&apos;t assume either way.
          </Text>
          {outcome !== '' && outcome !== 'successful' && (
            <TextInput
              style={[styles.textArea, { marginTop: 10, backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.textPrimary }]}
              value={complication}
              onChangeText={setComplication}
              placeholder="What happened? e.g. stuck on the old exuvia, lost a rear leg"
              placeholderTextColor={colors.textTertiary}
              multiline
              textAlignVertical="top"
            />
          )}
          {outcome === 'fatal' && (
            <Text style={{ color: colors.textTertiary, fontSize: 12, marginTop: 8 }}>
              You can mark this animal as died on its own page when you&apos;re ready.
              Saving this won&apos;t do it for you.
            </Text>
          )}
        </View>

        {/* Notes */}
        <View style={[styles.section, { borderBottomColor: colors.border }]}>
          <Text style={[styles.label, { color: colors.textPrimary }]}>Notes</Text>
          <TextInput
            style={[styles.textArea, { backgroundColor: colors.surfaceElevated, borderColor: colors.border, color: colors.textPrimary }]}
            value={notes}
            onChangeText={setNotes}
            placeholder="Add any additional notes..."
            placeholderTextColor={colors.textTertiary}
            multiline
            numberOfLines={4}
            textAlignVertical="top"
          />
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 16,
    borderBottomWidth: 1,
  },
  backButton: {
    padding: 8,
  },
  headerTitle: {
    fontSize: 18,
    fontWeight: '600',
  },
  saveButton: {
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 8,
  },
  saveButtonDisabled: {
    opacity: 0.5,
  },
  saveButtonText: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  content: {
    flex: 1,
  },
  section: {
    padding: 16,
    borderBottomWidth: 1,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 16,
  },
  label: {
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 8,
  },
  input: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderWidth: 1,
    borderRadius: 8,
    gap: 8,
  },
  inputText: {
    fontSize: 16,
  },
  clearButton: {
    marginTop: 8,
    alignSelf: 'flex-start',
  },
  clearButtonText: {
    fontSize: 14,
    fontWeight: '600',
  },
  row: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 16,
  },
  measurementGroup: {
    flex: 1,
  },
  textInput: {
    padding: 12,
    borderWidth: 1,
    borderRadius: 8,
    fontSize: 15,
  },
  textArea: {
    padding: 12,
    borderWidth: 1,
    borderRadius: 8,
    fontSize: 15,
    minHeight: 100,
  },
});
