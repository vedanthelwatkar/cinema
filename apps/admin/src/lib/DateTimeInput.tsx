// A date and time typed as the wall clock of `timeZone` (a cinema's, or STAFF_TZ) whose form value
// is the UTC instant.
import { useState } from 'react';
import type { SyntheticEvent } from 'react';
import { Input } from 'antd';
import { tryZonedToUtc, utcToZoned } from './time';

/** The form value while what is typed is no time yet (a part, or year 0026): dateTimeRule refuses to save it. */
export const INCOMPLETE = 'incomplete';
/** Every form item with a DateTimeInput needs this rule. */
export const dateTimeRule = {
  validator: (_: unknown, value: unknown) =>
    value === INCOMPLETE ? Promise.reject(new Error('Enter the whole date and time')) : Promise.resolve(),
};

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
  const take = (e: SyntheticEvent<HTMLInputElement>) => {
    const { value: text, validity } = e.currentTarget;
    // The browser gives no text for a half-typed date, only this flag.
    const half = text === '' && validity.badInput;
    const utc = half ? INCOMPLETE : text ? (tryZonedToUtc(text, timeZone) ?? INCOMPLETE) : null;
    setTyped({ text, utc, timeZone });
    onChange?.(utc);
  };
  const asTyped = typed !== null && typed.utc === value && typed.timeZone === timeZone;
  return (
    <Input
      {...rest}
      type="datetime-local"
      value={asTyped ? typed.text : value && value !== INCOMPLETE ? utcToZoned(value, timeZone) : ''}
      onChange={take}
      // Typing a part into an empty field changes no value, so the browser reports nothing until it is left.
      onBlur={(e) => {
        const now = e.currentTarget.validity.badInput ? INCOMPLETE : null;
        if (e.currentTarget.value === '' && now !== (value ?? null)) take(e);
      }}
    />
  );
}
