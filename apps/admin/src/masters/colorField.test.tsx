// An optional colour can be taken away again; a required one can't.
import { afterEach, expect, test } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App as AntApp, Form } from 'antd';
import type { FormInstance } from 'antd';
import { FieldItem } from './fields';

afterEach(cleanup);

let form: FormInstance;
const keepForm = (f: FormInstance | null) => {
  if (f) form = f;
};
function Colour({ required }: { required: boolean }) {
  return (
    <AntApp>
      <Form ref={keepForm} initialValues={{ textColor: '#112233' }}>
        <FieldItem field={{ name: 'textColor', label: 'Text colour', kind: 'color', required }} />
      </Form>
    </AntApp>
  );
}
async function openPicker(required: boolean) {
  render(<Colour required={required} />);
  fireEvent.click(await screen.findByText('#112233'));
  await waitFor(() => expect(document.querySelector('.ant-color-picker-inner-content')).not.toBeNull());
  return document.querySelector('.ant-color-picker-inner-content .ant-color-picker-clear');
}

test('clearing an optional colour saves none, not black', async () => {
  const clear = await openPicker(false);
  fireEvent.click(clear!);
  await waitFor(() => expect(form.getFieldValue('textColor')).toBeNull());
});

test('a required colour offers no clearing', async () => {
  expect(await openPicker(true)).toBeNull();
});
