// A cinema's GSTIN (D144): the company's active ones in the cinema's state, empty for the main one, and a saved one
// that is not in the list stays.
import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Form } from 'antd';
import type { FormInstance } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as api from '../api/generated/backoffice';
import { useAuth } from '../auth/store';
import { FieldItem, toBody } from './fields';
import { allFields, CINEMAS } from './resources';

vi.mock('../api/generated/backoffice', async (original) => ({
  ...(await original<typeof api>()),
  getCompanyGst: vi.fn(),
}));
const list = vi.mocked(api.getCompanyGst);

const row = (gstin: string, over: object = {}) => ({
  id: 1,
  gstin,
  stateId: 27,
  registrationType: 'REGULAR',
  isActive: true,
  isMain: false,
  ...over,
});
const FIELD = allFields(CINEMAS.groups).find((f) => f.name === 'gstinOverride')!;

let form!: FormInstance;
function show(initial: Record<string, unknown>) {
  list.mockResolvedValue({
    data: {
      rowVersion: 'rv',
      items: [
        row('MAIN', { isMain: true }),
        row('SECOND'),
        row('SWITCHED-OFF', { isActive: false }),
        row('ELSEWHERE', { stateId: 29, isMain: true }),
      ],
    },
  } as never);
  function Host() {
    const [f] = Form.useForm();
    form = f;
    return (
      <Form form={f} initialValues={{ companyId: 5, stateId: 27, ...initial }}>
        <Form.Item name="companyId">
          <input />
        </Form.Item>
        <Form.Item name="stateId">
          <input />
        </Form.Item>
        <FieldItem field={FIELD} />
      </Form>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Host />
    </QueryClientProvider>,
  );
}
const offered = () =>
  [...document.querySelectorAll('.ant-select-item-option-content')].map((o) => o.textContent);

afterEach(() => {
  cleanup();
  list.mockReset();
  useAuth.setState({ me: null });
});

test('offers the active GSTINs of the state; empty is the main one', async () => {
  show({});
  expect(screen.getByText("Company's main GSTIN")).toBeInTheDocument();
  await waitFor(() => expect(list).toHaveBeenCalledWith(5));
  await userEvent.click(screen.getByLabelText('GSTIN'));
  await waitFor(() => expect(offered()).toEqual(['MAIN (main)', 'SECOND']));
  await userEvent.click(screen.getByText('SECOND', { selector: '.ant-select-item-option-content' }));
  expect(form.getFieldValue('gstinOverride')).toBe('SECOND');
  expect(toBody({}, [FIELD])).toEqual({ gstinOverride: null });
});

test('a saved one that is not in the list stays chosen, and says so', async () => {
  show({ gstinOverride: 'TYPED' });
  expect(await screen.findByText("TYPED (not in the company's list)")).toBeInTheDocument();
  expect(form.getFieldValue('gstinOverride')).toBe('TYPED');
});

test('a list that can’t be loaded keeps the saved value', async () => {
  show({ gstinOverride: 'TYPED' });
  cleanup();
  list.mockRejectedValue(new Error('offline'));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Form initialValues={{ companyId: 5, stateId: 27, gstinOverride: 'TYPED' }}>
        <Form.Item name="companyId">
          <input />
        </Form.Item>
        <Form.Item name="stateId">
          <input />
        </Form.Item>
        <FieldItem field={FIELD} />
      </Form>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.querySelector('.ant-select-status-error')).not.toBeNull());
  expect(screen.getByText('TYPED')).toBeInTheDocument();
});

test('staff limited to some cinemas see it read-only', () => {
  useAuth.setState({ me: { tenantWide: false } as never });
  show({ gstinOverride: 'SECOND' });
  expect(screen.getByLabelText('GSTIN')).toBeDisabled();
});
