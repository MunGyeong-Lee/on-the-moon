import { Moon } from 'lucide-react'
import { createRoot } from 'react-dom/client'

function Moonlight() {
  return (
    <main style={{
      display: 'grid', minHeight: '100vh', placeContent: 'center', justifyItems: 'center',
      color: '#F3F2FF', fontFamily: 'system-ui, sans-serif',
      background: 'radial-gradient(ellipse at center, #25233E, #141522 65%)'
    }}>
      <Moon size={56} strokeWidth={1.4} color="#B7A8FF" aria-hidden="true" />
      <h1 style={{ fontSize: 32, fontWeight: 600, margin: '18px 0 0' }}>On The Moon</h1>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<Moonlight />)
