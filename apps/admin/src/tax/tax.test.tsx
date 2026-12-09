import { afterEach, describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import type { ReactNode } from 'react';
import { tokenStore } from '../api/http';
import { percent, rupees, toBp, toPaise } from './inputs';
import { describeProblem, toBody, TaxPolicyPage, toValues } from './TaxPolicyPage';
import { TaxPoliciesPage } from './TaxPoliciesPage';
import { TaxSimulatorPage } from './TaxSimulatorPage';
import { ShowTaxRulesPage } from './ShowTaxRulesPage';
import type { TaxPolicyDetail } from '../api/generated/backoffice';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  vi.unstubAllGlobals();
  tokenStore.set(null);
});

const draft: TaxPolicyDetail = {
  id: 3,
  scope: 'INDIA',
  stateId: null,
  name: 'India GST',
  version: 1,
  status: 'DRAFT',
  displayStatus: 'DRAFT',
  effectiveFromUtc: '2026-03-31T18:30:00.000Z',
  effectiveToUtc: null,
  dateBasis: 'SHOW',
  roundingMode: 'HALF_UP',
  description: null,
  publishedAtUtc: null,
  publishedBy: null,
  rowVersion: 'AAAAAAAAB9E=',
  createdAtUtc: '2026-12-01T00:00:00.000Z',
  updatedAtUtc: '2026-12-01T00:00:00.000Z',
  lbet: {
    enabled: false,
    rateMode: null,
    fixedRateBp: null,
    method: null,
    deductCgst: false,
    deductSgst: false,
    deductServiceCharge: false,
    deductTmc: false,
    deductCess: false,
  },
  slabs: [
    { fromPaise: 0, toPaise: 10500, cgstBp: 250, sgstBp: 250 },
    { fromPaise: 11800, toPaise: null, cgstBp: 900, sgstBp: 900 },
  ],
  components: [],
  lbetRates: [],
  problems: { slabs: [{ type: 'GAP', fromPaise: 10501, toPaise: 11799 }], lbet: [] },
};

function renderAt(url: string, routes: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <AntApp>
        <MemoryRouter initialEntries={[url]}>
          <Routes>{routes}</Routes>
        </MemoryRouter>
      </AntApp>
    </QueryClientProvider>,
  );
}

describe('units', () => {
  test('rupees ↔ paise and percent ↔ basis points are conversions only', () => {
    expect(toPaise(105.01)).toBe(10501);
    expect(toPaise(0.1 + 0.2)).toBe(30);
    expect(toPaise(null)).toBeNull();
    expect(toBp(2.5)).toBe(250);
    expect(toBp(undefined)).toBeNull();
    expect(rupees(10501)).toBe('₹105.01');
    expect(rupees(-5)).toBe('-₹0.05');
    expect(rupees(null)).toBe('');
    expect(percent(850)).toBe('8.5%');
  });

  test('server problems read as sentences; the Q3 gap names the range', () => {
    expect(describeProblem({ type: 'GAP', fromPaise: 10501, toPaise: 11799 })).toBe(
      'No GST rate for ₹105.01 – ₹117.99',
    );
    expect(describeProblem({ type: 'MISSING_FILM_TYPE_RATE', filmType: 'HOLLYWOOD' })).toBe(
      'LBET rate missing for film type Hollywood',
    );
    for (const type of [
      'NO_OPEN_END',
      'OVERLAP',
      'BAD_RANGE',
      'EMPTY',
      'NO_FIXED_RATE',
      'NO_RATE_MODE',
      'NO_METHOD',
      'X',
    ])
      expect(describeProblem({ type, fromPaise: 1, index: 0 })).toBeTruthy();
  });

  test('form values ↔ request body by scope', () => {
    const v = toValues(draft);
    expect(toBody(v, 'INDIA')).toMatchObject({
      slabs: draft.slabs,
      components: [],
      lbet: { enabled: false },
    });
    const state = toBody(
      {
        ...v,
        components: [{ componentType: 'TMC', amountPaise: 300, amountBasis: 'NET' }],
        lbet: { enabled: true, rates: [] },
      },
      'STATE',
    );
    expect(state).toMatchObject({
      slabs: [],
      components: [{ componentType: 'TMC', amountPaise: 300, amountBasis: 'NET', languageId: null }],
      lbet: { enabled: true, rateMode: null, deductCess: false, rates: [] },
    });
  });
});

