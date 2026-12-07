import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

function App() {
  return <main>Booking app — coming soon.</main>;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
