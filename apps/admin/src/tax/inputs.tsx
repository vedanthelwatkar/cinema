// Inputs that show rupees / percent / India time but hold the API's own units (paise, basis
// points, UTC instants), so form values are request bodies as-is and server 400 paths such as
// body.slabs.1.fromPaise land on the right field. Conversion only; the server decides validity.
import { useState } from 'react';
import { Input, InputNumber } from 'antd';
import { formatDateTime, tryZonedToUtc, utcToZoned } from '../lib/time';

/** Tax dates are statutory Indian dates/times (spec §38): entered and shown in IST. */
export const TAX_TZ = 'Asia/Kolkata';

export const toPaise = (rupees: number | null | undefined): number | null =>
  rupees === null || rupees === undefined || Number.isNaN(rupees) ? null : Math.round(rupees * 100);
export const toBp = (pct: number | null | undefined): number | null =>
  pct === null || pct === undefined || Number.isNaN(pct) ? null : Math.round(pct * 100);

/** Indian digit grouping of a whole number: 1234567 → "12,34,567" (lakh, crore). */
function groupIndian(n: number): string {
  const d = String(n);
  if (d.length <= 3) return d;
  const head = d.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${head},${d.slice(-3)}`;
}

/** 12345 → "₹123.45", 12345678901 → "₹12,34,56,789.01" (display only, integer paise). */
export function rupees(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return '';
  const sign = paise < 0 ? '-' : '';
  const a = Math.abs(paise);
  return `${sign}₹${groupIndian(Math.trunc(a / 100))}.${String(a % 100).padStart(2, '0')}`;
}
export const percent = (bp: number | null | undefined): string =>
  bp === null || bp === undefined ? '' : `${bp / 100}%`;
export const istDateTime = (utc: string | null | undefined): string => formatDateTime(utc, TAX_TZ);

interface NumProps {
  value?: number | null;
  onChange?: (v: number | null) => void;
  placeholder?: string;
  'aria-label'?: string;
}

export function MoneyInput({ value, onChange, ...rest }: NumProps) {
  return (
    <InputNumber
      {...rest}
      prefix="₹"
      min={0}
      step={0.01}
      precision={2}
      style={{ width: '100%' }}
      value={value === null || value === undefined ? null : value / 100}
      onChange={(v) => onChange?.(toPaise(v))}
    />
  );
}

export function PercentInput({ value, onChange, ...rest }: NumProps) {
  return (
    <InputNumber
      {...rest}
      suffix="%"
      min={0}
      max={100}
      step={0.01}
      precision={2}
      style={{ width: '100%' }}
      value={value === null || value === undefined ? null : value / 100}
      onChange={(v) => onChange?.(toBp(v))}
    />
  );
}

/**
 * UTC ISO value, edited as IST wall time. What was typed stays on screen as typed: half a date
 * (a year passes through 0002, 0020, 0202) has no UTC value, and showing that would wipe it.
 */
export function IstInput({
  value,
  onChange,
  ...rest
}: {
  value?: string | null;
  onChange?: (v: string | null) => void;
  'aria-label'?: string;
}) {
  const [typed, setTyped] = useState<{ text: string; utc: string | null } | null>(null);
  const shown = value ? utcToZoned(value, TAX_TZ) : '';
  return (
    <Input
      {...rest}
      type="datetime-local"
      // a value set from outside (load, reset) is not the typed one
      value={typed && typed.utc === value ? typed.text : shown}
      onChange={(e) => {
        const text = e.target.value;
        const utc = text ? tryZonedToUtc(text, TAX_TZ) : null;
        setTyped({ text, utc });
        onChange?.(utc);
      }}
    />
  );
}
