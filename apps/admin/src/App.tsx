import { useEffect } from 'react';
import { Spin } from 'antd';
import { Route, Routes } from 'react-router';
import { useAuth } from './auth/store';
import { AppLayout } from './layout/AppLayout';
import { LoginPage } from './pages/LoginPage';
import { PlaceholderPage } from './pages/PlaceholderPage';
import { NAV } from './nav';

export function App() {
  const status = useAuth((s) => s.status);
  const bootstrap = useAuth((s) => s.bootstrap);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  if (status === 'unknown') return <Spin fullscreen />;
  if (status === 'anonymous') return <LoginPage />;

  return (
    <Routes>
      <Route element={<AppLayout />}>
        {NAV.flatMap((g) => g.items).map((i) => (
          <Route key={i.key} path={i.path} element={<PlaceholderPage title={i.label} />} />
        ))}
        <Route path="*" element={<PlaceholderPage title="Not found" />} />
      </Route>
    </Routes>
  );
}
