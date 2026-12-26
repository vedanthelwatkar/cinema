// One voucher: its rules, its codes and where it was used. The server checks every rule and works out every discount.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  App as AntApp,
  Button,
  Card,
  Col,
  Form,
  Input,
  InputNumber,
  Popconfirm,
  Radio,
  Row,
  Space,
  Tag,
  Typography,
} from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router';
import * as api from '../api/generated/backoffice';
import type { VoucherDetail } from '../api/generated/backoffice';
import { apiDownload } from '../api/http';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { useCanTenantWide } from '../auth/useCan';
import { useAfterSave } from '../lib/afterSave';
import { DateTimeInput, dateTimeRule } from '../lib/DateTimeInput';
import { validated } from '../lib/forms';
import { GuardedForm } from '../lib/GuardedForm';
import { MoneyInput } from '../lib/MoneyInput';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { saveBlob } from '../lib/saveBlob';
import { STAFF_TZ } from '../lib/time';
import { useUnsaved } from '../lib/unsaved';
import { FieldItem } from '../masters/fields';
import { refs } from '../masters/resources';
import { RecordShell } from '../pages/RecordShell';
import { PercentInput } from '../tax/inputs';
import { voucherState } from './terms';
import { VOUCHERS } from './VouchersPage';
import { VoucherUsage } from './VoucherUsage';

type Values = Partial<api.CreateVoucherBody>;
const MAX_CODES = 5000;
const required = [{ required: true, message: 'Required' }];
const HALF = { xs: 24, md: 12 };

/** What the form shows and the server takes: a field that is not on screen is sent as empty. */
function toBody(v: Values) {
  const percent = v.discountType === 'PERCENT';
  return {
    name: v.name!,
    discountType: v.discountType!,
    valuePaise: percent ? null : (v.valuePaise ?? null),
    percentBps: percent ? (v.percentBps ?? null) : null,
    maxDiscountPaise: percent ? (v.maxDiscountPaise ?? null) : null,
    minOrderPaise: v.minOrderPaise ?? null,
    validFromUtc: v.validFromUtc!,
    validToUtc: v.validToUtc!,
    usesPerCode: v.codeType === 'GENERATED' ? null : (v.usesPerCode ?? null),
    perCustomerLimit: v.perCustomerLimit ?? null,
    cinemaIds: v.cinemaIds ?? [],
    movieIds: v.movieIds ?? [],
    seatCategoryIds: v.seatCategoryIds ?? [],
  };
}

const CodeCount = ({ max }: { max: number }) => (
  <Form.Item name="codeCount" label="How many codes" rules={required} extra={`At most ${String(max)}`}>
    <InputNumber min={1} max={max} precision={0} style={{ width: '100%' }} />
  </Form.Item>
);
const CodePrefix = () => (
  <Form.Item name="codePrefix" label="Start of every code" extra="Optional. Ten random characters follow.">
    <Input maxLength={10} placeholder="DIWALI-" />
  </Form.Item>
);

/** The codes of a saved voucher: the shared one, or a download of the generated ones and a way to make more. */
function Codes(p: {
  voucher: VoucherDetail;
  version: string;
  canEdit: boolean;
  onAdded: (v: VoucherDetail) => Promise<unknown>;
  onStale: () => void;
}) {
  const { voucher: v } = p;
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<{ codeCount: number; codePrefix?: string }>();
  const [busy, setBusy] = useState(false);
  if (v.codeType === 'SHARED')
    return (
      <Card title="Code" style={{ marginTop: 16 }}>
        <Typography.Text strong copyable>
          {v.code ?? ''}
        </Typography.Text>
      </Card>
    );

  const add = async () => {
    const values = await validated<{ codeCount: number; codePrefix?: string }>(form);
    if (!values) return;
    setBusy(true);
    try {
      const { data } = await api.addVoucherCodes(v.id, {
        rowVersion: p.version,
        codeCount: values.codeCount,
        codePrefix: values.codePrefix || null,
      });
      void message.success('Codes added');
      form.resetFields();
      await p.onAdded(data as VoucherDetail);
    } catch (err) {
      if (isStale(err)) p.onStale();
      else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
    } finally {
      setBusy(false);
    }
  };
  const download = () =>
    apiDownload(api.getDownloadVoucherCodesUrl(v.id))
      .then((b) => saveBlob(b, `voucher-${String(v.id)}-codes.csv`))
      .catch((e: unknown) => void message.error(describeError(e)));

  const left = MAX_CODES - v.codeCount;
  return (
    <Card
      title={`${String(v.codeCount)} generated codes`}
      style={{ marginTop: 16 }}
      extra={
        p.canEdit && (
          <Button icon={<DownloadOutlined />} onClick={() => void download()}>
            Download codes
          </Button>
        )
      }
    >
      <Typography.Paragraph type="secondary">
        Each code is good for one booking. Whoever has a code can use it, so share the file with care.
      </Typography.Paragraph>
      {p.canEdit && left > 0 && (
        <Form form={form} layout="vertical" disabled={busy}>
          <Row gutter={16}>
            <Col {...HALF}>
              <CodeCount max={left} />
            </Col>
            <Col {...HALF}>
              <CodePrefix />
            </Col>
          </Row>
          <Button loading={busy} onClick={() => void add()}>
            Generate more codes
          </Button>
        </Form>
      )}
    </Card>
  );
}

