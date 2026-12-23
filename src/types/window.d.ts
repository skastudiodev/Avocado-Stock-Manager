// Ambient typing for the preload bridge (window.api).
import type { StockApi } from './api'

declare global {
  interface Window {
    api: StockApi
  }
}

export {}
