import { afterEach, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Link } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { useUnsaved } from '../lib/unsaved';
import { LeaveGuard } from './LeaveGuard';

afterEach(() => vi.restoreAllMocks());

function Editor() {
  const unsaved = useUnsaved();
  return (
    <>
      <button onClick={unsaved.mark}>type</button>
      <button onClick={unsaved.clear}>save</button>
      <Link to="/other">leave</Link>
    </>
  );
}

const open = () => {
  const page = (el: React.ReactNode) => (
    <>
      <LeaveGuard />
      {el}
    </>
  );
  render(
    <RouterProvider
      router={createMemoryRouter([
        { path: '/', element: page(<Editor />) },
        { path: '/other', element: page('Other page') },
      ])}
    />,
  );
};
const press = (name: string) => userEvent.click(screen.getByRole('button', { name }));
const leave = () => userEvent.click(screen.getByRole('link', { name: 'leave' }));

test('unsaved edits: leaving asks; No stays on the page, Yes leaves', async () => {
  const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  open();
  await press('type');
  await leave();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('link', { name: 'leave' })).toBeInTheDocument();
  await leave();
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});

test('nothing unsaved (never typed, or saved since): leaving does not ask', async () => {
  const ask = vi.spyOn(window, 'confirm');
  open();
  await press('type');
  await press('save');
  await leave();
  expect(await screen.findByText('Other page')).toBeInTheDocument();
  expect(ask).not.toHaveBeenCalled();
});

test('closing the browser tab is held back only while something is unsaved', async () => {
  open();
  const close = () => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };
  expect(close()).toBe(false);
  await press('type');
  expect(close()).toBe(true);
});
