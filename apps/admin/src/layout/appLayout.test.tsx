import { afterEach, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App as AntApp } from 'antd';
import { MemoryRouter, Route, Routes } from 'react-router';
import { useAuth } from '../auth/store';
import { AppLayout } from './AppLayout';

const read = ['read'];
const proto = Element.prototype as { scrollIntoView?: unknown };
afterEach(() => {
  delete proto.scrollIntoView;
});
const open = (path: string) => {
  useAuth.setState({
    me: {
      name: 'Asha',
      isPlatformAdmin: false,
      permissions: { Dashboard: read, Movies: read, Tax: read },
    } as never,
  });
  return render(
    <AntApp>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<AppLayout />}>
            <Route path="/movies/people" element="the people page" />
            <Route path="*" element="another page" />
          </Route>
        </Routes>
      </MemoryRouter>
    </AntApp>,
  );
};
// A heading stands before its entries, one of which may have the same name.
const heading = (name: string) => screen.getAllByRole('menuitem', { name: new RegExp(name) })[0]!;

test('the heading of the page is open, closes on a click, and a heading with one entry is a plain entry', async () => {
  open('/movies/people');
  const movies = heading('Movies');
  expect(movies).toHaveAttribute('aria-expanded', 'true');
  expect(heading('Tax Management')).toHaveAttribute('aria-expanded', 'false');
  expect(heading('Dashboard')).not.toHaveAttribute('aria-expanded');
  await userEvent.click(movies);
  await waitFor(() => expect(movies).toHaveAttribute('aria-expanded', 'false'));
  expect(screen.getByText('the people page')).toBeInTheDocument();
});

test('opening another heading leaves the first one open; a click on an entry goes there, at the top of the page', async () => {
  open('/movies/people');
  await userEvent.click(heading('Tax Management'));
  expect(heading('Tax Management')).toHaveAttribute('aria-expanded', 'true');
  const page = screen.getByRole('main');
  page.scrollTop = 300;
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Tax simulator' }));
  expect(await screen.findByText('another page')).toBeInTheDocument();
  expect(page.scrollTop).toBe(0);
  expect(heading('Movies')).toHaveAttribute('aria-expanded', 'true');
});

test('a heading that is opened comes into view with its entries; the page that was opened too', async () => {
  const seen: string[] = [];
  proto.scrollIntoView = vi.fn(function scroll(this: Element) {
    seen.push(this.textContent ?? '');
  });
  open('/movies/people');
  await waitFor(() => expect(seen).toEqual(['Cast & crew']));
  await userEvent.click(heading('Tax Management'));
  await waitFor(() => expect(seen[1]).toMatch(/^Tax Management.*Tax simulator/));
  // And stays there: it doesn't go back to the current page.
  await act(() => new Promise((resolve) => setTimeout(resolve, 500)));
  expect(seen).toHaveLength(2);
});

test('the account menu opens under the pointer and by the keyboard, and leads to the password form', async () => {
  open('/');
  const account = screen.getByRole('button', { name: 'Account of Asha' });
  expect(screen.queryByText('Sign out')).not.toBeInTheDocument();
  await userEvent.hover(account);
  expect(await screen.findByRole('menuitem', { name: /Sign out/ })).toBeInTheDocument();
  expect(account).toHaveAttribute('aria-expanded', 'true');
  await userEvent.click(screen.getByRole('menuitem', { name: /Change password/ }));
  expect(await screen.findByRole('dialog', { name: 'Change password' })).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(account).toHaveAttribute('aria-expanded', 'false'));
  account.focus();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(account).toHaveAttribute('aria-expanded', 'true'));
});
