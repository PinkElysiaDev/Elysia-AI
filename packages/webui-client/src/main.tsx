import './styles/tokens.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'

const ROOT_ELEMENT_ID = 'root'

/**
 * Mount the React 19 control plane application into the host DOM container.
 *
 * @param container - Optional target DOM node; defaults to `#root`.
 */
export function mountWebuiClient(
  container: HTMLElement | null = document.getElementById(ROOT_ELEMENT_ID),
): void {
  if (!container) return
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}

if (typeof document !== 'undefined') {
  mountWebuiClient()
}
