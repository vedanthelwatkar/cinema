import { beforeEach, describe, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Form } from 'antd';
import type { FormInstance } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as api from '../api/generated/backoffice';
import { useAuth } from '../auth/store';
import { GuardedForm } from '../lib/GuardedForm';
import { PincodeInput } from './PincodeInput';
import { FieldItem } from './fields';
import type { FieldDef } from './fields';

vi.mock('../api/generated/backoffice', async (original) => ({
  ...(await original<typeof api>()),
  listPincodeAreas: vi.fn(),
}));

const PUNE = { stateId: 27, stateName: 'Maharashtra', districtId: 1, districtName: 'Pune' };
const area = (over: object) => ({
  id: 1,
  name: 'Area',
  villageName: null,
  cityId: null,
  cityName: null,
  ...PUNE,
  ...over,
});
const answer = (items: object[], total = items.length) =>
  ({ data: { items, page: 1, pageSize: 100, total } }) as never;
const lookup = vi.mocked(api.listPincodeAreas);

const state: FieldDef = { name: 'stateId', label: 'State', kind: 'number', tenantWideOnly: true };
const FIELDS: FieldDef[] = [
  { name: 'pincode', label: 'Pincode', kind: 'pincode', fills: { state, city: 'cityId' } },
  state,
  { name: 'cityId', label: 'City', kind: 'number' },
];

