// The picture just uploaded belongs to its value: after a reload or on another record it is gone.
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App as AntApp, Form } from 'antd';
import type { FormInstance } from 'antd';
import { ImageField } from './fields';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

let form: FormInstance;
const keepForm = (f: FormInstance | null) => {
  if (f) form = f;
};
function Page() {
  return (
    <AntApp>
      <Form ref={keepForm} initialValues={{ logoPath: 'uploads/old.webp' }}>
        <Form.Item name="logoPath">
          <ImageField entity="company-logo" />
        </Form.Item>
      </Form>
    </AntApp>
  );
}
const upload = () =>
  userEvent.upload(
    document.querySelector<HTMLInputElement>('input[type=file]')!,
    new File(['x'], 'new.png', { type: 'image/png' }),
  );
const answer = (status: number, body: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
    ),
  );

test('the preview goes when the form gets another value', async () => {
  answer(201, { paths: { md: 'uploads/new.webp' }, urls: { md: 'https://files.test/new.webp' } });
  render(<Page />);
  await upload();
  await waitFor(() => expect(document.querySelector('img')?.src).toBe('https://files.test/new.webp'));
  act(() => form.setFieldsValue({ logoPath: 'uploads/other.webp' }));
  expect(await screen.findByText('other.webp')).toBeInTheDocument();
  expect(document.querySelector('img')).toBeNull();
});

test('so does the message of a failed upload', async () => {
  answer(400, { error: { code: 'VALIDATION_ERROR', message: 'Not a picture.' } });
  render(<Page />);
  await upload();
  expect(await screen.findByRole('alert')).toHaveTextContent('Not a picture.');
  act(() => form.setFieldsValue({ logoPath: null }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});
