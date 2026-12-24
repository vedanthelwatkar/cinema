import { expect, test } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { Form, Input, Select } from 'antd';
import type { FormInstance } from 'antd';
import { ApiError } from '../api/http';
import { FieldItem } from '../masters/fields';
import { settle } from '../test/settle';
import { placeFieldErrors } from './placeFieldErrors';

const refused = (...details: [string, string][]) =>
  new ApiError(400, {
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed.',
      details: details.map(([path, message]) => ({ path, message })),
    },
  });

/** setFields re-renders the form, so it runs inside act(). */
function place(...args: Parameters<typeof placeFieldErrors>) {
  let rest: string | null = null;
  act(() => {
    rest = placeFieldErrors(...args);
  });
  return rest;
}

function show() {
  let form!: FormInstance;
  function Page() {
    [form] = Form.useForm();
    return (
      <Form form={form} initialValues={{ items: [{ toDate: 'x' }], tags: [1, 2] }}>
        <Form.Item name="name" label="Name">
          <Input />
        </Form.Item>
        <Form.Item name="secret" hidden>
          <Input />
        </Form.Item>
        <Form.Item name="tags" label="Tags">
          <Select mode="multiple" />
        </Form.Item>
        <Form.List name="items">
          {(rows) =>
            rows.map((r) => (
              <div key={r.key}>
                <Form.Item name={[r.name, 'toDate']} label="To">
                  <Input />
                </Form.Item>
                <Form.Item name={[r.name, 'allowed']} noStyle>
                  <Input />
                </Form.Item>
              </div>
            ))
          }
        </Form.List>
      </Form>
    );
  }
  render(<Page />);
  return form;
}

test('an error on a field that is on the screen goes there, and nothing is left to show', async () => {
  const form = show();
  expect(place(form, refused(['body.name', 'too long'], ['body.items.0.toDate', 'bad']))).toBeNull();
  await settle(20);
  expect(form.getFieldError('name')).toEqual(['too long']);
  expect(form.getFieldError(['items', 0, 'toDate'])).toEqual(['bad']);
});

test.each([
  ['a whole row', 'body.items.0', 'Row 1: must be unique'],
  ['a field that is not on the form', 'body.cinemaIds.1', 'Cinema ids, row 2: must be unique'],
  ['a row that does not exist', 'body.items.4.toDate', 'Row 5, to date: must be unique'],
  ['a hidden field', 'body.secret', 'Secret: must be unique'],
  ['a field drawn without its own error line', 'body.items.0.allowed', 'Row 1, allowed: must be unique'],
  ['the whole list', 'body.items', 'must be unique'],
  ['the whole request', 'body', 'must be unique'],
])('an error on %s comes back as text (N1)', (_what, path, text) => {
  expect(place(show(), refused([path, 'must be unique']))).toBe(text);
});

test('one entry of a multi-select marks the select', () => {
  const form = show();
  expect(place(form, refused(['body.tags.1', 'is inactive']))).toBeNull();
  expect(form.getFieldError('tags')).toEqual(['is inactive']);
});

test('an error that names no field uses the plain message', () => {
  const err = new ApiError(409, { error: { code: 'CONFLICT', message: 'In use.' } });
  expect(place(show(), err)).toBe('In use.');
  expect(place(show(), err, () => 'own words')).toBe('own words');
});

test('the reason is on the screen also for a field with a help line, beside it', async () => {
  let form!: FormInstance;
  function Page() {
    [form] = Form.useForm();
    return (
      <Form form={form}>
        <FieldItem field={{ name: 'intervalMinutes', label: 'Interval', kind: 'text', help: 'Empty = 15' }} />
      </Form>
    );
  }
  render(<Page />);
  expect(place(form, refused(['body.intervalMinutes', 'must be less than durationMinutes']))).toBeNull();
  expect(await screen.findByText('must be less than durationMinutes')).toBeInTheDocument();
  expect(screen.getByText('Empty = 15')).toBeInTheDocument();
});

test('no form item uses `help`: antd would show it instead of the errors', () => {
  const sources = import.meta.glob('../**/*.tsx', { query: '?raw', import: 'default', eager: true });
  const bad = Object.entries(sources)
    .filter(([file, text]) => !file.includes('.test.') && /\shelp=[{"]/.test(String(text)))
    .map(([file]) => file);
  expect(bad).toEqual([]);
});
