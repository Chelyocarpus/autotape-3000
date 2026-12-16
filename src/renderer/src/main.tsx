import './index.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { prefetchSettings } from './hooks/useIpc'

const root = document.getElementById('root')
if (!root) throw new Error('No #root element found')

// Start reading settings right away so the Settings tab never has to show a loading state.
// A failure here is fine: the hook retries when a component actually needs them.
void prefetchSettings().catch(() => {})

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>
)
