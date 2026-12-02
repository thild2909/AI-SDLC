'use client';
/**
 * Light / dark / system theme. The preference lives in this browser (localStorage); `.dark` on <html> drives every
 * `dark:` utility (app/globals.css `@custom-variant dark`). lib/theme-boot.ts THEME_BOOT_SCRIPT runs before paint.
 */
import { useCallback, useEffect, useState } from 'react';

import { THEME_KEY, type ThemePref } from './theme-boot';

export { THEME_KEY, type ThemePref };

export const parseTheme = (v: string | null | undefined): ThemePref => (v === 'light' || v === 'dark' ? v : 'system');

function systemDark() { return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches; }

export function applyTheme(pref: ThemePref) {
  const dark = pref === 'dark' || (pref === 'system' && systemDark());
  document.documentElement.classList.toggle('dark', dark);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#1f1e1d' : '#f5f4ed');
}

export function useTheme() {
  const [pref, setPref] = useState<ThemePref>('system');
  useEffect(() => { setPref(parseTheme(localStorage.getItem(THEME_KEY))); }, []);
  // "System" follows the OS live.
  useEffect(() => {
    applyTheme(pref);
    if (pref !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const on = () => applyTheme('system');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [pref]);
  const set = useCallback((p: ThemePref) => {
    try { localStorage.setItem(THEME_KEY, p); } catch { /* ignore */ }
    setPref(p);
  }, []);
  return { pref, set };
}
