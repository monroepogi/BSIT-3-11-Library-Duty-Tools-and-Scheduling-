import { Injectable, signal } from '@angular/core';

const THEME_STORAGE_KEY = 'vits-theme';

@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly isDark = signal(false);

  constructor() {
    let dark = false;
    if (typeof localStorage !== 'undefined') {
      dark = localStorage.getItem(THEME_STORAGE_KEY) === 'dark';
    }
    this.apply(dark);
  }

  toggle(): void {
    this.apply(!this.isDark());
  }

  setDark(dark: boolean): void {
    this.apply(dark);
  }

  private apply(dark: boolean): void {
    this.isDark.set(dark);
    const mode = dark ? 'dark' : 'light';
    if (typeof document !== 'undefined') {
      document.documentElement.dataset['vitsTheme'] = mode;
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(THEME_STORAGE_KEY, mode);
    }
  }
}