const mark = vi.fn();
let form!: FormInstance;
function show(initial: Record<string, unknown> = {}) {
  function Host() {
    const [f] = Form.useForm();
    form = f;
    return (
      <GuardedForm form={f} initialValues={initial} unsaved={{ mark, clear: () => {} }}>
        {FIELDS.map((x) => (
          <FieldItem key={x.name} field={x} />
        ))}
      </GuardedForm>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Host />
    </QueryClientProvider>,
  );
  return () => form.getFieldsValue() as Record<string, unknown>;
}
const type = async (pin: string) => {
  const box = screen.getByLabelText('Pincode');
  await userEvent.clear(box);
  await userEvent.type(box, pin);
};

beforeEach(() => {
  lookup.mockReset();
  mark.mockReset();
  useAuth.setState({ me: null });
});

describe('PIN box (D103)', () => {
  test('one place: fills the state and city; the user can still correct them', async () => {
    lookup.mockResolvedValue(answer([area({ cityId: 9, cityName: 'Pune' })]));
    const values = show();
    await type('411001');
    await waitFor(() => expect(values()).toMatchObject({ pincode: '411001', stateId: 27, cityId: 9 }));
    expect(screen.getByRole('status')).toHaveTextContent('Pune, Pune district, Maharashtra');
    const city = screen.getByLabelText('City');
    await userEvent.clear(city);
    await userEvent.type(city, '12');
    expect(values()).toMatchObject({ stateId: 27, cityId: 12 });
  });

  test('no known city: fills the state, drops a city of another state, asks for the city', async () => {
    lookup.mockResolvedValue(answer([area({})]));
    const values = show({ stateId: 5, cityId: 50 });
    await type('412001');
    await waitFor(() => expect(values().stateId).toBe(27));
    expect(values().cityId).toBeUndefined();
    expect(screen.getByRole('status')).toHaveTextContent('Choose the city');
  });

  test('a locked form locks the list of places too', async () => {
    lookup.mockResolvedValue(
      answer([area({ cityId: 9, cityName: 'Pune' }), area({ id: 2, districtId: 2, districtName: 'Satara' })]),
    );
    function Page({ locked }: { locked: boolean }) {
      const [form] = Form.useForm();
      return (
        <QueryClientProvider client={client}>
          <Form form={form}>
            <Form.Item name="pincode" label="Pincode">
              <PincodeInput disabled={locked} stateField="stateId" cityField="cityId" fillState />
            </Form.Item>
          </Form>
        </QueryClientProvider>
      );
    }
    const client = new QueryClient();
    const { rerender } = render(<Page locked={false} />);
    await type('412002');
    expect(await screen.findByLabelText('Place for this PIN code')).toBeEnabled();
    rerender(<Page locked />);
    expect(screen.getByLabelText('Place for this PIN code')).toBeDisabled();
  });

  test('several places: the user picks one', async () => {
    lookup.mockResolvedValue(
      answer([area({ cityId: 9, cityName: 'Pune' }), area({ id: 2, districtId: 2, districtName: 'Satara' })]),
    );
    const values = show();
    await type('412002');
    const pick = await screen.findByLabelText('Place for this PIN code');
    expect(values()).toMatchObject({ stateId: 27 });
    expect(values().cityId).toBeUndefined();
    await userEvent.click(pick);
    await userEvent.click(await screen.findByTitle('Pune, Pune district, Maharashtra'));
    expect(values().cityId).toBe(9);
  });

  test('an unknown PIN or a failed lookup changes nothing and says so', async () => {
    lookup.mockResolvedValueOnce(answer([]));
    const values = show({ stateId: 5, cityId: 50 });
    await type('999999');
    expect(await screen.findByText(/not in the list/)).toBeInTheDocument();
    lookup.mockRejectedValueOnce(new Error('offline'));
    await type('999998');
    expect(await screen.findByText(/Could not look up/)).toBeInTheDocument();
    expect(values()).toMatchObject({ stateId: 5, cityId: 50 });
  });

  test('a saved record is not looked up when it opens', () => {
    show({ pincode: '411001', stateId: 5, cityId: 50 });
    expect(lookup).not.toHaveBeenCalled();
  });

  test('reads every page of a PIN with more than 100 areas', async () => {
    lookup.mockResolvedValueOnce(answer([area({})], 2));
    lookup.mockResolvedValueOnce(answer([area({ id: 2, districtId: 2, districtName: 'Satara' })], 2));
    show();
    await type('412003');
    await screen.findByLabelText('Place for this PIN code');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  test('correcting the PIN takes the earlier fill back', async () => {
    lookup.mockResolvedValueOnce(answer([area({ cityId: 9, cityName: 'Pune' })]));
    lookup.mockResolvedValueOnce(answer([area({})]));
    lookup.mockResolvedValueOnce(answer([]));
    const values = show({ stateId: 5, cityId: 50 });
    await type('411001');
    await waitFor(() => expect(values()).toMatchObject({ stateId: 27, cityId: 9 }));
    // same state, city not known: the first PIN's city must not stay
    await type('412001');
    await waitFor(() => expect(values().stateId).toBe(27));
    expect(values().cityId).toBeUndefined();
    await type('999999');
    await screen.findByText(/not in the list/);
    expect(values()).toMatchObject({ stateId: 5, cityId: 50 });
  });

  test('a city chosen after the fill stays when the PIN is corrected', async () => {
    lookup.mockResolvedValueOnce(answer([area({})]));
    lookup.mockResolvedValueOnce(answer([]));
    const values = show();
    await type('412001');
    await waitFor(() => expect(values().stateId).toBe(27));
    await userEvent.type(screen.getByLabelText('City'), '12');
    await type('999999');
    await screen.findByText(/not in the list/);
    expect(values()).toMatchObject({ stateId: 27, cityId: 12 });
  });

  test('a slow answer does not replace what the user picked meanwhile', async () => {
    let arrive!: (v: never) => void;
    lookup.mockReturnValue(new Promise<never>((resolve) => (arrive = resolve)));
    const values = show();
    await type('411001');
    await userEvent.type(screen.getByLabelText('City'), '12');
    act(() => arrive(answer([area({ cityId: 9, cityName: 'Pune' })])));
    await screen.findByRole('status');
    expect(values().cityId).toBe(12);
    expect(values().stateId).toBeUndefined();
  });

  test('picking another place replaces the first; a fill counts as an unsaved change', async () => {
    lookup.mockResolvedValue(
      answer([area({ cityId: 9, cityName: 'Pune' }), area({ id: 2, districtId: 2, districtName: 'Satara' })]),
    );
    const values = show();
    await type('412002');
    const pick = await screen.findByLabelText('Place for this PIN code');
    mark.mockReset();
    await userEvent.click(pick);
    await userEvent.click(await screen.findByTitle('Pune, Pune district, Maharashtra'));
    expect(values().cityId).toBe(9);
    expect(mark).toHaveBeenCalled();
    await userEvent.click(pick);
    await userEvent.click(await screen.findByTitle('Satara district, Maharashtra'));
    expect(values().stateId).toBe(27);
    expect(values().cityId).toBeUndefined();
    expect(screen.getByRole('status')).toHaveTextContent('Choose the city');
  });

  test('staff who may not change the state can pick only places in it', async () => {
    useAuth.setState({ me: { tenantWide: false } as never });
    lookup.mockResolvedValue(
      answer([
        area({ cityId: 9, cityName: 'Pune' }),
        area({ id: 2, stateId: 5, stateName: 'Goa', districtId: 2, districtName: 'North Goa', cityId: 51 }),
      ]),
    );
    const values = show({ stateId: 5, cityId: 50 });
    await type('412004');
    await userEvent.click(await screen.findByLabelText('Place for this PIN code'));
    const other = await screen.findByTitle('Pune, Pune district, Maharashtra');
    expect(other).toHaveClass('ant-select-item-option-disabled');
    await userEvent.click(await screen.findByTitle('North Goa district, Goa'));
    expect(values()).toMatchObject({ stateId: 5, cityId: 51 });
  });

  test('staff who may not change the state keep it, and the city with it', async () => {
    useAuth.setState({ me: { tenantWide: false } as never });
    lookup.mockResolvedValue(answer([area({ cityId: 9, cityName: 'Pune' })]));
    const values = show({ stateId: 5, cityId: 50 });
    await type('411001');
    expect(await screen.findByRole('status')).toHaveTextContent('in another state');
    expect(values()).toMatchObject({ stateId: 5, cityId: 50 });
  });
});
