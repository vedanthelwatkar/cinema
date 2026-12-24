// Percent rates of the tax screens: shown as %, held as the API's basis points. Conversion only;
// the server decides validity. Money and time inputs are shared: src/lib.
import { InputNumber } from 'antd';

export const toBp = (pct: number | null | undefined): number | null =>
  pct === null || pct === undefined || Number.isNaN(pct) ? null : Math.round(pct * 100);

export const percent = (bp: number | null | undefined): string =>
  bp === null || bp === undefined ? '' : `${bp / 100}%`;

export function PercentInput({
  value,
  onChange,
  ...rest
}: {
  value?: number | null;
  onChange?: (v: number | null) => void;
  placeholder?: string;
  'aria-label'?: string;
}) {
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
