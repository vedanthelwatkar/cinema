import { lazy, useEffect } from 'react';
import type { ComponentType } from 'react';
import { Spin } from 'antd';
import { Route, Routes } from 'react-router';
import { useAuth } from './auth/store';
import { AppLayout } from './layout/AppLayout';
import { LoginPage } from './pages/LoginPage';
import { PlaceholderPage } from './pages/PlaceholderPage';
import { NAV } from './nav';
import { CINEMAS, DISTRIBUTORS, MOVIES, PEOPLE, SCREENS } from './masters/resources';

/** Each screen is its own download, fetched when first opened. */
const screen = <P,>(load: () => Promise<ComponentType<P>>) => lazy(async () => ({ default: await load() }));

const MastersPage = screen(async () => (await import('./pages/MastersPage')).MastersPage);
const SharedListsPage = screen(async () => (await import('./pages/MastersPage')).SharedListsPage);
const CompanyPage = screen(async () => (await import('./pages/CompanyPage')).CompanyPage);
const CinemaPage = screen(async () => (await import('./pages/CinemaPage')).CinemaPage);
const MasterListPage = screen(async () => (await import('./masters/MasterListPage')).MasterListPage);
const MoviePage = screen(async () => (await import('./movies/MoviePage')).MoviePage);
const SchedulePage = screen(async () => (await import('./schedule/SchedulePage')).SchedulePage);
const TaxPoliciesPage = screen(async () => (await import('./tax/TaxPoliciesPage')).TaxPoliciesPage);
const TaxPolicyPage = screen(async () => (await import('./tax/TaxPolicyPage')).TaxPolicyPage);
const ShowTaxRulesPage = screen(async () => (await import('./tax/ShowTaxRulesPage')).ShowTaxRulesPage);
const TaxSimulatorPage = screen(async () => (await import('./tax/TaxSimulatorPage')).TaxSimulatorPage);
const ScreenPage = screen(async () => (await import('./screens/ScreenPage')).ScreenPage);
const UsersPage = screen(async () => (await import('./users/UsersPage')).UsersPage);
const RolesPage = screen(async () => (await import('./users/RolesPage')).RolesPage);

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
  '/schedules',
  '/tax',
  '/tax/show-tax',
  '/tax/simulator',
  '/platform/masters',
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
        <Route path="/platform/masters" element={<SharedListsPage />} />
        <Route path="/platform/masters/:key" element={<SharedListsPage />} />
        <Route path="/cinemas" element={<MasterListPage resource={CINEMAS} />} />
        <Route path="/cinemas/:id" element={<CinemaPage />} />
        <Route path="/screens" element={<MasterListPage resource={SCREENS} />} />
        <Route path="/screens/:id" element={<ScreenPage />} />
        <Route path="/movies" element={<MasterListPage resource={MOVIES} />} />
        <Route path="/movies/distributors" element={<MasterListPage resource={DISTRIBUTORS} />} />
        <Route path="/movies/people" element={<MasterListPage resource={PEOPLE} />} />
        <Route path="/movies/:id" element={<MoviePage />} />
        <Route path="/schedules" element={<SchedulePage />} />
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
