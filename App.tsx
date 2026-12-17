import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  Dimensions,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import ReorderableList, {
  ReorderableListReorderEvent,
  reorderItems,
  useIsActive,
  useReorderableDrag,
} from 'react-native-reorderable-list';
import type { ListRenderItemInfo } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import DateTimePicker from '@react-native-community/datetimepicker';
import { Picker } from '@react-native-picker/picker';
import { Ionicons } from '@expo/vector-icons';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import { setAudioModeAsync, useAudioPlayer } from 'expo-audio';
import { getRingerMode } from './modules/ringer-mode';

import {
  IntervalUnit,
  Reminder,
  TagColor,
  deleteReminder,
  getReminders,
  getSetting,
  initDb,
  insertReminder,
  setSetting,
  updateReminder,
  updateReminderOrder,
} from './lib/db';
import {
  DEFAULT_NOTIFICATION_SOUND_ID,
  NOTIFICATION_SOUNDS,
  androidChannelSetup,
  cancelNotification,
  computeNextDueDate,
  requestNotificationPermissions,
  scheduleReminderNotifications,
  scheduleTestNotification,
} from './lib/notifications';

function startOfDay(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

function defaultNotificationTime(): Date {
  const d = new Date();
  d.setHours(9, 0, 0, 0);
  return d;
}

function combineDateAndTime(date: Date, time: Date): Date {
  const combined = new Date(date);
  combined.setHours(time.getHours(), time.getMinutes(), 0, 0);
  return combined;
}

function formatDateTime(date: Date): string {
  return date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }) + ' · ' + date.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

const INTERVAL_UNITS: IntervalUnit[] = ['day', 'week', 'month', 'year'];

const UNIT_TO_DAYS: Record<IntervalUnit, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

function unitLabel(unit: IntervalUnit, value: number): string {
  return `${unit}${value === 1 ? '' : 's'}`;
}

function repeatLabel(item: Reminder): string {
  return item.repeats ? `Every ${item.intervalValue} ${unitLabel(item.intervalUnit, item.intervalValue)}` : 'None';
}

const TAG_COLORS: { key: TagColor; label: string; hex: string }[] = [
  { key: 'red', label: 'Red', hex: '#e53935' },
  { key: 'green', label: 'Green', hex: '#43a047' },
  { key: 'blue', label: 'Blue', hex: '#1e88e5' },
  { key: 'yellow', label: 'Yellow', hex: '#fdd835' },
  { key: 'black', label: 'Black', hex: '#000000' },
];

const TAG_COLOR_DROPDOWN_ITEM_HEIGHT = 52;
// +1 for the "None" option, which isn't in TAG_COLORS itself; +16 for the list's own vertical padding.
const TAG_COLOR_DROPDOWN_HEIGHT = (TAG_COLORS.length + 1) * TAG_COLOR_DROPDOWN_ITEM_HEIGHT + 16;

const SOUND_DROPDOWN_HEIGHT = NOTIFICATION_SOUNDS.length * TAG_COLOR_DROPDOWN_ITEM_HEIGHT + 16;

// 5 discrete levels the volume slider snaps to — this only ever affects the
// in-app preview sound, never a real delivered notification: the OS owns
// that volume (its own notification-volume setting, same for every app), so
// there's no API that lets one app play its notifications louder or quieter
// than that.
const VOLUME_LEVELS = [0.2, 0.4, 0.6, 0.8, 1.0];

function tagColorLabel(tagColor: TagColor | null): string {
  return TAG_COLORS.find((c) => c.key === tagColor)?.label ?? 'None';
}

function tagColorHex(tagColor: TagColor | null): string | null {
  return TAG_COLORS.find((c) => c.key === tagColor)?.hex ?? null;
}

function TagColorDot({ hex, size = 22 }: { hex: string | null; size?: number }) {
  return (
    <View
      style={[
        styles.tagColorDot,
        { width: size, height: size, borderRadius: size / 2 },
        hex ? { backgroundColor: hex } : styles.tagColorDotNone,
      ]}
    />
  );
}

// A circle split into equal vertical stripes, one per distinct tag colour present — built from
// plain Views (a row of flex siblings clipped by the circular container) rather than a charting
// or SVG library, since this is the only place that needs anything beyond a flat-filled circle.
function MultiColorDot({ hexes, size = 10 }: { hexes: string[]; size?: number }) {
  return (
    <View style={[styles.tagColorDot, styles.multiColorDot, { width: size, height: size, borderRadius: size / 2 }]}>
      {hexes.map((hex, index) => (
        <View key={index} style={{ flex: 1, backgroundColor: hex }} />
      ))}
    </View>
  );
}

type DayColorIndicator =
  | { kind: 'none' }
  | { kind: 'empty' }
  | { kind: 'solid'; hex: string }
  | { kind: 'multi'; hexes: string[] };

// The day-cell dot's colour is derived purely from the distinct tag colours among that day's
// occurrences: no occurrences at all → nothing shown; occurrences but none tagged → an empty
// ring; every tagged occurrence shares one colour (any mix of that colour and untagged ones
// included) → a circle in that colour; two or more different colours present → split/striped.
function dayColorIndicator(occurrences: Occurrence[] | undefined): DayColorIndicator {
  if (!occurrences || occurrences.length === 0) return { kind: 'none' };
  const present = new Set(occurrences.map((o) => o.reminder.tagColor));
  const distinctColors = TAG_COLORS.filter((c) => present.has(c.key));
  if (distinctColors.length === 0) return { kind: 'empty' };
  if (distinctColors.length === 1) return { kind: 'solid', hex: distinctColors[0].hex };
  return { kind: 'multi', hexes: distinctColors.map((c) => c.hex) };
}

