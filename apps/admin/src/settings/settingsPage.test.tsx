import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { App as AntApp } from 'antd';
import { useAuth } from '../auth/store';
import { hasUnsaved } from '../lib/unsaved';
import { SettingsPage } from './SettingsPage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refuse = (status: number, code: string, details?: unknown) =>
  json(status, { error: { code, message: code, details, requestId: 'r' } });
const stored = {
  holdMinutes: 10,
  maxSeatsPerBooking: 10,
  maxHeldSeatsPerAddress: 40,
  businessDayStartHour: 6,
  rowVersion: 'AAAAAAAAB9E=',
};

afterEach(() => {
  cleanup();
  useAuth.setState({ me: null });
  vi.unstubAllGlobals();
});

/** Renders the page. `reads` and `writes` answer in turn; the last one stays. */
function open(reads: (() => Response)[], writes: ((body: typeof stored) => Response)[] = []) {
  const sent: unknown[] = [];
  const next = <T,>(list: T[]) => (list.length > 1 ? list.shift()! : list[0]!);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return next(reads)();
      const body = JSON.parse(String(init.body)) as typeof stored;
      sent.push(body);
      return next(writes)(body);
    }),
  );
  render(
    <AntApp>
      <MemoryRouter>
        <SettingsPage />
      </MemoryRouter>
    </AntApp>,
  );
  return sent;
}
const field = (name: RegExp) => screen.getByLabelText<HTMLInputElement>(name);
const retype = async (name: RegExp, value: string) => {
  await userEvent.clear(field(name));
  await userEvent.type(field(name), value);
};

test('shows the settings, saves them with the version it saw, and then with the new one', async () => {
  const sent = open(
    [() => json(200, stored)],
    [(body) => json(200, { ...body, rowVersion: 'AAAAAAAAB9I=' })],
  );
  await waitFor(() => expect(field(/Hold time/)).toHaveValue('10'));
  await retype(/Hold time/, '15');
  expect(hasUnsaved()).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Settings saved')).toBeInTheDocument();
  expect(hasUnsaved()).toBe(false);
  await waitFor(() => expect(field(/Hold time/)).toBeEnabled());
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent).toEqual([
    { ...stored, holdMinutes: 15 },
    { ...stored, holdMinutes: 15, rowVersion: 'AAAAAAAAB9I=' },
  ]);
});

test('an empty field isn’t sent; a refusal of the server stands on its field', async () => {
  const text = 'must be at least the seats per booking';
  const sent = open(
    [() => json(200, stored)],
    [() => refuse(400, 'VALIDATION_ERROR', [{ path: 'body.maxHeldSeatsPerAddress', message: text }])],
  );
  await waitFor(() => expect(field(/Seats per booking/)).toHaveValue('10'));
  await userEvent.clear(field(/Seats per booking/));
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(await screen.findByText('Required')).toBeInTheDocument();
  expect(sent).toEqual([]);
  await userEvent.type(field(/Seats per booking/), '50');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  const error = await screen.findByText(new RegExp(text));
  expect(error.closest('.ant-form-item')).toContainElement(field(/Held seats/));
});

test('changed by somebody else: says so, and Reload shows their values', async () => {
  open(
    [() => json(200, stored), () => json(200, { ...stored, holdMinutes: 20 })],
    [() => refuse(409, 'STALE_WRITE')],
  );
  await waitFor(() => expect(field(/Hold time/)).toHaveValue('10'));
  await retype(/Hold time/, '12');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Reload' }));
  await waitFor(() => expect(field(/Hold time/)).toHaveValue('20'));
  expect(screen.queryByRole('button', { name: 'Reload' })).not.toBeInTheDocument();
  expect(hasUnsaved()).toBe(false);
});

test('a failed load keeps the form locked until it worked', async () => {
  open([() => refuse(500, 'INTERNAL'), () => json(200, stored)]);
  const again = await screen.findByRole('button', { name: 'Try again' });
  expect(field(/Hold time/)).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  await userEvent.click(again);
  await waitFor(() => expect(field(/Hold time/)).toHaveValue('10'));
  expect(field(/Hold time/)).toBeEnabled();
});

test.each([
  ['without the edit right', { permissions: { Settings: ['read'] }, tenantWide: true }],
  ['staff of some cinemas', { permissions: { Settings: ['read', 'edit'] }, tenantWide: false }],
])('read-only %s', async (_, me) => {
  useAuth.setState({ me: { id: 1, ...me } as never });
  open([() => json(200, stored)]);
  await waitFor(() => expect(field(/Hold time/)).toHaveValue('10'));
  expect(field(/Hold time/)).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
});