function VoucherForm({ voucher, reload }: { voucher: VoucherDetail | null; reload: () => Promise<unknown> }) {
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const afterSave = useAfterSave();
  const unsaved = useUnsaved();
  const [form] = Form.useForm<Values>();
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  // The version the form was filled from. A refetch may bring a colleague's newer one while the fields stay as they are;
  // saving with that one would undo the colleague's change.
  const [version, setVersion] = useState(voucher?.rowVersion ?? '');
  const isBehind = stale || (!busy && voucher !== null && voucher.rowVersion !== version);
  const canCreate = useCanTenantWide('Vouchers', 'create');
  const canEdit = useCanTenantWide('Vouchers', 'edit');
  const mayWrite = voucher ? canEdit : canCreate;
  const state = voucher && voucherState(voucher);
  const percent = Form.useWatch('discountType', form) === 'PERCENT';
  const generated = (Form.useWatch('codeType', form) ?? voucher?.codeType) === 'GENERATED';

  const show = async (v: VoucherDetail) => {
    qc.setQueryData([VOUCHERS, 'one', v.id], v);
    setVersion(v.rowVersion);
    await afterSave(VOUCHERS);
  };

  const run = async (
    write: () => Promise<{ data: unknown }>,
    done: string,
    after?: (v: VoucherDetail) => void,
  ) => {
    setBusy(true);
    try {
      const v = (await write()).data as VoucherDetail;
      void message.success(done);
      after?.(v);
      await show(v);
    } catch (err) {
      if (isStale(err)) setStale(true);
      else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    const v = await validated<Values>(form);
    if (!v) return;
    const body = toBody({ ...v, codeType: voucher?.codeType ?? v.codeType });
    if (voucher)
      await run(
        () => api.updateVoucher(voucher.id, { ...body, rowVersion: version }),
        'Voucher saved',
        () => unsaved.clear(),
      );
    else
      await run(
        () =>
          api.createVoucher({
            ...body,
            codeType: v.codeType!,
            code: v.codeType === 'SHARED' ? v.code! : null,
            codeCount: v.codeType === 'GENERATED' ? v.codeCount! : null,
            codePrefix: v.codeType === 'GENERATED' ? v.codePrefix || null : null,
          }),
        'Voucher added',
        (created) => {
          unsaved.clear();
          void navigate(`/vouchers/${String(created.id)}`, { replace: true });
        },
      );
  };

  return (
    <RecordShell
      title={voucher?.name ?? 'New voucher'}
      loading={busy}
      loadError={null}
      stale={isBehind ? STALE_MESSAGE : null}
      onReload={() => void reload()}
      onBack={() => void navigate('/vouchers')}
    >
      {state && <Tag color={state.color}>{state.text}</Tag>}
      <Card title="Rules" style={{ marginTop: 16 }}>
        <GuardedForm<Values>
          form={form}
          unsaved={unsaved}
          disabled={busy || !mayWrite}
          initialValues={
            voucher ?? {
              codeType: 'SHARED',
              discountType: 'FLAT',
              cinemaIds: [],
              movieIds: [],
              seatCategoryIds: [],
            }
          }
        >
          <Row gutter={16}>
            <Col {...HALF}>
              <Form.Item name="name" label="Name" rules={required} extra="Only staff see it.">
                <Input maxLength={150} />
              </Form.Item>
            </Col>
            <Col {...HALF}>
              <Form.Item name="discountType" label="Discount">
                <Radio.Group
                  options={[
                    { value: 'FLAT', label: 'Fixed amount' },
                    { value: 'PERCENT', label: 'Percentage' },
                  ]}
                />
              </Form.Item>
            </Col>
            {percent ? (
              <>
                <Col {...HALF}>
                  <Form.Item name="percentBps" label="Percentage off" rules={required}>
                    <PercentInput />
                  </Form.Item>
                </Col>
                <Col {...HALF}>
                  <Form.Item name="maxDiscountPaise" label="At most" extra="Empty = no limit.">
                    <MoneyInput />
                  </Form.Item>
                </Col>
              </>
            ) : (
              <Col {...HALF}>
                <Form.Item
                  name="valuePaise"
                  label="Amount off"
                  rules={required}
                  extra="If the tickets cost less, the rest is lost."
                >
                  <MoneyInput />
                </Form.Item>
              </Col>
            )}
            <Col {...HALF}>
              <Form.Item name="minOrderPaise" label="Tickets for at least" extra="Empty = any amount.">
                <MoneyInput />
              </Form.Item>
            </Col>
            <Col {...HALF}>
              <Form.Item name="validFromUtc" label="Valid from (IST)" rules={[...required, dateTimeRule]}>
                <DateTimeInput timeZone={STAFF_TZ} />
              </Form.Item>
            </Col>
            <Col {...HALF}>
              <Form.Item
                name="validToUtc"
                label="Valid to (IST)"
                rules={[...required, dateTimeRule]}
                extra="The moment the code is used counts, not the show."
              >
                <DateTimeInput timeZone={STAFF_TZ} />
              </Form.Item>
            </Col>
            {!voucher && (
              <Col {...HALF}>
                <Form.Item name="codeType" label="Codes">
                  <Radio.Group
                    options={[
                      { value: 'SHARED', label: 'One code for everybody' },
                      { value: 'GENERATED', label: 'Many codes, one booking each' },
                    ]}
                  />
                </Form.Item>
              </Col>
            )}
            {!voucher && !generated && (
              <Col {...HALF}>
                <Form.Item
                  name="code"
                  label="Code"
                  rules={required}
                  extra="3 to 30 letters, digits and hyphens. Short words are easy to guess."
                >
                  <Input maxLength={30} placeholder="DIWALI50" />
                </Form.Item>
              </Col>
            )}
            {!voucher && generated && (
              <>
                <Col {...HALF}>
                  <CodeCount max={MAX_CODES} />
                </Col>
                <Col {...HALF}>
                  <CodePrefix />
                </Col>
              </>
            )}
            {!generated && (
              <Col {...HALF}>
                <Form.Item
                  name="usesPerCode"
                  label="Bookings in total"
                  extra="Empty = no limit. Needed when the code takes off 100%."
                >
                  <InputNumber min={1} max={1000000} precision={0} style={{ width: '100%' }} />
                </Form.Item>
              </Col>
            )}
            <Col {...HALF}>
              <Form.Item
                name="perCustomerLimit"
                label="Bookings per customer"
                extra="By the mobile number given at payment, which nobody checks. Empty = no limit."
              >
                <InputNumber min={1} max={1000000} precision={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col {...HALF}>
              <FieldItem
                field={{
                  name: 'cinemaIds',
                  label: 'Cinemas',
                  kind: 'refs',
                  ref: refs.cinema,
                  help: 'Empty = every cinema.',
                }}
              />
            </Col>
            <Col {...HALF}>
              <FieldItem
                field={{
                  name: 'movieIds',
                  label: 'Movies',
                  kind: 'refs',
                  ref: refs.movie,
                  help: 'Empty = every movie.',
                }}
              />
            </Col>
            <Col {...HALF}>
              <FieldItem
                field={{
                  name: 'seatCategoryIds',
                  label: 'Seat categories',
                  kind: 'refs',
                  ref: refs.seatCategory,
                  help: 'Only these seats get cheaper. Empty = every seat.',
                }}
              />
            </Col>
          </Row>
        </GuardedForm>
        {mayWrite && (
          <Space>
            <Button type="primary" loading={busy} onClick={() => void save()}>
              Save
            </Button>
            {voucher && (
              <Popconfirm
                title={voucher.isActive ? 'Stop accepting this voucher?' : 'Accept this voucher again?'}
                description={
                  voucher.isActive
                    ? 'Customers who are paying with it right now keep their discount.'
                    : undefined
                }
                onConfirm={() =>
                  run(
                    () =>
                      (voucher.isActive ? api.deactivateVoucher : api.activateVoucher)(voucher.id, {
                        rowVersion: version,
                      }),
                    voucher.isActive ? 'Voucher deactivated' : 'Voucher activated',
                  )
                }
              >
                <Button disabled={busy}>{voucher.isActive ? 'Deactivate' : 'Activate'}</Button>
              </Popconfirm>
            )}
          </Space>
        )}
      </Card>
      {voucher && (
        <>
          <Codes
            voucher={voucher}
            version={version}
            canEdit={canEdit}
            onAdded={show}
            onStale={() => setStale(true)}
          />
          <VoucherUsage id={voucher.id} />
        </>
      )}
    </RecordShell>
  );
}

export function VoucherPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  // A reload starts the form again with what the server has.
  const [generation, setGeneration] = useState(0);
  const isNew = id === 'new';
  const q = useQuery({
    queryKey: [VOUCHERS, 'one', Number(id)],
    enabled: !isNew,
    queryFn: async () => (await api.getVoucher(Number(id))).data as VoucherDetail,
  });
  if (!isNew && !q.data)
    return (
      <RecordShell
        title="Voucher"
        loading={q.isLoading}
        loadError={q.error}
        stale={null}
        onReload={() => void q.refetch()}
        onBack={() => void navigate('/vouchers')}
      >
        {null}
      </RecordShell>
    );
  return (
    <VoucherForm
      key={`${id ?? ''}-${String(generation)}`}
      voucher={isNew ? null : q.data!}
      reload={async () => {
        await q.refetch();
        setGeneration((n) => n + 1);
      }}
    />
  );
}
