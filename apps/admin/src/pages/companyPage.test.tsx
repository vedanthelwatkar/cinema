// The company record page: saves refresh the shared caches, late answers stay out of the next
// record, the communication address is locked while it is copied, and long PDF names are cut.
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { cleanFileName } from '../lib/fileName';
import { CompanyPage } from './CompanyPage';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const company = (id: number, name: string) => ({
  id,
  name,
  shortName: name,
  companyType: 'LLP',
  pan: 'AAAAA9999A',
  commSameAsRegistered: true,
  regAddressLine1: 'Registered road',
  commAddressLine1: 'Registered road',
  isActive: true,
  rowVersion: `rv${id}`,
});
const list = { items: [], page: 1, pageSize: 100, total: 0 };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Answer = Response | Promise<Response> | undefined;
function open(answer: (path: string, method: string) => Answer) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      const path = url.split('?')[0]!.replace('/api/admin/masters/companies/', '');
      return Promise.resolve(answer(path, init.method ?? 'GET') ?? json(list));
    }),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <AntApp>
        <MemoryRouter initialEntries={['/masters/companies/1']}>
          <Link to="/masters/companies/2">next</Link>
          <Routes>
            <Route path="/masters/companies/:id" element={<CompanyPage />} />
          </Routes>
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
  return qc;
}
const legalName = () => screen.getByLabelText('Legal name');

test('a late answer does not fill the company opened since', async () => {
  let finish!: (r: Response) => void;
  open((path) => {
    if (path === '1') return new Promise<Response>((r) => (finish = r));
    return path === '2' ? json(company(2, 'Second')) : undefined;
  });
  await userEvent.click(screen.getByRole('link', { name: 'next' }));
  await waitFor(() => expect(legalName()).toHaveValue('Second'));
  await act(async () => finish(json(company(1, 'First'))));
  expect(legalName()).toHaveValue('Second');
  expect(screen.getByRole('heading', { name: 'Second' })).toBeInTheDocument();
});

test('a save answered after leaving does not fill the next company', async () => {
  let finish!: (r: Response) => void;
  open((path, method) => {
    if (method === 'PUT') return new Promise<Response>((r) => (finish = r));
    if (path === '1') return json(company(1, 'First'));
    return path === '2' ? json(company(2, 'Second')) : undefined;
  });
  await waitFor(() => expect(legalName()).toHaveValue('First'));
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  await userEvent.click(screen.getByRole('link', { name: 'next' }));
  await waitFor(() => expect(legalName()).toHaveValue('Second'));
  await act(async () => finish(json(company(1, 'First saved'))));
  expect(await screen.findByText('Company saved')).toBeInTheDocument();
  expect(legalName()).toHaveValue('Second');
});

test('saving a record refreshes the pickers and labels of other pages', async () => {
  const qc = open((path) => (path === '1' ? json(company(1, 'First')) : undefined));
  await waitFor(() => expect(legalName()).toHaveValue('First'));
  qc.setQueryData(['cinema-zone', 5], 'Asia/Kolkata');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Company saved');
  expect(qc.getQueryData(['cinema-zone', 5])).toBeUndefined();
});

test('the communication address is locked while it is the registered one', async () => {
  open((path) => (path === '1' ? json(company(1, 'First')) : undefined));
  await waitFor(() => expect(legalName()).toHaveValue('First'));
  const [registered, communication] = screen.getAllByLabelText('Address line 1');
  await waitFor(() => expect(communication).toBeDisabled());
  expect(registered).toBeEnabled();
  expect(screen.getAllByLabelText('Pincode')[1]).toBeDisabled();
  await userEvent.click(screen.getByRole('switch', { name: 'Same as registered' }));
  expect(communication).toBeEnabled();
  expect(screen.getAllByLabelText('Pincode')[1]).toBeEnabled();
});

test('an uploaded PDF gets a name the server accepts', async () => {
  open((path) => {
    if (path === '1') return json(company(1, 'First'));
    if (/^1\/\w/.test(path)) return json({ rowVersion: 'rv1', items: [] });
    return path.endsWith('/uploads/company-document')
      ? json({ paths: { document: 'doc/a.pdf' }, urls: {} }, 201)
      : undefined;
  });
  await waitFor(() => expect(legalName()).toHaveValue('First'));
  await userEvent.click(screen.getByRole('tab', { name: 'Documents' }));
  const add = await screen.findByRole('button', { name: /Add document/ });
  await waitFor(() => expect(add).toBeEnabled());
  await userEvent.click(add);
  const name = `${'x'.repeat(160)}\u202e.pdf`;
  await userEvent.upload(
    document.querySelector<HTMLInputElement>('input[type=file][accept="application/pdf"]')!,
    new File(['%PDF'], name, { type: 'application/pdf' }),
  );
  await waitFor(() => expect(screen.getByLabelText('File')).toHaveValue('x'.repeat(150)));
  expect(cleanFileName('\u200b', 'document.pdf')).toBe('document.pdf');
});
