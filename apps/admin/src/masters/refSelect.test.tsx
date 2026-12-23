import { describe, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { settle } from '../test/settle';
import userEvent from '@testing-library/user-event';
import { Form } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { FormInstance } from 'antd';
import { FieldItem, RefMultiSelect, RefSearchSelect } from './fields';
import type { FieldDef, RefSource } from './fields';
import { usePageLabels } from './refLabels';

const withQuery = (ui: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {ui}
  </QueryClientProvider>
);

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
  render(withQuery(<Host />));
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
    await settle(50);
    expect(form().getFieldValue('cityId')).toBe(5);
    // another record loading (not the user) keeps its own child
    act(() => form().setFieldsValue({ stateId: 30, cityId: 7 }));
    await settle(50);
    expect(form().getFieldValue('cityId')).toBe(7);
    // the user picking another parent clears it
    await userEvent.click(screen.getByLabelText('State'));
    await userEvent.click(await screen.findByText('Kerala'));
    await waitFor(() => expect(form().getFieldValue('cityId')).toBeNull());
    expect(form().getFieldValue('stateId')).toBe(32);
  });
});

describe('RefMultiSelect (A7.5)', () => {
  test('searches the server, so rows past the first page can be picked', async () => {
    const load = vi.fn(async (q: string) =>
      q === 'zz' ? [{ value: 150, label: 'ZZ — Cinema 150' }] : [{ value: 1, label: 'AA — Cinema 1' }],
    );
    const onChange = vi.fn();
    render(
      withQuery(<RefMultiSelect source={{ load }} value={[1]} onChange={onChange} ariaLabel="Cinemas" />),
    );
    await waitFor(() => expect(load).toHaveBeenCalledWith('', {}));
    await userEvent.type(screen.getByLabelText('Cinemas'), 'zz');
    await waitFor(() => expect(load).toHaveBeenCalledWith('zz', {}));
    await userEvent.click(await screen.findByText('ZZ — Cinema 150'));
    expect(onChange).toHaveBeenLastCalledWith([1, 150]);
  });
});

describe('picker requests (R23)', () => {
  test('pickers over the same list share one request; typing is debounced', async () => {
    const load = vi.fn(async () => [{ value: 1, label: 'Maharashtra' }]);
    const source = { load };
    renderFields([
      { name: 'a', label: 'State A', kind: 'ref', ref: source },
      { name: 'b', label: 'State B', kind: 'ref', ref: source },
      { name: 'c', label: 'State C', kind: 'ref', ref: source },
    ]);
    await waitFor(() => expect(load).toHaveBeenCalled());
    await settle(50);
    expect(load).toHaveBeenCalledTimes(1);
    await userEvent.type(screen.getByLabelText('State A'), 'mah');
    await waitFor(() => expect(load).toHaveBeenCalledWith('mah', {}));
    expect(load.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['', 'mah']);
  });
});

describe('a chosen value the list does not have (inactive, or past the first page)', () => {
  const load = async () => [{ value: 1, label: 'One' }];
  test('is named through a single lookup; a refused lookup shows its number', async () => {
    const get = vi.fn(async (id: string | number) => ({ value: id, label: 'Old city (inactive)' }));
    renderFields(
      [
        { name: 'cityId', label: 'City', kind: 'ref', ref: { load, get } },
        {
          name: 'areaId',
          label: 'Area',
          kind: 'ref',
          ref: { load, get: () => Promise.reject(new Error('forbidden')) },
        },
      ],
      { initial: { cityId: 77, areaId: 88 } },
    );
    expect(await screen.findByText('Old city (inactive)')).toBeInTheDocument();
    expect(await screen.findByText('#88')).toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);
  });

  test('multi-select names every chosen value', async () => {
    const get = async (id: string | number) => ({ value: id, label: `Cinema ${id}` });
    render(
      withQuery(
        <RefMultiSelect source={{ load, get }} value={[1, 150]} onChange={() => {}} ariaLabel="Cinemas" />,
      ),
    );
    expect(await screen.findByText('Cinema 150')).toBeInTheDocument();
    expect(screen.getByText('One')).toBeInTheDocument();
  });
});

describe('a list too long to load whole (cities, D103)', () => {
  const Cells = ({ source, ids }: { source: RefSource; ids: (number | null)[] }) => {
    const label = usePageLabels(
      [{ key: 'cityId', ref: source }, { key: 'name' }],
      ids.map((cityId) => ({ cityId })),
    );
    return ids.map((id, i) => <p key={i}>{`[${label(source, id)}]`}</p>);
  };

  test('the cells of a page are named with one request for the ids shown', async () => {
    const getMany = vi.fn(async (ids: number[]) =>
      ids.filter((id) => id !== 9).map((id) => ({ value: id, label: `City ${id}` })),
    );
    const source: RefSource = { load: vi.fn(async () => []), getMany };
    render(withQuery(<Cells source={source} ids={[4999, 7, 4999, 9, null]} />));
    expect(await screen.findAllByText('[City 4999]')).toHaveLength(2);
    expect(screen.getByText('[City 7]')).toBeInTheDocument();
    expect(screen.getByText('[#9]')).toBeInTheDocument();
    expect(screen.getByText('[]')).toBeInTheDocument();
    expect(getMany.mock.calls).toEqual([[[7, 9, 4999]]]);
    expect(source.load).not.toHaveBeenCalled();
  });

  test('a refused request is a dash; a page with no ids asks nothing', async () => {
    const getMany = vi.fn(() => Promise.reject(new Error('forbidden')));
    const source: RefSource = { load: async () => [], getMany };
    render(withQuery(<Cells source={source} ids={[5]} />));
    expect(await screen.findByText('[—]')).toBeInTheDocument();
    render(withQuery(<Cells source={source} ids={[null]} />));
    await settle(50);
    expect(getMany).toHaveBeenCalledTimes(1);
  });

  test('after a searched pick, a value set later shows its name', async () => {
    const load = async (q: string) => (q ? [{ value: 7, label: 'Pune' }] : [{ value: 1, label: 'Agra' }]);
    const get = async (id: string | number) => ({ value: id, label: 'Kochi' });
    const form = renderFields([{ name: 'cityId', label: 'City', kind: 'ref', ref: { load, get } }]);
    await userEvent.type(screen.getByLabelText('City'), 'pun');
    await userEvent.click(await screen.findByTitle('Pune'));
    act(() => form().setFieldsValue({ cityId: 4999 }));
    await waitFor(() => expect(document.querySelector('.ant-select-content')).toHaveTextContent('Kochi'));
  });

  test('a filter searches the server and names a chosen value past the first page', async () => {
    const load = vi.fn(async (q: string) =>
      q ? [{ value: 7, label: 'Pune' }] : [{ value: 1, label: 'Agra' }],
    );
    const onChange = vi.fn();
    const source: RefSource = { load, get: async (id) => ({ value: id, label: 'Kochi' }) };
    render(withQuery(<RefSearchSelect source={source} value={4999} onChange={onChange} label="City" />));
    expect(await screen.findByText('Kochi')).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('City'), 'pun');
    await userEvent.click(await screen.findByTitle('Pune'));
    expect(onChange).toHaveBeenCalledWith(7);
  });
});
