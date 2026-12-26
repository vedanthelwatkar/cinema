// The GSTIN a cinema sells with (D144): one of its company's active GSTINs in its state. Empty means the company's
// main one. A saved GSTIN that is not in that list stays chosen and visible; the server decides what may be saved.
import { useQuery } from '@tanstack/react-query';
import { Form, Select } from 'antd';
import * as api from '../api/generated/backoffice';

const MAIN = "Company's main GSTIN";

export function GstinSelect({
  id,
  value,
  onChange,
  disabled,
}: {
  /** from Form.Item, so the label points at the control */
  id?: string;
  value?: string | null;
  onChange?: (v: string | null) => void;
  disabled?: boolean;
}) {
  const form = Form.useFormInstance();
  const companyId = Form.useWatch('companyId', form) as number | null | undefined;
  const stateId = Form.useWatch('stateId', form) as number | null | undefined;
  const { data, isFetching, isError, refetch } = useQuery({
    queryKey: ['company-gstins', companyId],
    queryFn: async () => ((await api.getCompanyGst(companyId!)).data as api.CompanyGst).items,
    enabled: companyId != null,
    staleTime: 60_000,
    retry: false,
  });
  const options = (data ?? [])
    .filter((g) => g.isActive && g.stateId === stateId)
    .map((g) => ({ value: g.gstin, label: g.isMain ? `${g.gstin} (main)` : g.gstin }));
  if (value && !options.some((o) => o.value === value))
    options.push({ value, label: data ? `${value} (not in the company's list)` : value });
  return (
    <Select
      id={id}
      allowClear
      loading={isFetching}
      options={options}
      value={value || undefined}
      onChange={(v) => onChange?.((v as string | undefined) ?? null)}
      onOpenChange={(open) => {
        if (open && isError) void refetch();
      }}
      placeholder={MAIN}
      status={isError ? 'error' : undefined}
      notFoundContent={
        isError
          ? 'Could not load the list. Open it again to retry.'
          : 'No GSTIN of this company in this state'
      }
      disabled={disabled}
    />
  );
}
