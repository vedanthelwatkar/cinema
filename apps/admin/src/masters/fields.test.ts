import { describe, expect, test } from 'vitest';
import type { FieldDef } from './fields';
import { toBody } from './fields';

// R30: an untouched switch is "off", not "unknown" (a whole-record PUT must not send null).
describe('toBody', () => {
  test('blank text → null; an untouched switch → false; set values pass through', () => {
    const fields = [
      { name: 'name', label: 'Name', kind: 'text' },
      { name: 'isDefault', label: 'Default', kind: 'switch' },
      { name: 'isOnline', label: 'Online', kind: 'switch' },
    ] as FieldDef[];
    expect(toBody({ name: '', isOnline: true }, fields)).toEqual({
      name: null,
      isDefault: false,
      isOnline: true,
    });
  });
});
