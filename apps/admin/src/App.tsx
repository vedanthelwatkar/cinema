import { lazy, useEffect } from 'react';
import type { ComponentType } from 'react';
import { Button, Result, Spin } from 'antd';
import { Route, Routes } from 'react-router';
import { useAuth } from './auth/store';
import { AppLayout } from './layout/AppLayout';
import { LoginPage } from './pages/LoginPage';
import { HomePage } from './pages/HomePage';
import { NotFoundPage } from './pages/NotFoundPage';

/** Each screen is its own download, fetched when first opened. */
const screen = <P,>(load: () => Promise<ComponentType<P>>) => lazy(async () => ({ default: await load() }));

const MastersPage = screen(async () => (await import('./pages/MastersPage')).MastersPage);
const SharedListsPage = screen(async () => (await import('./pages/MastersPage')).SharedListsPage);
const CompanyPage = screen(async () => (await import('./pages/CompanyPage')).CompanyPage);
const CinemaPage = screen(async () => (await import('./pages/CinemaPage')).CinemaPage);
/** A list page of one master; the definitions are a download of their own too. */
const listPage = (key: 'CINEMAS' | 'DISTRIBUTORS' | 'MOVIES' | 'PEOPLE' | 'SCREENS') =>
  screen(async () => {
    const [{ MasterListPage }, resources] = await Promise.all([
      import('./masters/MasterListPage'),
      import('./masters/resources'),
    ]);
    return () => <MasterListPage resource={resources[key]} />;
  });
const CinemasPage = listPage('CINEMAS');
const ScreensPage = listPage('SCREENS');
const MoviesPage = listPage('MOVIES');
const DistributorsPage = listPage('DISTRIBUTORS');
const PeoplePage = listPage('PEOPLE');
const MoviePage = screen(async () => (await import('./movies/MoviePage')).MoviePage);
const SchedulePage = screen(async () => (await import('./schedule/SchedulePage')).SchedulePage);
const TaxPoliciesPage = screen(async () => (await import('./tax/TaxPoliciesPage')).TaxPoliciesPage);
const TaxPolicyPage = screen(async () => (await import('./tax/TaxPolicyPage')).TaxPolicyPage);
const ShowTaxRulesPage = screen(async () => (await import('./tax/ShowTaxRulesPage')).ShowTaxRulesPage);
const TaxSimulatorPage = screen(async () => (await import('./tax/TaxSimulatorPage')).TaxSimulatorPage);
const ScreenPage = screen(async () => (await import('./screens/ScreenPage')).ScreenPage);
const UsersPage = screen(async () => (await import('./users/UsersPage')).UsersPage);
const RolesPage = screen(async () => (await import('./users/RolesPage')).RolesPage);
const PaymentAccountsPage = screen(
  async () => (await import('./settings/PaymentAccountsPage')).PaymentAccountsPage,
);
const BookingsPage = screen(async () => (await import('./bookings/BookingsPage')).BookingsPage);
const RefundsPage = screen(async () => (await import('./bookings/RefundsPage')).RefundsPage);
const PaymentsAttentionPage = screen(
  async () => (await import('./bookings/PaymentsAttentionPage')).PaymentsAttentionPage,
);

const VouchersPage = screen(async () => (await import('./vouchers/VouchersPage')).VouchersPage);
const VoucherPage = screen(async () => (await import('./vouchers/VoucherPage')).VoucherPage);

const MessagesPage = screen(async () => (await import('./settings/MessagesPage')).MessagesPage);
const SettingsPage = screen(async () => (await import('./settings/SettingsPage')).SettingsPage);

export function App() {
  const status = useAuth((s) => s.status);
  const bootstrap = useAuth((s) => s.bootstrap);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  if (status === 'unknown') return <Spin fullscreen />;
  if (status === 'unreachable')
    return (
      <Result
        status="warning"
        title="The server could not be reached"
        subTitle="You are not signed out. Check the connection and try again."
        extra={
          <Button type="primary" onClick={() => void bootstrap()}>
            Retry
          </Button>
        }
      />
    );
  if (status === 'anonymous') return <LoginPage />;

  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route path="/" element={<HomePage />} />
        <Route path="/masters" element={<MastersPage />} />
        <Route path="/masters/companies/:id" element={<CompanyPage />} />
        <Route path="/masters/:key" element={<MastersPage />} />
        <Route path="/platform/masters" element={<SharedListsPage />} />
        <Route path="/platform/masters/:key" element={<SharedListsPage />} />
        <Route path="/cinemas" element={<CinemasPage />} />
        <Route path="/cinemas/:id" element={<CinemaPage />} />
        <Route path="/screens" element={<ScreensPage />} />
        <Route path="/screens/:id" element={<ScreenPage />} />
        <Route path="/movies" element={<MoviesPage />} />
        <Route path="/movies/distributors" element={<DistributorsPage />} />
        <Route path="/movies/people" element={<PeoplePage />} />
        <Route path="/movies/:id" element={<MoviePage />} />
        <Route path="/schedules" element={<SchedulePage />} />
        <Route path="/bookings" element={<BookingsPage />} />
        <Route path="/refunds" element={<RefundsPage />} />
        <Route path="/payments/needing-attention" element={<PaymentsAttentionPage />} />
        <Route path="/vouchers" element={<VouchersPage />} />
        <Route path="/vouchers/:id" element={<VoucherPage />} />
        <Route path="/tax" element={<TaxPoliciesPage />} />
        <Route path="/tax/policies/:id" element={<TaxPolicyPage />} />
        <Route path="/tax/show-tax" element={<ShowTaxRulesPage />} />
        <Route path="/tax/simulator" element={<TaxSimulatorPage />} />
        <Route path="/users" element={<UsersPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/settings/messages" element={<MessagesPage />} />
        <Route path="/settings/payment-accounts" element={<PaymentAccountsPage />} />
        <Route path="/roles" element={<RolesPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
