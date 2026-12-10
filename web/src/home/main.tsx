import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'leaflet/dist/leaflet.css'
import '../index.css'
import './home.css'
import HomeApp from './HomeApp.tsx'

import '../theme.css'
import '../responsive.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')

createRoot(root).render(
  <StrictMode>
    <HomeApp />
  </StrictMode>,
)
