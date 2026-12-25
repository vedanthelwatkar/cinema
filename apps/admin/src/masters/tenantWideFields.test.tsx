// F10: fields only tenant-wide staff may change are shown read-only to staff limited to some
// cinemas (the server refuses them with 403 anyway); everyone else may edit them.
import { afterEach, expect, test } from 'vitest';
import { render, renderHook, screen } from '@testing-library/react';
import { Form } from 'antd';
import type { Me } from '../api/generated/backoffice';
import { useAuth } from '../auth/store';
import { FieldItem, TENANT_WIDE_ONLY_HELP, type FieldDef } from './fields';
import { BRANDS, CINEMAS, COMPANIES, DISTRIBUTORS, MASTERS_MENU, MOVIES, PEOPLE } from './resources';
import { useCanCreateResource, useCanEditResource } from './useCanEditResource';

const me = (tenantWide: boolean) => ({
  id: 1,
  tenantId: 10,
  email: 'm@a.test',
  name: 'Manager',
  isPlatformAdmin: false,
  roles: [],
  permissions: {},
  tenantWide,
});
let unmount: (() => void) | undefined;
afterEach(() => {
  unmount?.();
  useAuth.setState({ me: null });
});

function show(field: FieldDef) {
  ({ unmount } = render(
    <Form>
      <FieldItem field={field} />
    </Form>,
  ));
  return screen.getByLabelText(field.label);
}

const gstin: FieldDef = {
  name: 'gstinOverride',
  label: 'GSTIN override',
  kind: 'text',
  tenantWideOnly: true,
};

test('restricted staff: read-only, with the reason', () => {
  useAuth.setState({ me: me(false) });
  expect(show(gstin).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText(TENANT_WIDE_ONLY_HELP)).toBeTruthy();
});

test('tenant-wide staff, or no user known yet: editable', () => {
  useAuth.setState({ me: me(true) });
  expect(show(gstin).hasAttribute('disabled')).toBe(false);
  unmount?.();
  useAuth.setState({ me: null });
  expect(show(gstin).hasAttribute('disabled')).toBe(false);
});

test('the cinema form marks exactly the fields the server guards', () => {
  const marked = CINEMAS.groups!.flatMap((g) => g.fields)
    .filter((f) => f.tenantWideOnly)
    .map((f) => f.name)
    .sort();
  // services/backoffice/src/masters/cinemaMasters.js TENANT_WIDE_FIELDS
  expect(marked).toEqual(['businessHoursId', 'companyId', 'gstinOverride', 'stateId', 'timeZoneId']);
});

test('every company-wide master is read-only to restricted staff; distributors and people follow the film right (D124)', () => {
  const may = (r: typeof COMPANIES) => {
    const { result, unmount: done } = renderHook(() => [useCanCreateResource(r), useCanEditResource(r)]);
    done();
    return result.current;
  };
  const all = ['read', 'create', 'edit'];
  const permissions = { Masters: all, Movies: all } as Me['permissions'];
  // Masters menu: company, brand, areas, territories, cinema types, seat categories, sales channels
  expect(MASTERS_MENU).toHaveLength(7);
  useAuth.setState({ me: { ...me(false), permissions } });
  const films = [DISTRIBUTORS, PEOPLE];
  for (const r of MASTERS_MENU) expect([r.key, ...may(r)]).toEqual([r.key, false, false]);
  for (const r of films) expect([r.key, ...may(r)]).toEqual([r.key, true, true]);
  useAuth.setState({ me: { ...me(true), permissions } });
  for (const r of [...MASTERS_MENU, ...films]) expect([r.key, ...may(r)]).toEqual([r.key, true, true]);
});

test('D99: New follows the create right, saving a change follows the edit right', () => {
  const ask = (actions: string[]) => {
    useAuth.setState({ me: { ...me(true), permissions: { Masters: actions } } as never });
    const hook = renderHook(() => [useCanCreateResource(BRANDS), useCanEditResource(BRANDS)]);
    hook.unmount();
    return hook.result.current;
  };
  expect(ask(['read', 'create'])).toEqual([true, false]);
  expect(ask(['read', 'edit'])).toEqual([false, true]);
});

test('restricted staff edit films (D124) and their cinema, but add no cinema', () => {
  const ask = (wide: boolean) => {
    useAuth.setState({
      me: {
        ...me(wide),
        permissions: { Movies: ['read', 'create', 'edit'], Cinemas: ['read', 'create', 'edit'] },
      } as never,
    });
    const hook = renderHook(() => ({
      editMovie: useCanEditResource(MOVIES),
      editCinema: useCanEditResource(CINEMAS),
      newCinema: useCanCreateResource(CINEMAS),
    }));
    hook.unmount();
    return hook.result.current;
  };
  expect(ask(true)).toEqual({ editMovie: true, editCinema: true, newCinema: true });
  expect(ask(false)).toEqual({ editMovie: true, editCinema: true, newCinema: false });
});
