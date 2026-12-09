import { describe, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Form } from 'antd';
import type { FormInstance } from 'antd';
import { FieldItem } from './fields';
import type { FieldDef } from './fields';

function renderFields(
  fields: FieldDef[],
  opts: { disabled?: boolean; initial?: Record<string, unknown> } = {},
) {
  let form!: FormInstance;
  function Host() {
    const [f] = Form.useForm();
    form = f;
    return (
      <Form form={f} disabled={opts.disabled} initialValues={opts.initial}>
        {fields.map((x) => (
          <FieldItem key={x.name} field={x} />
        ))}
      </Form>
    );
  }
  render(<Host />);
  return () => form;
}

describe('RefSelect (A89)', () => {
  test('the label points at the control; a read-only form disables it', async () => {
    const load = vi.fn(async () => [{ value: 1, label: 'One' }]);
    renderFields([{ name: 'stateId', label: 'State', kind: 'ref', ref: { load } }], { disabled: true });
    await waitFor(() => expect(load).toHaveBeenCalled());
    expect(screen.getByLabelText('State')).toBeDisabled();
  });

  test('a list that fails to load is shown as an error, not as an empty list', async () => {
    renderFields([
      {
        name: 'stateId',
        label: 'State',
        kind: 'ref',
        ref: { load: () => Promise.reject(new Error('offline')) },
      },
    ]);
    await waitFor(() => expect(document.querySelector('.ant-select-status-error')).not.toBeNull());
  });

  test('changing the parent clears the dependent choice; the loaded value is kept', async () => {
    const opts = [{ value: 5, label: 'Pune' }];
    const form = renderFields(
      [
        {
          name: 'stateId',
          label: 'State',
          kind: 'ref',
          ref: { load: async () => [{ value: 32, label: 'Kerala' }] },
        },
        {
          name: 'cityId',
          label: 'City',
          kind: 'ref',
          ref: { load: async () => opts, dependsOn: { field: 'stateId', param: 'stateId' } },
        },
      ],
      { initial: { stateId: 27, cityId: 5 } },
    );
    await waitFor(() => expect(form().getFieldValue('cityId')).toBe(5));
    await new Promise((r) => setTimeout(r, 50));
    expect(form().getFieldValue('cityId')).toBe(5);
    // another record loading (not the user) keeps its own child
    act(() => form().setFieldsValue({ stateId: 30, cityId: 7 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(form().getFieldValue('cityId')).toBe(7);
    // the user picking another parent clears it
    await userEvent.click(screen.getByLabelText('State'));
    await userEvent.click(await screen.findByText('Kerala'));
    await waitFor(() => expect(form().getFieldValue('cityId')).toBeNull());
    expect(form().getFieldValue('stateId')).toBe(32);
  });
});
