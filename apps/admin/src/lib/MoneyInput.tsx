// An amount shown in rupees whose form value is integer paise, so form values are request bodies
// as they are and a server error on e.g. body.slabs.1.fromPaise lands on its field.
import { InputNumber } from 'antd';
import { paiseToText, toPaise } from './money';

export function MoneyInput({
  value,
  onChange,
  ...rest
}: {
  id?: string;
  value?: number | null;
  onChange?: (paise: number | null) => void;
  placeholder?: string;
  disabled?: boolean;
  'aria-label'?: string;
}) {
  return (
    <InputNumber<string>
      {...rest}
      stringMode
      prefix="₹"
      min="0"
      step="0.01"
      precision={2}
      // A third decimal is ignored; without this it would empty the box.
      parser={(text) => (text ?? '').replace(/[^\w.-]+/g, '').replace(/(\.\d{2})\d+$/, '$1')}
      style={{ width: '100%' }}
      value={value === null || value === undefined ? null : paiseToText(value)}
      onChange={(v) => onChange?.(toPaise(v))}
    />
  );
}
