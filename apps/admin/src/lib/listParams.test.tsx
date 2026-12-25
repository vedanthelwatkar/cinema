import { expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { pageParams, useLastRealPage, useListParams } from './listParams';

function List({ total }: { total: number }) {
  const { sp, correctPage } = useListParams();
  useLastRealPage({ ...pageParams(sp), total }, correctPage);
  return <output>{useLocation().search}</output>;
}

test.each([
  ['?page=3&q=a', 50, '?page=2&q=a'],
  ['?page=3', 51, '?page=3'],
  ['?page=4', 0, '?page=1'],
  ['', 0, ''],
])('a list at %s with %i rows shows %s', async (url, total, shown) => {
  render(
    <MemoryRouter initialEntries={[`/${url}`]}>
      <List total={total} />
    </MemoryRouter>,
  );
  expect(screen.getByRole('status').textContent).toBe(shown);
});
