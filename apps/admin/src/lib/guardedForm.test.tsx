import { expect, test, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { Form, Input } from 'antd';
import type { FormInstance } from 'antd';
import { ApiError } from '../api/http';
import { GuardedForm, useUploadTracker } from './GuardedForm';
import { placeFieldErrors } from './placeFieldErrors';

const unsaved = { mark: () => {}, clear: () => {} };

test('B21: the same field in two mounted tabs: label and server error find the one in the open tab', async () => {
  const forms: FormInstance[] = [];
  function Tab({ hidden }: { hidden: boolean }) {
    const [form] = Form.useForm();
    forms[hidden ? 0 : 1] = form;
    return (
      <div hidden={hidden}>
        <GuardedForm form={form} unsaved={unsaved}>
          <Form.Item name={['items', 0, 'toDate']} label={hidden ? 'Hidden to' : 'To'}>
            <Input />
          </Form.Item>
        </GuardedForm>
      </div>
    );
  }
  render(
    <>
      <Tab hidden />
      <Tab hidden={false} />
    </>,
  );
  expect(screen.getByLabelText('To').id).not.toBe(screen.getByLabelText('Hidden to').id);
  const refused = new ApiError(400, {
    error: {
      code: 'VALIDATION_ERROR',
      message: 'x',
      details: [{ path: 'body.items.0.toDate', message: 'bad' }],
    },
  });
  let rest: string | null = '';
  act(() => {
    rest = placeFieldErrors(forms[1]!, refused);
  });
  expect(rest).toBeNull();
  expect(await screen.findByText('bad')).toBeInTheDocument();
});

test('B21: Save stays locked until the last of two uploads is done', async () => {
  let track!: (upload: Promise<unknown>) => void;
  function Grab() {
    track = useUploadTracker();
    return null;
  }
  function Page({ onUploading }: { onUploading: (u: boolean) => void }) {
    const [form] = Form.useForm();
    return (
      <GuardedForm form={form} unsaved={unsaved} onUploading={onUploading}>
        <Grab />
      </GuardedForm>
    );
  }
  const onUploading = vi.fn();
  const { unmount } = render(<Page onUploading={onUploading} />);
  const done: (() => void)[] = [];
  const upload = () => track(new Promise<void>((r) => done.push(r)));
  act(() => {
    upload();
    upload();
  });
  expect(onUploading).toHaveBeenLastCalledWith(true);
  await act(async () => done[0]!());
  expect(onUploading).toHaveBeenLastCalledWith(true);
  await act(async () => done[1]!());
  expect(onUploading).toHaveBeenLastCalledWith(false);
  act(upload);
  unmount(); // the drawer was closed: its next form starts unlocked
  expect(onUploading).toHaveBeenLastCalledWith(false);
});
