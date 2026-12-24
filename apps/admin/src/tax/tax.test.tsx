import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp, Form } from 'antd';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { tokenStore } from '../api/http';
import { useAuth } from '../auth/store';
import { DateTimeInput, dateTimeRule } from '../lib/DateTimeInput';
import { percent, toBp } from './inputs';
import { describeProblem, toBody, TaxPolicyPage, toValues } from './TaxPolicyPage';
import { TaxPoliciesPage } from './TaxPoliciesPage';
import { TaxSimulatorPage } from './TaxSimulatorPage';
import { ShowTaxRulesPage } from './ShowTaxRulesPage';
import type { TaxPolicyDetail } from '../api/generated/backoffice';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  cleanup(); // before the auth store changes, or the page re-renders outside act
  useAuth.setState({ me: null });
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
  test('percent ↔ basis points are conversions only', () => {
    expect(toBp(2.5)).toBe(250);
    expect(toBp(undefined)).toBeNull();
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
  test('a late answer does not fill the policy opened since; the pages say they are not used for ticket tax', async () => {
    let finish!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/api/admin/tax/policies/3') return new Promise<Response>((r) => (finish = r));
        return Promise.resolve(
          url === '/api/admin/tax/policies/4'
            ? json(200, { ...draft, id: 4, name: 'Second' })
            : json(200, { items: [], page: 1, pageSize: 100, total: 0 }),
        );
      }),
    );
    renderAt(
      '/tax/policies/3',
      <Route
        path="/tax/policies/:id"
        element={
          <>
            <Link to="/tax/policies/4">next</Link>
            <TaxPolicyPage />
          </>
        }
      />,
    );
    await userEvent.click(screen.getByRole('link', { name: 'next' }));
    await waitFor(() => expect(screen.getByLabelText('Policy name')).toHaveValue('Second'));
    await act(async () => finish(json(200, draft)));
    expect(screen.getByLabelText('Policy name')).toHaveValue('Second');
    expect(screen.getByText('Second — v1')).toBeInTheDocument();
    expect(screen.getByText('Not used for ticket tax')).toBeInTheDocument();
  });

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

  test('A7.6 / A90: show tax rules page through the server, name the cinema, and clearing the cinema filter clears it', async () => {
    const urls: string[] = [];
    const rule = (id: number) => ({
      id,
      cinemaId: 100,
      version: id,
      amountPaise: 1500,
      effectiveFromUtc: '2026-04-01T00:00:00.000Z',
      effectiveToUtc: null,
      remarks: null,
      createdAtUtc: '2026-12-01T00:00:00.000Z',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.startsWith('/api/admin/tax/show-tax-rules?')) {
          const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
          return json(200, { items: [rule(page)], page, pageSize: 25, total: 30 });
        }
        if (url.startsWith('/api/admin/cinemas?'))
          return json(200, {
            items: [{ id: 100, code: 'C1', name: 'Andheri', isActive: true }],
            page: 1,
            pageSize: 100,
            total: 1,
          });
        return json(200, { items: [], page: 1, pageSize: 100, total: 0 });
      }),
    );
    renderAt('/tax/show-tax', <Route path="/tax/show-tax" element={<ShowTaxRulesPage />} />);
    expect(await screen.findByText('C1 — Andheri')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Page 2' }));
    await waitFor(() =>
      expect(urls.some((u) => u.startsWith('/api/admin/tax/show-tax-rules?') && u.includes('page=2'))).toBe(
        true,
      ),
    );
    const rulesCalls = () => urls.filter((u) => u.startsWith('/api/admin/tax/show-tax-rules?'));
    await userEvent.click(screen.getByLabelText('Cinema'));
    await userEvent.click(await screen.findByTitle('C1 — Andheri'));
    await waitFor(() => expect(rulesCalls().at(-1)).toContain('cinemaId=100'));
    await userEvent.click(document.querySelector('.ant-select-clear')!);
    await waitFor(() => expect(rulesCalls().at(-1)).not.toContain('cinemaId'));
    expect(rulesCalls().at(-1)).toContain('page=1');
    await waitFor(() =>
      expect(urls.some((u) => u.startsWith('/api/admin/tax/show-tax-rules?') && u.includes('page=2'))).toBe(
        true,
      ),
    );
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
    expect(screen.getByText('Active')).toBeInTheDocument();
    list.unmount();
    const st = renderAt('/tax/show-tax', <Route path="/tax/show-tax" element={<ShowTaxRulesPage />} />);
    expect(await screen.findByText('₹100.00')).toBeInTheDocument();
    st.unmount();
    renderAt('/tax/simulator', <Route path="/tax/simulator" element={<TaxSimulatorPage />} />);
    expect(await screen.findByRole('button', { name: 'Calculate' })).toBeInTheDocument();
  });
});

