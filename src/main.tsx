import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { legacyApi } from './services/httpClient'
import './index.css'

// Point window.api at the HTTP-backed client so every component
// (ImportContainerForm, TransferForm, ModernTradeGrnForm, etc.)
// talks to the Linux server instead of a local SQLite DB.
;(window as any).api = legacyApi

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
