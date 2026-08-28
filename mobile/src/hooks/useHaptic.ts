import { useCallback, useEffect, useState } from 'react';
import { haptics, type HapticImpactStyle, type HapticNotificationType } from '../services/haptics';

export function useHaptic() {
  const [enabled, setEnabledState] = useState(() => haptics.isEnabled());

  useEffect(() => {
    return haptics.subscribe((val) => setEnabledState(val));
  }, []);

  const setEnabled = useCallback((val: boolean) => {
    haptics.setEnabled(val);
  }, []);

  const impact = useCallback((style: HapticImpactStyle = 'light') => {
    return haptics.impact(style);
  }, []);

  const notification = useCallback((type: HapticNotificationType) => {
    return haptics.notification(type);
  }, []);

  const selection = useCallback(() => {
    return haptics.selection();
  }, []);

  return {
    enabled,
    setEnabled,
    impact,
    notification,
    selection,
    tick: useCallback(() => haptics.impact('tick'), []),
    light: useCallback(() => haptics.impact('light'), []),
    medium: useCallback(() => haptics.impact('medium'), []),
    heavy: useCallback(() => haptics.impact('heavy'), []),
    rigid: useCallback(() => haptics.impact('rigid'), []),
    success: useCallback(() => haptics.notification('success'), []),
    warning: useCallback(() => haptics.notification('warning'), []),
    error: useCallback(() => haptics.notification('error'), []),
  };
}

export { haptics, type HapticImpactStyle, type HapticNotificationType };