test('a date typed digit by digit is not wiped while its year is still incomplete', () => {
  const seen: (string | null)[] = [];
  function Host() {
    const [v, setV] = useState<string | null>('2026-12-24T13:00:00.000Z');
    return (
      <>
        <DateTimeInput
          timeZone="Asia/Kolkata"
          aria-label="From"
          value={v}
          onChange={(x) => {
            seen.push(x);
            setV(x);
          }}
        />
        <button onClick={() => setV('2027-01-01T00:00:00.000Z')}>load</button>
      </>
    );
  }
  render(<Host />);
  const input = screen.getByLabelText('From');
  expect(input).toHaveValue('2026-12-24T18:30');
  fireEvent.change(input, { target: { value: '0002-12-24T18:30' } });
  expect(input).toHaveValue('0002-12-24T18:30');
  fireEvent.change(input, { target: { value: '2027-12-24T18:30' } });
  expect(seen.at(-1)).toBe('2027-12-24T13:00:00.000Z');
  // a value from outside replaces what was typed
  fireEvent.click(screen.getByRole('button', { name: 'load' }));
  expect(input).toHaveValue('2027-01-01T05:30');
});

test('a half-typed date is neither saved as empty nor forgotten', async () => {
  const saved = vi.fn();
  render(
    <Form onFinish={saved}>
      <Form.Item name="at" rules={[dateTimeRule]}>
        <DateTimeInput timeZone="Asia/Kolkata" aria-label="Opens" />
      </Form.Item>
      <button type="submit">Save</button>
    </Form>,
  );
  const input = screen.getByLabelText('Opens');
  // the browser's own state: jsdom has no partly typed dates
  const half = (badInput: boolean) =>
    Object.defineProperty(input, 'validity', { value: { badInput }, configurable: true });
  half(true);
  fireEvent.blur(input);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Enter the whole date and time')).toBeInTheDocument();
  expect(saved).not.toHaveBeenCalled();
  half(false);
  fireEvent.blur(input);
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(saved).toHaveBeenCalledWith({ at: null }));
});

test('a year typed with two digits is refused, not saved as no date', async () => {
  const saved = vi.fn();
  render(
    <Form onFinish={saved}>
      <Form.Item name="at" rules={[dateTimeRule]}>
        <DateTimeInput timeZone="Asia/Kolkata" aria-label="Opens" />
      </Form.Item>
      <button type="submit">Save</button>
    </Form>,
  );
  const input = screen.getByLabelText('Opens');
  fireEvent.change(input, { target: { value: '0026-12-24T10:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Enter the whole date and time')).toBeInTheDocument();
  expect(input).toHaveValue('0026-12-24T10:00');
  expect(saved).not.toHaveBeenCalled();
});

test('without Tax:edit a draft is read-only', async () => {
  useAuth.setState({ me: { permissions: { Tax: ['read'] } } as never });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url === '/api/admin/tax/policies/3'
        ? json(200, draft)
        : json(200, { items: [], page: 1, pageSize: 100, total: 0 }),
    ),
  );
  renderAt('/tax/policies/3', <Route path="/tax/policies/:id" element={<TaxPolicyPage />} />);
  expect(await screen.findByLabelText('Slab 1 to')).toBeDisabled();
  for (const name of ['Save draft', 'Publish', 'Discard'])
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
});
