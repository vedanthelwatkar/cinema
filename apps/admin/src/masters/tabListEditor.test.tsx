import { describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App as AntApp } from 'antd';
import { ApiError } from '../api/http';
import { TabListEditor } from './TabListEditor';

// R24: after a 409 STALE_WRITE, Reload must hand the fresh rowVersion to the parent, or every
// later save fails with STALE_WRITE until a full page reload.
describe('TabListEditor reload after a stale write', () => {
  test('Reload passes the reloaded rowVersion up', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ items: [], rowVersion: 'rv1' })
      .mockResolvedValueOnce({ items: [], rowVersion: 'rv9' });
    const save = vi
      .fn()
      .mockRejectedValue(new ApiError(409, { error: { code: 'STALE_WRITE', message: 'x' } }));
    const onSaved = vi.fn();
    render(
      <AntApp>
        <TabListEditor
          load={load}
          save={save}
          rowVersion="rv1"
          onSaved={onSaved}
          fields={[]}
          newItem={() => ({})}
          max={5}
          addLabel="Add"
        />
      </AntApp>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(onSaved).toHaveBeenLastCalledWith('rv9'));
    expect(load).toHaveBeenCalledTimes(2);
  });
});
