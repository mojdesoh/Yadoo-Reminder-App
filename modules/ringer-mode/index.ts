import { requireNativeModule } from 'expo-modules-core';

export type RingerMode = 'normal' | 'vibrate' | 'silent';

type RingerModeNativeModule = {
  getRingerMode(): RingerMode;
};

const native = requireNativeModule<RingerModeNativeModule>('RingerMode');

export function getRingerMode(): RingerMode {
  return native.getRingerMode();
}