function getDueDate(reminder: Reminder, now: Date): Date {
  const anchor = new Date(reminder.startDate);
  return reminder.repeats
    ? computeNextDueDate(anchor, reminder.intervalDays, now)
    : anchor;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const WEEKDAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function dateKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function isSameDay(a: Date, b: Date): boolean {
  return dateKey(a) === dateKey(b);
}

type Occurrence = { reminder: Reminder; date: Date };

// Reminders don't store their occurrences — every occurrence in a date range is derived by
// walking forward from the reminder's anchor date in steps of intervalDays. Since that walk
// only ever moves forward from the anchor, a reminder created partway through a month (e.g.
// "pay rent" set up on Aug 15 for the 29th) can never produce an occurrence before Aug 29,
// even though later months show one every time around.
function getOccurrencesInRange(reminders: Reminder[], rangeStart: Date, rangeEnd: Date): Occurrence[] {
  const occurrences: Occurrence[] = [];
  for (const reminder of reminders) {
    const anchor = new Date(reminder.startDate);
    if (!reminder.repeats) {
      if (anchor >= rangeStart && anchor < rangeEnd) occurrences.push({ reminder, date: anchor });
      continue;
    }
    const intervalMs = reminder.intervalDays * MS_PER_DAY;
    if (intervalMs <= 0 || anchor >= rangeEnd) continue;

    let step = anchor < rangeStart ? Math.ceil((rangeStart.getTime() - anchor.getTime()) / intervalMs) : 0;
    let candidate = new Date(anchor.getTime() + step * intervalMs);
    while (candidate < rangeEnd) {
      if (candidate >= rangeStart) occurrences.push({ reminder, date: candidate });
      step += 1;
      candidate = new Date(anchor.getTime() + step * intervalMs);
    }
  }
  return occurrences.sort((a, b) => a.date.getTime() - b.date.getTime());
}

function CalendarView({ reminders, now }: { reminders: Reminder[]; now: Date }) {
  const today = startOfDay(now);
  const [mode, setMode] = useState<'days' | 'months'>('days');
  const [viewedYear, setViewedYear] = useState(today.getFullYear());
  const [viewedMonth, setViewedMonth] = useState(today.getMonth());
  const [selectedDate, setSelectedDate] = useState(today);

  const gridStart = useMemo(() => {
    const firstOfMonth = new Date(viewedYear, viewedMonth, 1);
    return new Date(viewedYear, viewedMonth, 1 - firstOfMonth.getDay());
  }, [viewedYear, viewedMonth]);

  const gridDays = useMemo(
    () => Array.from({ length: 42 }, (_, i) => new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i)),
    [gridStart]
  );

  const occurrencesByDay = useMemo(() => {
    const rangeEnd = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + 42);
    const map = new Map<string, Occurrence[]>();
    for (const occurrence of getOccurrencesInRange(reminders, gridStart, rangeEnd)) {
      const key = dateKey(occurrence.date);
      const existing = map.get(key);
      if (existing) existing.push(occurrence);
      else map.set(key, [occurrence]);
    }
    return map;
  }, [reminders, gridStart]);

  function goPrev() {
    if (mode === 'months') {
      setViewedYear((y) => y - 1);
    } else if (viewedMonth === 0) {
      setViewedMonth(11);
      setViewedYear((y) => y - 1);
    } else {
      setViewedMonth((m) => m - 1);
    }
  }

  function goNext() {
    if (mode === 'months') {
      setViewedYear((y) => y + 1);
    } else if (viewedMonth === 11) {
      setViewedMonth(0);
      setViewedYear((y) => y + 1);
    } else {
      setViewedMonth((m) => m + 1);
    }
  }

  const selectedOccurrences = occurrencesByDay.get(dateKey(selectedDate)) ?? [];

  return (
    <View style={styles.calendarContainer}>
      <View style={styles.calendarHeaderRow}>
        <Pressable onPress={goPrev} hitSlop={12} style={styles.calendarNavButton}>
          <Ionicons name="chevron-back" size={22} color="#2f6fed" />
        </Pressable>
        <Pressable onPress={() => setMode(mode === 'days' ? 'months' : 'days')}>
          <Text style={styles.calendarHeaderTitle}>
            {mode === 'days' ? `${MONTH_NAMES[viewedMonth]} ${viewedYear}` : String(viewedYear)}
          </Text>
        </Pressable>
        <Pressable onPress={goNext} hitSlop={12} style={styles.calendarNavButton}>
          <Ionicons name="chevron-forward" size={22} color="#2f6fed" />
        </Pressable>
      </View>

      {mode === 'months' ? (
        <View style={styles.monthGrid}>
          {MONTH_NAMES.map((name, index) => (
            <Pressable
              key={name}
              style={[styles.monthCell, index === viewedMonth && styles.monthCellSelected]}
              onPress={() => {
                setViewedMonth(index);
                setMode('days');
              }}
            >
              <Text style={[styles.monthCellText, index === viewedMonth && styles.monthCellTextSelected]}>
                {name.slice(0, 3)}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : (
        <>
          <View style={styles.weekDaysRow}>
            {WEEKDAY_LABELS.map((label, index) => (
              <Text key={index} style={styles.weekDayLabel}>{label}</Text>
            ))}
          </View>
          <View style={styles.dayGrid}>
            {gridDays.map((day) => {
              const inMonth = day.getMonth() === viewedMonth;
              const isToday = isSameDay(day, today);
              const isSelected = isSameDay(day, selectedDate);
              const dayOccurrences = occurrencesByDay.get(dateKey(day));
              const indicator = dayColorIndicator(dayOccurrences);
              return (
                <Pressable
                  key={dateKey(day)}
                  style={[styles.dayCell, isSelected && styles.dayCellSelected]}
                  onPress={() => setSelectedDate(day)}
                >
                  <View style={[styles.dayNumberWrap, isToday && styles.dayNumberWrapToday]}>
                    <Text
                      style={[
                        styles.dayNumberText,
                        !inMonth && styles.dayNumberTextOutside,
                        isToday && styles.dayNumberTextToday,
                      ]}
                    >
                      {day.getDate()}
                    </Text>
                  </View>
                  {indicator.kind === 'empty' && <View style={styles.dayDotEmpty} />}
                  {indicator.kind === 'solid' && <View style={[styles.dayDot, { backgroundColor: indicator.hex }]} />}
                  {indicator.kind === 'multi' && <MultiColorDot hexes={indicator.hexes} size={10} />}
                </Pressable>
              );
            })}
          </View>
        </>
      )}

      {mode === 'days' && (
        <View style={styles.selectedDayPanel}>
          <Text style={styles.selectedDayHeader}>
            {selectedDate.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })}
          </Text>
          {selectedOccurrences.length === 0 ? (
            <Text style={styles.empty}>No reminders on this day.</Text>
          ) : (
            selectedOccurrences.map((occurrence, index) => (
              <View key={`${occurrence.reminder.id}-${index}`} style={styles.occurrenceRow}>
                <Text style={styles.occurrenceTitle}>{occurrence.reminder.title}</Text>
                <Text style={styles.occurrenceTime}>{formatTime(occurrence.date)}</Text>
              </View>
            ))
          )}
        </View>
      )}
    </View>
  );
}

function ReminderRow({
  item,
  now,
  dragDisabled,
  onPressDetail,
  onEdit,
  onDelete,
}: {
  item: Reminder;
  now: Date;
  dragDisabled: boolean;
  onPressDetail: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const drag = useReorderableDrag();
  const isActive = useIsActive();
  const dueDate = getDueDate(item, now);
  return (
    <View style={[styles.row, isActive && styles.rowActive]}>
      <Pressable
        style={{ flex: 1 }}
        onPress={onPressDetail}
        onLongPress={dragDisabled ? undefined : drag}
        delayLongPress={200}
      >
        <Text style={styles.rowTitle}>{item.title}</Text>
        <Text style={styles.rowSubtitle}>
          {item.repeats
            ? `Every ${item.intervalValue} ${unitLabel(item.intervalUnit, item.intervalValue)} · next `
            : 'Once · '}
          {formatDateTime(dueDate)}
        </Text>
      </Pressable>
      <Pressable onPress={onEdit} hitSlop={12} style={styles.iconButton}>
        <Ionicons name="pencil-outline" size={20} color="#2f6fed" />
      </Pressable>
      <Pressable onPress={onDelete} hitSlop={12} style={styles.iconButton}>
        <Ionicons name="trash-outline" size={20} color="#d33" />
      </Pressable>
    </View>
  );
}

// Downward-swipe-to-dismiss for a bottom sheet. Only the drag handle (not the
// whole sheet) is wired to the responder, so it never competes with a
// ScrollView's own scroll gesture or with taps on the sheet's buttons/fields.
// Crossing the distance/velocity threshold hands off to `onRequestDismiss`,
// which decides what dismissing actually means (e.g. ask before discarding
// edits); anything short of that just springs the handle back to rest.
function useSwipeDownDismiss(onRequestDismiss: () => void) {
  const translateY = useRef(new Animated.Value(0)).current;
  const onRequestDismissRef = useRef(onRequestDismiss);
  onRequestDismissRef.current = onRequestDismiss;

  const springBack = () => {
    Animated.spring(translateY, { toValue: 0, useNativeDriver: true, bounciness: 6 }).start();
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: (_evt, gesture) =>
        gesture.dy > 6 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
      onPanResponderMove: (_evt, gesture) => {
        if (gesture.dy > 0) translateY.setValue(gesture.dy);
      },
      onPanResponderRelease: (_evt, gesture) => {
        const crossedThreshold = gesture.dy > 90 || gesture.vy > 1.2;
        if (crossedThreshold) {
          translateY.setValue(0);
          onRequestDismissRef.current();
        } else {
          springBack();
        }
      },
      onPanResponderTerminate: springBack,
    })
  ).current;

  return { translateY, panHandlers: panResponder.panHandlers };
}

