import { afterEach, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { settle } from '../test/settle';
import { percentProblem, percentToBp } from './rebates';
import { RebatesTab } from './RebatesTab';

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
afterEach(() => vi.unstubAllGlobals());

test('percent text → basis points from the digits; anything else is a field error', () => {
  expect(percentToBp('12.5')).toBe(1250);
  expect(percentToBp('0.29')).toBe(29);
  expect(percentToBp('')).toBeNull();
  expect(percentProblem('50')).toBeNull();
  for (const bad of ['50%', '1.005', '-5', 'half']) expect(percentProblem(bad)).toMatch(/percent/);
});

async function openQuestion(correctionAvailable: boolean) {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (!url.includes('/rebates'))
        return Promise.resolve(json({ items: [], page: 1, pageSize: 100, total: 0 }));
      return Promise.resolve(
        json({ items: [], correctionAvailable, correctedBookings: null, rowVersion: 'rv1' }),
      );
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AntApp>
        <RebatesTab
          id={5}
          record={{ rowVersion: 'rv1', onSaved: () => {}, onStale: () => {}, canEdit: true }}
        />
      </AntApp>
    </QueryClientProvider>,
  );
  await settle();
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByRole('button', { name: 'Yes' });
  expect(screen.getAllByText('Correct past bookings?').length).toBeGreaterThan(0);
  expect(bodies).toHaveLength(0); // nothing is sent before the answer
  const yes = screen.getByRole('button', { name: 'Yes' });
  expect(yes.hasAttribute('disabled')).toBe(!correctionAvailable);
  return bodies;
}

async function saveWith(correctionAvailable: boolean, answer: 'Yes' | 'No') {
  const bodies = await openQuestion(correctionAvailable);
  await userEvent.click(screen.getByRole('button', { name: answer }));
  await vi.waitFor(() => expect(bodies).toHaveLength(1));
  return bodies[0];
}

test('every save asks; Yes and No are sent as answered', async () => {
  expect(await saveWith(true, 'Yes')).toMatchObject({ correctPastBookings: true, rowVersion: 'rv1' });
});

test('procedure not connected: Yes is disabled, No still saves', async () => {
  expect(await saveWith(false, 'No')).toMatchObject({ correctPastBookings: false });
});

test.each(['{Enter}', '{Escape}'])(
  '%s cancels: nothing is saved or corrected, and Save works again',
  async (key) => {
    const bodies = await openQuestion(true);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    await userEvent.keyboard(key);
    await settle();
    // /Save/: the spinner's icon leaves with an animation, which never ends here
    expect(screen.getByRole('button', { name: /Save/ })).not.toHaveClass('ant-btn-loading');
    expect(bodies).toHaveLength(0);
    expect(screen.queryByText('Saved')).toBeNull();
  },
);

test('F10: staff limited to some cinemas see the rebates read-only, with the reason', async () => {
  const { useAuth } = await import('../auth/store');
  useAuth.setState({
    me: {
      id: 1,
      tenantId: 10,
      email: 'm@a.test',
      name: 'Manager',
      isPlatformAdmin: false,
      roles: [],
      permissions: {},
      tenantWide: false,
    },
  });
  let view: ReturnType<typeof render> | undefined;
  try {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          json({ items: [], correctionAvailable: false, correctedBookings: null, rowVersion: 'rv1' }),
        ),
      ),
    );
    view = render(
      <QueryClientProvider client={new QueryClient()}>
        <AntApp>
          <RebatesTab
            id={5}
            record={{ rowVersion: 'rv1', onSaved: () => {}, onStale: () => {}, canEdit: true }}
          />
        </AntApp>
      </QueryClientProvider>,
    );
    await settle();
    expect(screen.getByText(/only staff with access to every cinema can change them/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add rebate/ })).toBeNull();
  } finally {
    view?.unmount();
    useAuth.setState({ me: null });
  }
});
