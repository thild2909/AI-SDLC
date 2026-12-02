/** Server-safe theme constants (lib/theme.ts is the client hook). */
export type ThemePref = 'light' | 'dark' | 'system';
export const THEME_KEY = 'msn.theme';

/** Runs in <head> before first paint: applies `.dark` from the stored preference (or the OS when "system"). */
export const THEME_BOOT_SCRIPT = `(function(){try{var p=localStorage.getItem('${THEME_KEY}');var d=p==='dark'||(p!=='light'&&matchMedia('(prefers-color-scheme: dark)').matches);var r=document.documentElement;r.classList.toggle('dark',d);var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute('content',d?'#1f1e1d':'#f5f4ed');}catch(e){}})();`;
