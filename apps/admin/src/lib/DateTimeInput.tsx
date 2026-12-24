// A date and time typed as the wall clock of `timeZone` (a cinema's, or STAFF_TZ) whose form value
// is the UTC instant.
import { useState } from 'react';
import { Input } from 'antd';
import { tryZonedToUtc, utcToZoned } from './time';

/**
 * What was typed stays on screen as typed: half a date (a year passes through 0002, 0020, 0202) has
 * no UTC value, and showing that would wipe it.
 */
export function DateTimeInput({
  timeZone,
  value,
  onChange,
  ...rest
}: {
  timeZone: string;
  id?: string;
  value?: string | null;
  onChange?: (utc: string | null) => void;
  disabled?: boolean;
  'aria-label'?: string;
}) {
  const [typed, setTyped] = useState<{ text: string; utc: string | null; timeZone: string } | null>(null);
  // a value set from outside (load, reset) or shown in another zone is not the typed one
  const asTyped = typed !== null && typed.utc === value && typed.timeZone === timeZone;
  return (
    <Input
      {...rest}
      type="datetime-local"
      value={asTyped ? typed.text : value ? utcToZoned(value, timeZone) : ''}
      onChange={(e) => {
        const text = e.target.value;
        const utc = text ? tryZonedToUtc(text, timeZone) : null;
        setTyped({ text, utc, timeZone });
        onChange?.(utc);
      }}
    />
  );
}
