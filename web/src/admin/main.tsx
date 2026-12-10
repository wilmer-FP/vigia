import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import 'leaflet/dist/leaflet.css'
import '../index.css'
import './admin.css'
import AdminApp from './AdminApp.tsx'

import '../theme.css'
import '../responsive.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')

createRoot(root).render(
  <StrictMode>
    <AdminApp />
  </StrictMode>,
)
