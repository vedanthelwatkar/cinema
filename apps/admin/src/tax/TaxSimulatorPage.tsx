// Tax simulator (spec §28–30): any cinema, movie or film type, price and time → the server's
// breakup and the policy versions it used. Nothing is computed here.
import { useState } from 'react';
import { Alert, Button, Card, Col, Descriptions, Form, Row, Select, Typography } from 'antd';
import * as api from '../api/generated/backoffice';
import type { TaxSimulation } from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError } from '../api/errors';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { FieldItem } from '../masters/fields';
import { refs } from '../masters/resources';
import { DateTimeInput, dateTimeRule } from '../lib/DateTimeInput';
import { formatMoney } from '../lib/money';
import { MoneyInput } from '../lib/MoneyInput';
import { STAFF_TZ } from '../lib/time';
import { percent } from './inputs';
import { OldTaxNotice } from './OldTaxNotice';
import { validated } from '../lib/forms';

export function TaxSimulatorPage() {
  const [form] = Form.useForm();
  const [result, setResult] = useState<TaxSimulation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    const v = await validated(form);
    if (!v) return;
    setBusy(true);
    setError(null);
    try {
      const body = Object.fromEntries(
        Object.entries(v).filter(([, x]) => x !== undefined && x !== null && x !== ''),
      );
      setResult((await api.simulateTax(body as api.SimulateTaxBody)).data as TaxSimulation);
    } catch (err) {
      setResult(null);
      if (err instanceof ApiError && err.status === 422) setError(describeError(err));
      else setError(placeFieldErrors(form, err));
    } finally {
      setBusy(false);
    }
  };

  const comp = (t: string) => result?.components.find((c) => c.type === t);
  const policy = (p: { name: string; version: number; status: string } | null) =>
    p ? `${p.name} — version ${String(p.version)}${p.status === 'DRAFT' ? ' (draft)' : ''}` : 'none';

  return (
    <>
      <Typography.Title level={4}>Tax simulator</Typography.Title>
      <OldTaxNotice />
      <Row gutter={24}>
        <Col span={10}>
          <Card size="small">
            <Form form={form} layout="vertical">
              <FieldItem
                field={{ name: 'cinemaId', label: 'Cinema', kind: 'ref', ref: refs.cinema, required: true }}
              />
              <FieldItem
                field={{
                  name: 'movieId',
                  label: 'Movie (or pick a film type)',
                  kind: 'ref',
                  ref: refs.movie,
                }}
              />
              <Form.Item name="filmType" label="Film type">
                <Select
                  allowClear
                  options={Object.values(api.MovieInputFilmType).map((v) => ({
                    value: v,
                    label: v.toLowerCase(),
                  }))}
                />
              </Form.Item>
              <FieldItem
                field={{ name: 'languageId', label: 'Show language', kind: 'ref', ref: refs.language }}
              />
              <Form.Item
                name="sellingPricePaise"
                label="Ticket selling price"
                rules={[{ required: true, message: 'Required' }]}
              >
                <MoneyInput aria-label="Ticket price" />
              </Form.Item>
              <Form.Item
                name="showAtUtc"
                label="Show time (IST)"
                rules={[{ required: true, message: 'Required' }, dateTimeRule]}
              >
                <DateTimeInput timeZone={STAFF_TZ} aria-label="Show time" />
              </Form.Item>
              <Form.Item name="saleAtUtc" label="Sale time (IST, empty = show time)" rules={[dateTimeRule]}>
                <DateTimeInput timeZone={STAFF_TZ} aria-label="Sale time" />
              </Form.Item>
              <Button type="primary" loading={busy} onClick={() => void run()}>
                Calculate
              </Button>
            </Form>
          </Card>
        </Col>
        <Col span={14}>
          {error && <Alert type="error" showIcon title={error} />}
          {result && (
            <Descriptions bordered size="small" column={1} title="Breakup">
              <Descriptions.Item label="Ticket selling price">
                {formatMoney(result.sellingPricePaise)}
              </Descriptions.Item>
              <Descriptions.Item label={`CGST (${percent(result.gst.cgstBp)})`}>
                {formatMoney(result.gst.cgstPaise)}
              </Descriptions.Item>
              <Descriptions.Item label={`SGST (${percent(result.gst.sgstBp)})`}>
                {formatMoney(result.gst.sgstPaise)}
              </Descriptions.Item>
              {(['SERVICE_CHARGE', 'TMC', 'CESS'] as const).map((t) => (
                <Descriptions.Item
                  key={t}
                  label={`${t === 'SERVICE_CHARGE' ? 'Service charge' : t} net / gross`}
                >
                  {formatMoney(comp(t)?.netPaise)} / {formatMoney(comp(t)?.grossPaise)}
                </Descriptions.Item>
              ))}
              <Descriptions.Item label={`LBET (${percent(result.lbet.rateBp)})`}>
                {result.lbet.applied
                  ? `${formatMoney(result.lbet.amountPaise)} on base ${formatMoney(result.lbet.basePaise)}`
                  : 'not applicable'}
              </Descriptions.Item>
              <Descriptions.Item label="Net ticket value">
                {formatMoney(result.netTicketPaise)}
              </Descriptions.Item>
              <Descriptions.Item label="India policy">{policy(result.policies.india)}</Descriptions.Item>
              <Descriptions.Item label="State policy">{policy(result.policies.state)}</Descriptions.Item>
              <Descriptions.Item label="Show tax (per show, not per ticket)">
                {result.showTax
                  ? `${formatMoney(result.showTax.amountPaise)} — version ${String(result.showTax.version)}`
                  : 'none'}
              </Descriptions.Item>
              <Descriptions.Item label="Rounding">{result.rounding}</Descriptions.Item>
            </Descriptions>
          )}
        </Col>
      </Row>
    </>
  );
}
