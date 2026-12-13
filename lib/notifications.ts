import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldPlaySound: true,
    shouldSetBadge: false,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type NotificationSound = { id: string; label: string; file: string };

// Bundled via the expo-notifications config plugin (see app.json) — on Android
// a channel's sound is locked in at creation, so there's one channel per
// sound rather than one shared channel whose sound gets swapped out.
export const NOTIFICATION_SOUNDS: NotificationSound[] = [
  { id: 'chime', label: 'Chime', file: 'chime.wav' },
  { id: 'bell', label: 'Bell', file: 'bell.wav' },
  { id: 'ping', label: 'Ping', file: 'ping.wav' },
  { id: 'marimba', label: 'Marimba', file: 'marimba.wav' },
  { id: 'alert', label: 'Alert', file: 'alert.wav' },
];

export const DEFAULT_NOTIFICATION_SOUND_ID = NOTIFICATION_SOUNDS[0].id;

function soundOption(soundId: string): NotificationSound {
  return NOTIFICATION_SOUNDS.find((s) => s.id === soundId) ?? NOTIFICATION_SOUNDS[0];
}

function channelIdForSound(soundId: string): string {
  return `reminders-${soundId}`;
}

export async function requestNotificationPermissions(): Promise<boolean> {
  const { status: existingStatus } = await Notifications.getPermissionsAsync();
  if (existingStatus === 'granted') return true;

  const { status } = await Notifications.requestPermissionsAsync();
  return status === 'granted';
}

// Finds the next occurrence of startDate + k*intervalDays that is >= now.
export function computeNextDueDate(startDate: Date, intervalDays: number, now: Date): Date {
  if (startDate.getTime() >= now.getTime()) return startDate;

  const elapsedDays = (now.getTime() - startDate.getTime()) / MS_PER_DAY;
  const intervalsPassed = Math.ceil(elapsedDays / intervalDays);
  return new Date(startDate.getTime() + intervalsPassed * intervalDays * MS_PER_DAY);
}

// `content.sound` (with extension) covers Android <8 and iOS; on Android 8+ a
// notification's sound is actually decided by its channel, so the channel id
// belongs on the *trigger*, not the content — a common mix-up since it reads
// like a content-level concern.
function androidChannelTriggerField(soundId: string) {
  return Platform.OS === 'android' ? { channelId: channelIdForSound(soundId) } : {};
}

async function scheduleOneShot(title: string, dueDate: Date, soundId: string): Promise<string> {
  const seconds = Math.max(1, Math.round((dueDate.getTime() - Date.now()) / 1000));
  return Notifications.scheduleNotificationAsync({
    content: { title, body: "It's time!", sound: soundOption(soundId).file },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
      seconds,
      ...androidChannelTriggerField(soundId),
    },
  });
}

// A native, OS-managed repeating trigger: once scheduled, the OS keeps firing
// it every intervalDays with no app code involved, so delivery doesn't depend
// on the app ever being reopened.
async function scheduleRepeating(title: string, intervalDays: number, soundId: string): Promise<string> {
  return Notifications.scheduleNotificationAsync({
    content: { title, body: "It's time!", sound: soundOption(soundId).file },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
      seconds: intervalDays * 24 * 60 * 60,
      repeats: true,
      ...androidChannelTriggerField(soundId),
    },
  });
}

// Schedules a precise one-shot for the very next due date (so it lands exactly
// on the chosen start day/time), plus — unless the reminder only happens once —
// a native repeating trigger that covers every occurrence after that indefinitely.
export async function scheduleReminderNotifications(
  title: string,
  firstDueDate: Date,
  intervalDays: number,
  repeats: boolean,
  soundId: string
): Promise<{ notificationId: string; repeatingNotificationId: string | null }> {
  const notificationId = await scheduleOneShot(title, firstDueDate, soundId);
  const repeatingNotificationId = repeats ? await scheduleRepeating(title, intervalDays, soundId) : null;
  return { notificationId, repeatingNotificationId };
}

// Fires ~1 second later so the Settings screen can let the user hear a sound
// option through the real notification path before committing to it.
export async function scheduleTestNotification(soundId: string): Promise<void> {
  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'Yadoo',
      body: 'This is how your reminders will sound.',
      sound: soundOption(soundId).file,
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.TIME_INTERVAL,
      seconds: 1,
      ...androidChannelTriggerField(soundId),
    },
  });
}

export async function cancelNotification(notificationId: string | null) {
  if (!notificationId) return;
  await Notifications.cancelScheduledNotificationAsync(notificationId).catch(() => {});
}

// One channel per bundled sound — Android locks a channel's sound in at
// creation, so switching sounds means switching which channel a notification
// targets rather than editing a shared one. Awaited by the caller so no
// notification can be scheduled against a channel before it exists.
export async function androidChannelSetup() {
  if (Platform.OS !== 'android') return;
  await Promise.all(
    NOTIFICATION_SOUNDS.map((sound) =>
      Notifications.setNotificationChannelAsync(channelIdForSound(sound.id), {
        name: `Reminders (${sound.label})`,
        importance: Notifications.AndroidImportance.DEFAULT,
        sound: sound.file,
      })
    )
  );
}
