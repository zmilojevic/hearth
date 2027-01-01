/// <reference types="vite/client" />

/** Added by the Android app's WebView; absent in browsers and older APKs. */
interface HearthAndroid {
  setToken(token: string): void
  clearToken(): void
  alertsEnabled(): boolean
  setAlertsEnabled(on: boolean): void
  /** Chat of a tapped alert notification, '' if none. */
  takePendingChat(): string
}
interface Window {
  HearthAndroid?: HearthAndroid
}