// A minimal horizontal slider snapped to `levelCount` evenly spaced stops.
// Tracks the touch's x position relative to its own width (measured via
// onLayout) rather than a drag delta, so a single tap anywhere on the track
// also jumps straight to that level, not just a drag from the thumb.
function VolumeSlider({
  levelIndex,
  levelCount,
  onChangeLevel,
}: {
  levelIndex: number;
  levelCount: number;
  onChangeLevel: (index: number) => void;
}) {
  const [trackWidth, setTrackWidth] = useState(0);

  const updateFromXRef = useRef((_x: number) => {});
  updateFromXRef.current = (x: number) => {
    if (trackWidth <= 0) return;
    const fraction = Math.max(0, Math.min(1, x / trackWidth));
    const index = Math.round(fraction * (levelCount - 1));
    if (index !== levelIndex) onChangeLevel(index);
  };

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onPanResponderGrant: (evt) => updateFromXRef.current(evt.nativeEvent.locationX),
      onPanResponderMove: (evt) => updateFromXRef.current(evt.nativeEvent.locationX),
    })
  ).current;

  const thumbSize = 24;
  const thumbLeft = trackWidth > 0 ? (levelIndex / (levelCount - 1)) * trackWidth - thumbSize / 2 : -thumbSize / 2;

  return (
    <View
      style={styles.volumeTrack}
      onLayout={(e) => setTrackWidth(e.nativeEvent.layout.width)}
      {...panResponder.panHandlers}
    >
      <View style={styles.volumeTrackFill} />
      <View style={[styles.volumeThumb, { left: thumbLeft }]} />
    </View>
  );
}

export default function App() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ReminderApp />
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

