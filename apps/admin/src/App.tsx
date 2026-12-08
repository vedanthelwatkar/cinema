import { useEffect } from 'react';
import { Spin } from 'antd';
import { Route, Routes } from 'react-router';
import { useAuth } from './auth/store';
import { AppLayout } from './layout/AppLayout';
import { LoginPage } from './pages/LoginPage';
import { PlaceholderPage } from './pages/PlaceholderPage';
import { NAV } from './nav';
import { MastersPage } from './pages/MastersPage';
import { CompanyPage } from './pages/CompanyPage';
import { CinemaPage } from './pages/CinemaPage';
import { MasterListPage } from './masters/MasterListPage';
import { CINEMAS, DISTRIBUTORS, MOVIES, PEOPLE, SCREENS } from './masters/resources';
import { MoviePage } from './movies/MoviePage';
import { TaxPoliciesPage } from './tax/TaxPoliciesPage';
import { TaxPolicyPage } from './tax/TaxPolicyPage';
import { ShowTaxRulesPage } from './tax/ShowTaxRulesPage';
import { TaxSimulatorPage } from './tax/TaxSimulatorPage';
import { ScreenPage } from './screens/ScreenPage';
import { UsersPage } from './users/UsersPage';
import { RolesPage } from './users/RolesPage';

/** Screens built so far; every other nav entry is still a placeholder. */
const BUILT = new Set([
  '/masters',
  '/cinemas',
  '/screens',
  '/users',
  '/roles',
  '/movies',
  '/movies/distributors',
  '/movies/people',
  '/tax',
  '/tax/show-tax',
  '/tax/simulator',
]);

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
        {NAV.flatMap((g) => g.items)
          .filter((i) => !BUILT.has(i.path))
          .map((i) => (
            <Route key={i.key} path={i.path} element={<PlaceholderPage title={i.label} />} />
          ))}
        <Route path="/masters" element={<MastersPage />} />
        <Route path="/masters/companies/:id" element={<CompanyPage />} />
        <Route path="/masters/:key" element={<MastersPage />} />
        <Route path="/cinemas" element={<MasterListPage resource={CINEMAS} />} />
        <Route path="/cinemas/:id" element={<CinemaPage />} />
        <Route path="/screens" element={<MasterListPage resource={SCREENS} />} />
        <Route path="/screens/:id" element={<ScreenPage />} />
        <Route path="/movies" element={<MasterListPage resource={MOVIES} />} />
        <Route path="/movies/distributors" element={<MasterListPage resource={DISTRIBUTORS} />} />
        <Route path="/movies/people" element={<MasterListPage resource={PEOPLE} />} />
        <Route path="/movies/:id" element={<MoviePage />} />
        <Route path="/tax" element={<TaxPoliciesPage />} />
        <Route path="/tax/policies/:id" element={<TaxPolicyPage />} />
        <Route path="/tax/show-tax" element={<ShowTaxRulesPage />} />
        <Route path="/tax/simulator" element={<TaxSimulatorPage />} />
        <Route path="/users" element={<UsersPage />} />
        <Route path="/roles" element={<RolesPage />} />
        <Route path="*" element={<PlaceholderPage title="Not found" />} />
      </Route>
    </Routes>
  );
}
