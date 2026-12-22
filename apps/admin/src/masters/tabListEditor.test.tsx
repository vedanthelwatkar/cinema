import { describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App as AntApp } from 'antd';
import { ApiError } from '../api/http';
import { hasUnsaved } from '../lib/unsaved';
import { settle } from '../test/settle';
import { TabListEditor } from './TabListEditor';
import type { TabListEditorProps } from './TabListEditor';
import type { RecordLink } from './useVersionedTab';

const linkTo = (over: Partial<RecordLink> = {}): RecordLink => ({
  rowVersion: 'rv1',
  onSaved: vi.fn(),
  onStale: vi.fn(),
  canEdit: true,
  ...over,
});

const show = (p: Partial<TabListEditorProps<{ name: string }>>) =>
  render(
    <AntApp>
      <TabListEditor<{ name: string }>
        load={async () => ({ items: [{ name: 'One' }], rowVersion: 'rv1' })}
        save={vi.fn()}
        record={linkTo()}
        fields={[{ name: 'name', label: 'Name', kind: 'text' }]}
        newItem={() => ({})}
        max={5}
        addLabel="Add"
        {...p}
      />
    </AntApp>,
  );

const saveButton = () => screen.findByRole('button', { name: 'Save' });

describe('a tab of a versioned record (D87)', () => {
  test("someone else's newer version is reported, never adopted by just opening the tab", async () => {
    const record = linkTo();
    show({ record, load: async () => ({ items: [], rowVersion: 'rv9' }) });
    await waitFor(() => expect(record.onStale).toHaveBeenCalledTimes(1));
    expect(record.onSaved).not.toHaveBeenCalled();
  });

  test('a save sends the page version, hands the new one up and clears the unsaved mark', async () => {
    const record = linkTo();
    const save = vi.fn(async (b: { items: { name: string }[] }) => ({ items: b.items, rowVersion: 'rv2' }));
    show({ record, save });
    await userEvent.type(await screen.findByLabelText('Name'), '!');
    expect(hasUnsaved()).toBe(true);
    await userEvent.click(await saveButton());
    await waitFor(() => expect(record.onSaved).toHaveBeenCalledWith('rv2'));
    expect(save).toHaveBeenCalledWith({ rowVersion: 'rv1', items: [{ name: 'One!' }] });
    expect(hasUnsaved()).toBe(false);
  });

  test('a 409 STALE_WRITE asks the page to reload and keeps what was typed', async () => {
    const record = linkTo();
    const save = vi
      .fn()
      .mockRejectedValue(new ApiError(409, { error: { code: 'STALE_WRITE', message: 'x' } }));
    show({ record, save });
    await userEvent.type(await screen.findByLabelText('Name'), '!');
    await userEvent.click(await saveButton());
    await waitFor(() => expect(record.onStale).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('Name')).toHaveValue('One!');
    expect(record.onSaved).not.toHaveBeenCalled();
  });

  test('a tab that could not load is locked: saving it would delete the whole list', async () => {
    const save = vi.fn();
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ items: [{ name: 'One' }], rowVersion: 'rv1' });
    show({ save, load });
    expect(await screen.findByText('offline')).toBeInTheDocument();
    expect(await saveButton()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Name')).toHaveValue('One');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
    expect(save).not.toHaveBeenCalled();
  });

  test('without the edit permission there is nothing to save, add or remove', async () => {
    show({ record: linkTo({ canEdit: false }) });
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    await settle(20);
    for (const name of ['Save', /Add/, 'Remove row'])
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  });
});
