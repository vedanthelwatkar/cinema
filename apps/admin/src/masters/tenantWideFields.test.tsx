// F10: fields only tenant-wide staff may change are shown read-only to staff limited to some
// cinemas (the server refuses them with 403 anyway); everyone else may edit them.
import { afterEach, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Form } from 'antd';
import { useAuth } from '../auth/store';
import { FieldItem, TENANT_WIDE_ONLY_HELP, type FieldDef } from './fields';
import { CINEMAS } from './resources';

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
  expect(marked).toEqual(['businessDayStartHour', 'companyId', 'gstinOverride', 'stateId', 'timeZoneId']);
});