describe('screens', () => {
  test('draft shows the missing GST range; a refused publish lists the problems', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method, body: init.body as string | undefined });
        if (url === '/api/admin/tax/policies/3' && method === 'GET') return json(200, draft);
        if (url === '/api/admin/tax/policies/3/publish')
          return json(409, {
            error: {
              code: 'CONFLICT',
              message: 'Fix the listed problems',
              details: { reason: 'PUBLISH_BLOCKED', problems: draft.problems },
            },
          });
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    renderAt('/tax/policies/3', <Route path="/tax/policies/:id" element={<TaxPolicyPage />} />);
    expect(await screen.findByText('No GST rate for ₹105.01 – ₹117.99')).toBeInTheDocument();
    expect(screen.getByLabelText('Slab 1 to')).toHaveValue('105.00');
    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    await userEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await screen.findByText('Publish refused')).toBeInTheDocument();
    expect(JSON.parse(calls.find((c) => c.url.endsWith('/publish'))!.body!)).toEqual({
      rowVersion: 'AAAAAAAAB9E=',
    });
  });

  const serve = (detail: TaxPolicyDetail, publish?: () => Response) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        if (url === `/api/admin/tax/policies/${String(detail.id)}` && method === 'GET')
          return json(200, detail);
        if (url.endsWith('/publish') && publish) return publish();
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );

  test('A7.4: Publish is disabled while the draft has unsaved edits', async () => {
    serve(draft);
    renderAt('/tax/policies/3', <Route path="/tax/policies/:id" element={<TaxPolicyPage />} />);
    const to = await screen.findByLabelText('Slab 1 to');
    expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled();
    await userEvent.clear(to);
    await userEvent.type(to, '117.99');
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(screen.getByText('Save the draft before publishing')).toBeInTheDocument();
  });

  test('A88: going from a policy to "new" starts from an empty form', async () => {
    serve(draft);
    renderAt(
      '/tax/policies/3',
      <Route
        path="/tax/policies/:id"
        element={
          <>
            <Link to="/tax/policies/new">new</Link>
            <TaxPolicyPage />
          </>
        }
      />,
    );
    expect(await screen.findByText('No GST rate for ₹105.01 – ₹117.99')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'new' }));
    expect(await screen.findByText('New India (GST) tax policy')).toBeInTheDocument();
    expect(screen.queryByText('No GST rate for ₹105.01 – ₹117.99')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Policy name')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Publish' })).not.toBeInTheDocument();
  });

  test('A88: a saved state draft keeps its state; a partial PUBLISH_BLOCKED body still shows', async () => {
    serve({ ...draft, scope: 'STATE', stateId: 27, problems: { slabs: [], lbet: [] } }, () =>
      json(409, {
        error: {
          code: 'CONFLICT',
          message: 'x',
          details: { reason: 'PUBLISH_BLOCKED', problems: { lbet: [{ type: 'NO_METHOD' }] } },
        },
      }),
    );
    renderAt('/tax/policies/3', <Route path="/tax/policies/:id" element={<TaxPolicyPage />} />);
    await screen.findByText('India GST — v1');
    const state = screen.getByLabelText('State');
    expect(state).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Publish' }));
    await userEvent.click(await screen.findByRole('button', { name: 'OK' }));
    expect(await screen.findByText('Publish refused')).toBeInTheDocument();
  });

  test('saving a draft sends paise, basis points and UTC', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        const method = init.method ?? 'GET';
        calls.push({ url, method, body: init.body as string | undefined });
        if (url === '/api/admin/tax/policies/3' && method === 'GET') return json(200, draft);
        if (url === '/api/admin/tax/policies/3' && method === 'PUT')
          return json(200, { ...draft, rowVersion: 'AAAAAAAAB9I=' });
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    renderAt('/tax/policies/3', <Route path="/tax/policies/:id" element={<TaxPolicyPage />} />);
    const to = await screen.findByLabelText('Slab 1 to');
    await userEvent.clear(to);
    await userEvent.type(to, '117.99');
    await userEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText('Draft saved');
    const put = JSON.parse(calls.find((c) => c.method === 'PUT')!.body!) as Record<string, unknown>;
    expect(put).toMatchObject({
      rowVersion: 'AAAAAAAAB9E=',
      effectiveFromUtc: '2026-03-31T18:30:00.000Z',
      slabs: [
        { fromPaise: 0, toPaise: 11799, cgstBp: 250, sgstBp: 250 },
        { fromPaise: 11800, toPaise: null, cgstBp: 900, sgstBp: 900 },
      ],
    });
  });

  test('list, show tax and simulator render server data', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.startsWith('/api/admin/tax/policies?'))
          return json(200, {
            items: [{ ...draft, displayStatus: 'ACTIVE' }],
            page: 1,
            pageSize: 25,
            total: 1,
          });
        if (url.startsWith('/api/admin/tax/show-tax-rules'))
          return json(200, {
            items: [
              {
                id: 1,
                cinemaId: 100,
                version: 1,
                amountPaise: 10000,
                effectiveFromUtc: '2026-04-01T00:00:00.000Z',
                effectiveToUtc: null,
                remarks: null,
                createdAtUtc: '2026-04-01T00:00:00.000Z',
                createdBy: 1,
              },
            ],
            page: 1,
            pageSize: 100,
            total: 1,
          });
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    const list = renderAt('/tax', <Route path="/tax" element={<TaxPoliciesPage />} />);
    expect(await screen.findByText('India GST')).toBeInTheDocument();
    expect(screen.getByText('active')).toBeInTheDocument();
    list.unmount();
    const st = renderAt('/tax/show-tax', <Route path="/tax/show-tax" element={<ShowTaxRulesPage />} />);
    expect(await screen.findByText('₹100.00')).toBeInTheDocument();
    st.unmount();
    renderAt('/tax/simulator', <Route path="/tax/simulator" element={<TaxSimulatorPage />} />);
    expect(await screen.findByRole('button', { name: 'Calculate' })).toBeInTheDocument();
  });
});