function ReminderApp() {
  const insets = useSafeAreaInsets();
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<'list' | 'calendar' | 'settings'>('list');
  const [notificationSoundId, setNotificationSoundId] = useState(DEFAULT_NOTIFICATION_SOUND_ID);
  const soundFieldRef = useRef<View>(null);
  const [soundDropdownOpen, setSoundDropdownOpen] = useState(false);
  const [soundDropdownLayout, setSoundDropdownLayout] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const [volumeLevelIndex, setVolumeLevelIndex] = useState(VOLUME_LEVELS.length - 1);
  // One player per bundled sound, loaded once up front — lets the volume
  // slider preview whichever sound is currently selected without juggling
  // hooks conditionally (every player is cheap; only one ever actually plays).
  const soundPlayers: Record<string, ReturnType<typeof useAudioPlayer>> = {
    chime: useAudioPlayer(require('./assets/sounds/chime.wav')),
    bell: useAudioPlayer(require('./assets/sounds/bell.wav')),
    ping: useAudioPlayer(require('./assets/sounds/ping.wav')),
    marimba: useAudioPlayer(require('./assets/sounds/marimba.wav')),
    alert: useAudioPlayer(require('./assets/sounds/alert.wav')),
  };
  const [modalVisible, setModalVisible] = useState(false);
  const [detailReminder, setDetailReminder] = useState<Reminder | null>(null);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');

  const [title, setTitle] = useState('');
  const [titleError, setTitleError] = useState(false);
  const [startDate, setStartDate] = useState(startOfDay(new Date()));
  const [showDatePicker, setShowDatePicker] = useState(false);
  const [notificationTime, setNotificationTime] = useState(defaultNotificationTime());
  const [showTimePicker, setShowTimePicker] = useState(false);
  const [intervalValue, setIntervalValue] = useState('7');
  const [intervalValueError, setIntervalValueError] = useState(false);
  const [intervalUnit, setIntervalUnit] = useState<IntervalUnit>('day');
  const [repeats, setRepeats] = useState(true);
  const [tagColor, setTagColor] = useState<TagColor | null>(null);
  const tagColorFieldRef = useRef<View>(null);
  const [tagColorDropdownOpen, setTagColorDropdownOpen] = useState(false);
  const [tagColorDropdownLayout, setTagColorDropdownLayout] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);

  // Snapshot of the form's values as of the moment the sheet was opened (for
  // a new reminder, that's just its defaults) — compared against the live
  // field state to decide whether swipe-to-dismiss needs to confirm a discard.
  const formBaselineRef = useRef<{
    title: string;
    startDate: number;
    notificationTime: number;
    intervalValue: string;
    intervalUnit: IntervalUnit;
    repeats: boolean;
    tagColor: TagColor | null;
  } | null>(null);

  const editSheetSwipe = useSwipeDownDismiss(() => requestCloseEditModal());
  const detailSheetSwipe = useSwipeDownDismiss(() => setDetailReminder(null));

  const loadReminders = useCallback(async () => {
    setReminders(await getReminders());
  }, []);

  useEffect(() => {
    (async () => {
      await initDb();
      await androidChannelSetup();
      await requestNotificationPermissions();
      await setAudioModeAsync({ playsInSilentMode: false });
      const savedSoundId = await getSetting('notificationSound');
      if (savedSoundId) setNotificationSoundId(savedSoundId);
      const savedVolumeIndex = await getSetting('notificationVolume');
      if (savedVolumeIndex) setVolumeLevelIndex(Number(savedVolumeIndex));
      await loadReminders();
      setReady(true);
    })();
  }, [loadReminders]);

  function resetForm() {
    const defaults = {
      title: '',
      startDate: startOfDay(new Date()),
      notificationTime: defaultNotificationTime(),
      intervalValue: '7',
      intervalUnit: 'day' as IntervalUnit,
      repeats: true,
      tagColor: null as TagColor | null,
    };
    setTitle(defaults.title);
    setTitleError(false);
    setStartDate(defaults.startDate);
    setNotificationTime(defaults.notificationTime);
    setIntervalValue(defaults.intervalValue);
    setIntervalValueError(false);
    setIntervalUnit(defaults.intervalUnit);
    setRepeats(defaults.repeats);
    setTagColor(defaults.tagColor);
    return defaults;
  }

  function openAddModal() {
    const defaults = resetForm();
    setEditingId(null);
    setModalVisible(true);
    formBaselineRef.current = {
      title: defaults.title,
      startDate: defaults.startDate.getTime(),
      notificationTime: defaults.notificationTime.getTime(),
      intervalValue: defaults.intervalValue,
      intervalUnit: defaults.intervalUnit,
      repeats: defaults.repeats,
      tagColor: defaults.tagColor,
    };
  }

  function openEditModal(reminder: Reminder) {
    const anchor = new Date(reminder.startDate);
    const values = {
      title: reminder.title,
      startDate: startOfDay(anchor),
      notificationTime: anchor,
      intervalValue: String(reminder.intervalValue),
      intervalUnit: reminder.intervalUnit,
      repeats: !!reminder.repeats,
      tagColor: reminder.tagColor,
    };
    setTitle(values.title);
    setTitleError(false);
    setStartDate(values.startDate);
    setNotificationTime(values.notificationTime);
    setIntervalValue(values.intervalValue);
    setIntervalValueError(false);
    setIntervalUnit(values.intervalUnit);
    setRepeats(values.repeats);
    setTagColor(values.tagColor);
    setEditingId(reminder.id);
    setModalVisible(true);
    formBaselineRef.current = {
      title: values.title,
      startDate: values.startDate.getTime(),
      notificationTime: values.notificationTime.getTime(),
      intervalValue: values.intervalValue,
      intervalUnit: values.intervalUnit,
      repeats: values.repeats,
      tagColor: values.tagColor,
    };
  }

  function isFormDirty() {
    const baseline = formBaselineRef.current;
    if (!baseline) return false;
    return (
      title !== baseline.title ||
      startDate.getTime() !== baseline.startDate ||
      notificationTime.getTime() !== baseline.notificationTime ||
      intervalValue !== baseline.intervalValue ||
      intervalUnit !== baseline.intervalUnit ||
      repeats !== baseline.repeats ||
      tagColor !== baseline.tagColor
    );
  }

  function closeEditModal() {
    resetForm();
    setEditingId(null);
    setModalVisible(false);
  }

  // The swipe-down handle's dismiss request: a clean (unedited) form just
  // closes, but a dirty one confirms first so a stray swipe never silently
  // throws away changes.
  function requestCloseEditModal() {
    if (!isFormDirty()) {
      closeEditModal();
      return;
    }
    Alert.alert('Discard changes?', undefined, [
      { text: 'Not sure', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: closeEditModal },
    ]);
  }

  async function handleSubmit() {
    const parsedValue = parseInt(intervalValue, 10);
    const value = repeats ? parsedValue : Number.isFinite(parsedValue) && parsedValue >= 1 ? parsedValue : 1;

    const isTitleInvalid = !title.trim();
    const isIntervalValueInvalid = repeats && (!Number.isFinite(value) || value < 1);
    setTitleError(isTitleInvalid);
    setIntervalValueError(isIntervalValueInvalid);
    if (isTitleInvalid || isIntervalValueInvalid) return;

    const intervalDays = value * UNIT_TO_DAYS[intervalUnit];
    const anchor = combineDateAndTime(startDate, notificationTime);
    const now = new Date();
    const firstDueDate = repeats ? computeNextDueDate(anchor, intervalDays, now) : anchor;

    if (editingId !== null) {
      const existing = reminders.find((r) => r.id === editingId);
      if (existing) {
        await cancelNotification(existing.notificationId);
        await cancelNotification(existing.repeatingNotificationId);
      }
      const { notificationId, repeatingNotificationId } = await scheduleReminderNotifications(
        title.trim(),
        firstDueDate,
        intervalDays,
        repeats,
        notificationSoundId
      );
      await updateReminder(
        editingId,
        title.trim(),
        anchor.toISOString(),
        value,
        intervalUnit,
        intervalDays,
        repeats,
        notificationId,
        repeatingNotificationId,
        tagColor
      );
    } else {
      const { notificationId, repeatingNotificationId } = await scheduleReminderNotifications(
        title.trim(),
        firstDueDate,
        intervalDays,
        repeats,
        notificationSoundId
      );
      await insertReminder(
        title.trim(),
        anchor.toISOString(),
        value,
        intervalUnit,
        intervalDays,
        repeats,
        notificationId,
        repeatingNotificationId,
        new Date().toISOString(),
        tagColor
      );
    }

    closeEditModal();
    await loadReminders();
  }

  // Changing the notification sound re-schedules every existing reminder's
  // pending notifications onto the new sound's channel, so the change is felt
  // immediately rather than only on the next edit of each reminder.
  async function changeNotificationSound(soundId: string) {
    setNotificationSoundId(soundId);
    await setSetting('notificationSound', soundId);

    const now = new Date();
    for (const reminder of reminders) {
      await cancelNotification(reminder.notificationId);
      await cancelNotification(reminder.repeatingNotificationId);
      const anchor = new Date(reminder.startDate);
      const firstDueDate = reminder.repeats ? computeNextDueDate(anchor, reminder.intervalDays, now) : anchor;
      const { notificationId, repeatingNotificationId } = await scheduleReminderNotifications(
        reminder.title,
        firstDueDate,
        reminder.intervalDays,
        !!reminder.repeats,
        soundId
      );
      await updateReminder(
        reminder.id,
        reminder.title,
        reminder.startDate,
        reminder.intervalValue,
        reminder.intervalUnit,
        reminder.intervalDays,
        !!reminder.repeats,
        notificationId,
        repeatingNotificationId,
        reminder.tagColor
      );
    }
    await loadReminders();
    await scheduleTestNotification(soundId);
  }

  // Preview-only: plays the currently selected notification sound locally at
  // the dragged level so the slider is felt immediately. Gated on the native
  // ringer-mode check (modules/ringer-mode) rather than expo-audio's own
  // playsInSilentMode flag, which — confirmed by testing — does not actually
  // suppress playback when Android's ringer is silenced or vibrating. Real
  // reminders still always play at the OS's own notification volume, which
  // no app can override.
  function previewVolumeChange(index: number) {
    setVolumeLevelIndex(index);
    setSetting('notificationVolume', String(index));
    const player = soundPlayers[notificationSoundId];
    if (player && getRingerMode() === 'normal') {
      player.volume = VOLUME_LEVELS[index];
      player.seekTo(0);
      player.play();
    }
  }

  function handleDelete(reminder: Reminder) {
    Alert.alert(
      'Are you sure to delete this reminder?',
      undefined,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            await cancelNotification(reminder.notificationId);
            await cancelNotification(reminder.repeatingNotificationId);
            await deleteReminder(reminder.id);
            await loadReminders();
          },
        },
      ]
    );
  }

  if (!ready) {
    return (
      <View style={styles.container}>
        <StatusBar style="auto" />
      </View>
    );
  }

  const now = new Date();
  const query = searchQuery.trim().toLowerCase();
  const visibleReminders = query
    ? reminders.filter((r) => r.title.toLowerCase().includes(query))
    : reminders;

  async function handleReorder({ from, to }: ReorderableListReorderEvent) {
    if (query) return; // reordering is only meaningful against the full, unfiltered list
    const newOrder = reorderItems(visibleReminders, from, to);
    setReminders(newOrder);
    await updateReminderOrder(newOrder.map((r) => r.id));
  }

  return (
    <View style={styles.container}>
      <StatusBar style="auto" />
      <View style={styles.topRow}>
        <Text style={styles.header}>
          {view === 'list' ? 'Reminders' : view === 'calendar' ? 'Calendar' : 'Settings'}
        </Text>
        <View style={styles.headerIcons}>
          {view === 'settings' ? (
            <Pressable onPress={() => setView('list')} hitSlop={12} style={styles.headerIconButton}>
              <Ionicons name="arrow-back-outline" size={26} color="#2f6fed" />
            </Pressable>
          ) : (
            <>
              <Pressable
                onPress={() => setView(view === 'list' ? 'calendar' : 'list')}
                hitSlop={12}
                style={styles.headerIconButton}
              >
                <Ionicons name={view === 'list' ? 'calendar-outline' : 'list-outline'} size={26} color="#2f6fed" />
              </Pressable>
              <Pressable onPress={() => setView('settings')} hitSlop={12} style={styles.headerIconButton}>
                <Ionicons name="settings-outline" size={26} color="#2f6fed" />
              </Pressable>
            </>
          )}
        </View>
      </View>

      {view === 'settings' ? (
        <View style={styles.settingsContainer}>
          <View style={styles.detailRow}>
            <Text style={styles.detailLabel}>Notification sound</Text>
            <Pressable
              ref={soundFieldRef}
              style={styles.input}
              onPress={() => {
                soundFieldRef.current?.measureInWindow((x, y, width, height) => {
                  setSoundDropdownLayout({ x, y, width, height });
                  setSoundDropdownOpen(true);
                });
              }}
            >
              <View style={styles.tagColorTriggerRow}>
                <Text>{NOTIFICATION_SOUNDS.find((s) => s.id === notificationSoundId)?.label}</Text>
                <Ionicons name="chevron-down" size={18} color="#666" />
              </View>
            </Pressable>
          </View>

          <View style={[styles.detailRow, styles.detailRowLast]}>
            <View style={styles.volumeHeaderRow}>
              <Text style={styles.detailLabel}>Volume</Text>
              <Text style={styles.detailLabel}>{Math.round(VOLUME_LEVELS[volumeLevelIndex] * 100)}%</Text>
            </View>
            <VolumeSlider
              levelIndex={volumeLevelIndex}
              levelCount={VOLUME_LEVELS.length}
              onChangeLevel={previewVolumeChange}
            />
          </View>
        </View>
      ) : view === 'calendar' ? (
        <CalendarView reminders={reminders} now={now} />
      ) : (
        <>
          <View style={styles.searchRow}>
            <TextInput
              style={styles.searchInput}
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder="Search reminders"
              returnKeyType="search"
              onSubmitEditing={() => Keyboard.dismiss()}
            />
            <Pressable style={styles.searchButton} onPress={() => Keyboard.dismiss()}>
              <Text style={styles.searchButtonText}>Search</Text>
            </Pressable>
          </View>

          <ReorderableList
            style={styles.list}
            data={visibleReminders}
            keyExtractor={(item) => String(item.id)}
            onReorder={handleReorder}
            shouldUpdateActiveItem
            ListEmptyComponent={
              <Text style={styles.empty}>
                {query ? `No reminders match "${searchQuery.trim()}".` : 'No reminders yet. Tap + to add one.'}
              </Text>
            }
            renderItem={({ item }: ListRenderItemInfo<Reminder>) => (
              <ReminderRow
                item={item}
                now={now}
                dragDisabled={!!query}
                onPressDetail={() => setDetailReminder(item)}
                onEdit={() => openEditModal(item)}
                onDelete={() => handleDelete(item)}
              />
            )}
          />

          <Pressable style={styles.fab} onPress={openAddModal}>
            <Text style={styles.fabText}>+</Text>
          </Pressable>
        </>
      )}

      <Modal visible={modalVisible} animationType="slide" transparent>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <View style={styles.sheetWrapper}>
          <Animated.ScrollView
            style={[styles.modalCard, { transform: [{ translateY: editSheetSwipe.translateY }] }]}
            contentContainerStyle={[styles.modalCardContent, { paddingBottom: insets.bottom + 20 }]}
            keyboardShouldPersistTaps="handled"
          >
            <View style={styles.sheetHandleSpacer} />
            <Text style={styles.modalHeader}>
              {editingId !== null ? 'Edit Reminder' : 'New Reminder'}
            </Text>

            <Text style={styles.label}>Title</Text>
            <TextInput
              style={[styles.input, titleError && styles.inputError]}
              value={title}
              onChangeText={(text) => {
                setTitle(text);
                if (text.trim()) setTitleError(false);
              }}
              placeholder="e.g. Linda's Birthday"
            />

            <Text style={styles.label}>Starting day</Text>
            <Pressable style={styles.input} onPress={() => setShowDatePicker(true)}>
              <Text>{startDate.toDateString()}</Text>
            </Pressable>
            {showDatePicker && (
              <DateTimePicker
                value={startDate}
                mode="date"
                display={Platform.OS === 'ios' ? 'inline' : 'default'}
                onValueChange={(_event, selected) => {
                  setShowDatePicker(Platform.OS === 'ios');
                  setStartDate(startOfDay(selected));
                }}
                onDismiss={() => setShowDatePicker(false)}
              />
            )}

            <Text style={styles.label}>Notification time</Text>
            <Pressable style={styles.input} onPress={() => setShowTimePicker(true)}>
              <Text>{formatTime(notificationTime)}</Text>
            </Pressable>
            {showTimePicker && (
              <DateTimePicker
                value={notificationTime}
                mode="time"
                display={Platform.OS === 'ios' ? 'spinner' : 'default'}
                onValueChange={(_event, selected) => {
                  setShowTimePicker(Platform.OS === 'ios');
                  setNotificationTime(selected);
                }}
                onDismiss={() => setShowTimePicker(false)}
              />
            )}

            <View style={styles.repeatHeaderRow}>
              <Text style={styles.label}>Repeat every</Text>
              <View style={styles.happensOnceRow}>
                <Text style={styles.happensOnceLabel}>Happens once</Text>
                <Switch
                  value={!repeats}
                  onValueChange={(value) => {
                    setRepeats(!value);
                    if (value) setIntervalValueError(false);
                  }}
                />
              </View>
            </View>
            <View style={styles.intervalRow}>
              <TextInput
                style={[
                  styles.input,
                  styles.intervalValueInput,
                  !repeats && styles.inputDisabled,
                  intervalValueError && styles.inputError,
                ]}
                value={intervalValue}
                onChangeText={(text) => {
                  const digitsOnly = text.replace(/[^0-9]/g, '');
                  setIntervalValue(digitsOnly);
                  if (digitsOnly && parseInt(digitsOnly, 10) >= 1) setIntervalValueError(false);
                }}
                keyboardType="number-pad"
                editable={repeats}
              />
              <View style={[styles.unitPickerWrapper, !repeats && styles.inputDisabled]}>
                <Picker
                  selectedValue={intervalUnit}
                  onValueChange={(value) => setIntervalUnit(value)}
                  enabled={repeats}
                  mode="dropdown"
                  style={styles.unitPicker}
                >
                  {INTERVAL_UNITS.map((unit) => (
                    <Picker.Item
                      key={unit}
                      label={unitLabel(unit, intervalValue === '1' ? 1 : 2)}
                      value={unit}
                    />
                  ))}
                </Picker>
              </View>
            </View>

            <Text style={styles.label}>Tag colour</Text>
            <Pressable
              ref={tagColorFieldRef}
              style={styles.input}
              onPress={() => {
                tagColorFieldRef.current?.measureInWindow((x, y, width, height) => {
                  setTagColorDropdownLayout({ x, y, width, height });
                  setTagColorDropdownOpen(true);
                });
              }}
            >
              <View style={styles.tagColorTriggerRow}>
                <View style={styles.tagColorRow}>
                  <TagColorDot hex={tagColorHex(tagColor)} />
                  <Text>{tagColorLabel(tagColor)}</Text>
                </View>
                <Ionicons name="chevron-down" size={18} color="#666" />
              </View>
            </Pressable>

            <View style={styles.modalActions}>
              <Pressable style={styles.secondaryButton} onPress={closeEditModal}>
                <Text>{editingId !== null ? 'Discard' : 'Cancel'}</Text>
              </Pressable>
              <Pressable style={styles.primaryButton} onPress={handleSubmit}>
                <Text style={styles.primaryButtonText}>
                  {editingId !== null ? 'Submit' : 'Save'}
                </Text>
              </Pressable>
            </View>
          </Animated.ScrollView>
          <Animated.View
            style={[
              styles.sheetHandleRow,
              styles.sheetHandleRowOverlay,
              { transform: [{ translateY: editSheetSwipe.translateY }] },
            ]}
            {...editSheetSwipe.panHandlers}
          >
            <View style={styles.sheetHandleBar} />
          </Animated.View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={tagColorDropdownOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setTagColorDropdownOpen(false)}
      >
        <Pressable style={styles.tagColorDropdownBackdrop} onPress={() => setTagColorDropdownOpen(false)}>
          {tagColorDropdownLayout && (() => {
            const screenHeight = Dimensions.get('window').height;
            const spaceBelow = screenHeight - (tagColorDropdownLayout.y + tagColorDropdownLayout.height);
            const openUpward = spaceBelow < TAG_COLOR_DROPDOWN_HEIGHT;
            const top = openUpward
              ? tagColorDropdownLayout.y - TAG_COLOR_DROPDOWN_HEIGHT - 4
              : tagColorDropdownLayout.y + tagColorDropdownLayout.height + 4;
            return (
              <View
                style={[
                  styles.tagColorDropdownList,
                  { left: tagColorDropdownLayout.x, width: tagColorDropdownLayout.width, top },
                ]}
              >
                <Pressable
                  style={styles.tagColorDropdownItem}
                  onPress={() => {
                    setTagColor(null);
                    setTagColorDropdownOpen(false);
                  }}
                >
                  <TagColorDot hex={null} />
                  <Text style={styles.tagColorDropdownItemText}>None</Text>
                </Pressable>
                {TAG_COLORS.map((option) => (
                  <Pressable
                    key={option.key}
                    style={styles.tagColorDropdownItem}
                    onPress={() => {
                      setTagColor(option.key);
                      setTagColorDropdownOpen(false);
                    }}
                  >
                    <TagColorDot hex={option.hex} />
                    <Text style={styles.tagColorDropdownItemText}>{option.label}</Text>
                  </Pressable>
                ))}
              </View>
            );
          })()}
        </Pressable>
      </Modal>

      <Modal
        visible={soundDropdownOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setSoundDropdownOpen(false)}
      >
        <Pressable style={styles.tagColorDropdownBackdrop} onPress={() => setSoundDropdownOpen(false)}>
          {soundDropdownLayout && (() => {
            const screenHeight = Dimensions.get('window').height;
            const spaceBelow = screenHeight - (soundDropdownLayout.y + soundDropdownLayout.height);
            const openUpward = spaceBelow < SOUND_DROPDOWN_HEIGHT;
            const top = openUpward
              ? soundDropdownLayout.y - SOUND_DROPDOWN_HEIGHT - 4
              : soundDropdownLayout.y + soundDropdownLayout.height + 4;
            return (
              <View
                style={[
                  styles.tagColorDropdownList,
                  { left: soundDropdownLayout.x, width: soundDropdownLayout.width, top },
                ]}
              >
                {NOTIFICATION_SOUNDS.map((option) => (
                  <Pressable
                    key={option.id}
                    style={styles.tagColorDropdownItem}
                    onPress={() => {
                      setSoundDropdownOpen(false);
                      changeNotificationSound(option.id);
                    }}
                  >
                    <Ionicons
                      name={option.id === notificationSoundId ? 'volume-high' : 'volume-medium-outline'}
                      size={20}
                      color="#2f6fed"
                    />
                    <Text style={styles.tagColorDropdownItemText}>{option.label}</Text>
                  </Pressable>
                ))}
              </View>
            );
          })()}
        </Pressable>
      </Modal>

      <Modal visible={detailReminder !== null} animationType="slide" transparent>
        <Pressable style={styles.modalOverlay} onPress={() => setDetailReminder(null)}>
          <Animated.View
            style={[styles.modalCard, { transform: [{ translateY: detailSheetSwipe.translateY }] }]}
          >
            <View style={styles.sheetHandleRow} {...detailSheetSwipe.panHandlers}>
              <View style={styles.sheetHandleBar} />
            </View>
            <Pressable
              style={[styles.modalCardContent, { paddingBottom: insets.bottom + 20 }]}
              onPress={() => {}}
            >
              {detailReminder && (
              <>
                <Text style={styles.modalHeader}>{detailReminder.title}</Text>

                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Starting date and time</Text>
                  <Text style={styles.detailValue}>{formatDateTime(new Date(detailReminder.startDate))}</Text>
                </View>

                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Repetition</Text>
                  <Text style={styles.detailValue}>{repeatLabel(detailReminder)}</Text>
                </View>

                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Creation date and time</Text>
                  <Text style={styles.detailValue}>{formatDateTime(new Date(detailReminder.createdAt))}</Text>
                </View>

                <View style={[styles.detailRow, styles.detailRowLast]}>
                  <Text style={styles.detailLabel}>Tag colour</Text>
                  <View style={styles.tagColorRow}>
                    <TagColorDot hex={tagColorHex(detailReminder.tagColor)} />
                    <Text style={styles.detailValue}>{tagColorLabel(detailReminder.tagColor)}</Text>
                  </View>
                </View>

                <View style={styles.modalActions}>
                  <Pressable style={styles.secondaryButton} onPress={() => setDetailReminder(null)}>
                    <Text>Close</Text>
                  </Pressable>
                  <Pressable
                    style={styles.primaryButton}
                    onPress={() => {
                      const reminder = detailReminder;
                      setDetailReminder(null);
                      openEditModal(reminder);
                    }}
                  >
                    <Text style={styles.primaryButtonText}>Edit</Text>
                  </Pressable>
                </View>
              </>
            )}
            </Pressable>
          </Animated.View>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#fff',
    paddingTop: 60,
    paddingHorizontal: 20,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  header: {
    fontSize: 28,
    fontWeight: '700',
  },
  headerIcons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 16,
  },
  headerIconButton: {
    padding: 4,
  },
  settingsContainer: {
    paddingTop: 8,
  },
  volumeHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  volumeTrack: {
    height: 32,
    justifyContent: 'center',
  },
  volumeTrackFill: {
    height: 4,
    borderRadius: 2,
    backgroundColor: '#ccc',
  },
  volumeThumb: {
    position: 'absolute',
    top: 4,
    width: 24,
    height: 24,
    borderRadius: 12,
    backgroundColor: '#2f6fed',
    elevation: 2,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 12,
  },
  searchInput: {
    flex: 1,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#ccc',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  searchButton: {
    backgroundColor: '#2f6fed',
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  searchButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  list: {
    flex: 1,
  },
  empty: {
    color: '#888',
    marginTop: 40,
    textAlign: 'center',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 14,
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#ddd',
    backgroundColor: '#fff',
  },
  rowActive: {
    backgroundColor: '#eef3ff',
    borderRadius: 10,
    elevation: 6,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    transform: [{ scale: 1.03 }],
  },
  rowTitle: {
    fontSize: 17,
    fontWeight: '600',
  },
  rowSubtitle: {
    fontSize: 13,
    color: '#666',
    marginTop: 2,
  },
  iconButton: {
    paddingHorizontal: 8,
    paddingVertical: 8,
  },
  fab: {
    position: 'absolute',
    right: 24,
    bottom: 40,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: '#2f6fed',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  fabText: {
    color: '#fff',
    fontSize: 30,
    lineHeight: 32,
  },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    maxHeight: '92%',
  },
  modalCardContent: {
    padding: 20,
  },
  sheetWrapper: {
    width: '100%',
  },
  sheetHandleRow: {
    paddingVertical: 10,
    alignItems: 'center',
  },
  sheetHandleRowOverlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
  },
  sheetHandleBar: {
    width: 36,
    height: 5,
    borderRadius: 2.5,
    backgroundColor: '#ccc',
  },
  sheetHandleSpacer: {
    height: 24,
  },
  modalHeader: {
    fontSize: 20,
    fontWeight: '700',
    marginBottom: 16,
  },
  label: {
    fontSize: 13,
    color: '#666',
    marginTop: 12,
    marginBottom: 6,
  },
  detailValue: {
    fontSize: 16,
    color: '#111',
  },
  detailRow: {
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#e2e2e2',
  },
  detailRowLast: {
    borderBottomWidth: 0,
    paddingBottom: 0,
  },
  detailLabel: {
    fontSize: 13,
    color: '#666',
    marginBottom: 6,
  },
  tagColorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  tagColorDot: {
    borderWidth: 1,
    borderColor: '#ccc',
  },
  tagColorDotNone: {
    backgroundColor: 'transparent',
  },
  tagColorTriggerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  tagColorDropdownBackdrop: {
    flex: 1,
  },
  tagColorDropdownList: {
    position: 'absolute',
    backgroundColor: '#fff',
    borderRadius: 8,
    paddingVertical: 8,
    elevation: 6,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
  },
  tagColorDropdownItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
    paddingHorizontal: 16,
    height: TAG_COLOR_DROPDOWN_ITEM_HEIGHT,
  },
  tagColorDropdownItemText: {
    fontSize: 16,
    color: '#111',
  },
  input: {
    height: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#ccc',
    borderRadius: 8,
    paddingHorizontal: 12,
    justifyContent: 'center',
    textAlignVertical: 'center',
  },
  inputDisabled: {
    opacity: 0.4,
  },
  inputError: {
    borderWidth: 1.5,
    borderColor: '#d32f2f',
  },
  repeatHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 12,
  },
  happensOnceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  happensOnceLabel: {
    fontSize: 13,
    color: '#666',
  },
  intervalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  intervalValueInput: {
    width: 64,
  },
  unitPickerWrapper: {
    flex: 1,
    height: 44,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#ccc',
    borderRadius: 8,
    justifyContent: 'center',
    overflow: 'hidden',
  },
  unitPicker: {
    color: '#333',
    height: 54,
    marginTop: -5,
    marginBottom: -5,
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    marginTop: 24,
    gap: 12,
  },
  secondaryButton: {
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  primaryButton: {
    backgroundColor: '#2f6fed',
    borderRadius: 8,
    paddingVertical: 10,
    paddingHorizontal: 20,
  },
  primaryButtonText: {
    color: '#fff',
    fontWeight: '600',
  },
  calendarContainer: {
    flex: 1,
  },
  calendarHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 24,
    marginBottom: 12,
  },
  calendarNavButton: {
    padding: 6,
  },
  calendarHeaderTitle: {
    fontSize: 18,
    fontWeight: '700',
    minWidth: 160,
    textAlign: 'center',
  },
  monthGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  monthCell: {
    width: '33.33%',
    aspectRatio: 1.6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  monthCellSelected: {
    backgroundColor: '#eef3ff',
    borderRadius: 10,
  },
  monthCellText: {
    fontSize: 16,
    color: '#333',
  },
  monthCellTextSelected: {
    color: '#2f6fed',
    fontWeight: '700',
  },
  weekDaysRow: {
    flexDirection: 'row',
  },
  weekDayLabel: {
    width: `${100 / 7}%`,
    textAlign: 'center',
    fontSize: 12,
    color: '#888',
    marginBottom: 4,
  },
  dayGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  dayCell: {
    width: `${100 / 7}%`,
    aspectRatio: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayCellSelected: {
    backgroundColor: '#eef3ff',
    borderRadius: 10,
  },
  dayNumberWrap: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayNumberWrapToday: {
    backgroundColor: '#2f6fed',
  },
  dayNumberText: {
    fontSize: 15,
    color: '#333',
  },
  dayNumberTextOutside: {
    color: '#ccc',
  },
  dayNumberTextToday: {
    color: '#fff',
    fontWeight: '700',
  },
  dayDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginTop: 3,
  },
  dayDotEmpty: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginTop: 3,
    borderWidth: 1,
    borderColor: '#999',
    backgroundColor: 'transparent',
  },
  multiColorDot: {
    flexDirection: 'row',
    overflow: 'hidden',
    marginTop: 3,
  },
  selectedDayPanel: {
    marginTop: 16,
    paddingTop: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#ddd',
  },
  selectedDayHeader: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 8,
  },
  occurrenceRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#eee',
  },
  occurrenceTitle: {
    fontSize: 15,
    fontWeight: '600',
    flex: 1,
  },
  occurrenceTime: {
    fontSize: 14,
    color: '#666',
  },
});
