import { afterEach, describe, expect, test, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { ApiError, tokenStore } from '../api/http';
import { isStale, serverFieldErrors, toFieldName } from '../api/errors';
import * as gen from '../api/generated/backoffice';
import { labelMap } from './refLabels';
import { listParams, MasterListPage } from './MasterListPage';
import { crud, SIMPLE_MASTERS } from './resources';
import { toHourItems } from '../pages/CinemaPage';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => {
  vi.unstubAllGlobals();
  tokenStore.set(null);
});

describe('server errors → form', () => {
  test('body paths map to (list) field names; params/query are skipped', () => {
    expect(toFieldName('body.code')).toEqual(['code']);
    expect(toFieldName('body.items.2.gstin')).toEqual(['items', 2, 'gstin']);
    expect(toFieldName('params.id')).toBeNull();
  });

  test('400 details are grouped per field; other errors give none', () => {
    const err = new ApiError(400, {
      error: {
        code: 'VALIDATION_FAILED',
        message: 'x',
        details: [
          { path: 'body.items.0.gstin', message: 'check digit does not match' },
          { path: 'body.items.0.gstin', message: 'second' },
          { path: 'body.name', message: 'is required' },
        ],
      },
    });
    expect(serverFieldErrors(err)).toEqual([
      { name: ['items', 0, 'gstin'], errors: ['check digit does not match', 'second'] },
      { name: ['name'], errors: ['is required'] },
    ]);
    expect(serverFieldErrors(new ApiError(409, { error: { code: 'STALE_WRITE', message: 'x' } }))).toEqual(
      [],
    );
    expect(isStale(new ApiError(409, { error: { code: 'STALE_WRITE', message: 'x' } }))).toBe(true);
  });
});

describe('list filters live in the URL', () => {
  test('known params pass through typed; unknown ones are dropped', () => {
    const areas = SIMPLE_MASTERS.find((m) => m.key === 'areas')!;
    const sp = new URLSearchParams('page=2&pageSize=50&q=and&isActive=false&cityId=7&evil=1&sort=-name');
    expect(listParams(sp, areas.filters)).toEqual({
      page: 2,
      pageSize: 50,
      q: 'and',
      isActive: false,
      cityId: 7,
      sort: '-name',
    });
  });

  test('A90: hand-edited numbers never reach the server as NaN or fractions', () => {
    const areas = SIMPLE_MASTERS.find((m) => m.key === 'areas')!;
    const sp = new URLSearchParams('page=abc&pageSize=1.5&cityId=x7');
    expect(listParams(sp, areas.filters)).toEqual({ page: 1, pageSize: 25 });
    expect(listParams(new URLSearchParams('page=-3&pageSize=500'), areas.filters)).toEqual({
      page: 1,
      pageSize: 100,
    });
  });
});

describe('operating hours', () => {
  test('closed days send no times', () => {
    expect(
      toHourItems([
        { dayOfWeek: 1, isClosed: true, opensAt: '09:00', closesAt: '10:00' },
        { dayOfWeek: '2', opensAt: '09:00', closesAt: '01:00' },
      ]),
    ).toEqual([
      { dayOfWeek: 1, isClosed: true, opensAt: null, closesAt: null },
      { dayOfWeek: 2, isClosed: false, opensAt: '09:00', closesAt: '01:00' },
    ]);
  });
});

describe('MasterListPage', () => {
  const types = SIMPLE_MASTERS.find((m) => m.key === 'cinema-types')!;
  const row = {
    id: 5,
    name: 'West',
    code: 'WEST',
    description: null,
    isActive: true,
    rowVersion: 'AAAAAAAAB9E=',
    createdAtUtc: '2026-12-01T00:00:00.000Z',
    updatedAtUtc: '2026-12-01T00:00:00.000Z',
  };

  function renderAt(url: string) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <AntApp>
          <MemoryRouter initialEntries={[url]}>
            <Routes>
              <Route path="/masters/cinema-types" element={<MasterListPage resource={types} />} />
            </Routes>
          </MemoryRouter>
        </AntApp>
      </QueryClientProvider>,
    );
  }

  test('URL filters reach the list call; STALE_WRITE keeps the form and offers reload; 400 lands on the field', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    let putCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, method: init.method ?? 'GET', body: init.body as string | undefined });
        if ((init.method ?? 'GET') === 'GET' && url.startsWith('/api/admin/masters/cinema-types?'))
          return json(200, { items: [row], page: 1, pageSize: 25, total: 1 });
        if (init.method === 'PUT') {
          putCount += 1;
          return putCount === 1
            ? json(409, { error: { code: 'STALE_WRITE', message: 'stale' } })
            : json(400, {
                error: {
                  code: 'VALIDATION_FAILED',
                  message: 'Request validation failed.',
                  details: [{ path: 'body.code', message: 'must be upper-case' }],
                },
              });
        }
        return json(404, { error: { code: 'NOT_FOUND', message: 'x' } });
      }),
    );

    renderAt('/masters/cinema-types?q=we&isActive=true');
    expect(await screen.findByText('West')).toBeInTheDocument();
    const listUrl = calls.find((c) => c.url.startsWith('/api/admin/masters/cinema-types?'))!.url;
    expect(listUrl).toContain('q=we');
    expect(listUrl).toContain('isActive=true');

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const drawer = await screen.findByRole('dialog');
    const name = within(drawer).getByLabelText('Name');
    await userEvent.clear(name);
    await userEvent.type(name, 'West zone');
    await userEvent.click(within(drawer).getByRole('button', { name: 'Save' }));

    expect(await within(drawer).findByText(/Someone else changed this record/)).toBeInTheDocument();
    expect(within(drawer).getByLabelText('Name')).toHaveValue('West zone');
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(JSON.parse(put.body!)).toMatchObject({
      name: 'West zone',
      code: 'WEST',
      rowVersion: 'AAAAAAAAB9E=',
    });

    await userEvent.click(within(drawer).getByRole('button', { name: 'Save' }));
    expect(await within(drawer).findByText('must be upper-case')).toBeInTheDocument();
  });
});

test('R23: every cell of a column shares one label map per loaded list', () => {
  const data = [{ value: 1, label: 'One' }];
  expect(labelMap(data)).toBe(labelMap(data));
  expect(labelMap(data).get(1)).toBe('One');
  expect(labelMap(undefined).size).toBe(0);
});

test('A91: crud() checks the generated calls it is given; screens call it without casts', () => {
  const ok = crud({
    list: gen.listAreas,
    get: gen.getArea,
    create: gen.createArea,
    update: gen.updateArea,
    activate: gen.activateArea,
    deactivate: gen.deactivateArea,
  });
  expect(typeof ok.list).toBe('function');
  const wrong = () =>
    crud({
      list: gen.listAreas,
      // @ts-expect-error a create call (body) where a get call (id) belongs fails to compile
      get: gen.createArea,
      create: gen.createArea,
      update: gen.updateArea,
      activate: gen.activateArea,
      deactivate: gen.deactivateArea,
    });
  expect(typeof wrong).toBe('function');
});
