// The sales channels of a show as one list of ticks; the value is the ids of the open ones.
import { Checkbox } from 'antd';
import type { Channels } from './filmChoices';

export function ChannelField({
  channels,
  disabled,
  value,
  onChange,
  id,
}: {
  channels: Channels;
  /** said outright, not taken from the form: channels of a show on sale can change while the rest can't */
  disabled: boolean;
  value?: number[];
  onChange?: (ids: number[]) => void;
  /** from Form.Item, so server errors find the list */
  id?: string;
}) {
  return (
    <div id={id} role="group" aria-label="Sales channels">
      <Checkbox.Group
        value={value ?? channels.openByDefault}
        onChange={(ids) => onChange?.(ids as number[])}
        options={(channels.choices ?? []).map((c) => ({
          value: c.id,
          label: c.isAvailable ? c.name : `${c.name} (not for this film)`,
          disabled: disabled || !c.isAvailable,
        }))}
      />
    </div>
  );
}
