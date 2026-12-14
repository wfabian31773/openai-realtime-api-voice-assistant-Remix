import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import './index.css'
import { reportClientEvent } from './lib/clientEvents'

// A full page load (or reload) of the Hub, with where it landed: tells a
// browser reload apart from an in-app redirect when the screen "blinks".
try {
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
  reportClientEvent('page_load', { path: window.location.pathname, type: nav?.type ?? null })
} catch {
  /* logging only */
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
