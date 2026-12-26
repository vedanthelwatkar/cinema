// One tax policy version (mockups Tax-Rule-Configuration): a draft is edited as a whole and
// published; a published version is read-only and can be copied as the next draft. What blocks
// publishing (e.g. the GST range with no rate, Q3) comes from the server's `problems` and is
// shown before anyone presses Publish. Every rule is the server's.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  Alert,
  App as AntApp,
  Button,
  Col,
  ConfigProvider,
  Divider,
  Form,
  Input,
  Popconfirm,
  Row,
  Select,
  Space,
  Switch,
  Typography,
} from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import * as api from '../api/generated/backoffice';
import type { TaxPolicyDetail, TaxPolicyDetailProblemsSlabsItem } from '../api/generated/backoffice';
import { ApiError } from '../api/http';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { useCanTenantWide } from '../auth/useCan';
import { GuardedForm } from '../lib/GuardedForm';
import { enumLabel, enumOptions } from '../lib/labels';
import { useUnsaved } from '../lib/unsaved';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { FieldItem } from '../masters/fields';
import { refs } from '../masters/resources';
import { RecordShell } from '../pages/RecordShell';
import { useAfterSave } from '../lib/afterSave';
import { DateTimeInput, dateTimeRule } from '../lib/DateTimeInput';
import { formatMoney } from '../lib/money';
import { MoneyInput } from '../lib/MoneyInput';
import { STAFF_TZ } from '../lib/time';
import { PercentInput } from './inputs';
import { OldTaxNotice } from './OldTaxNotice';
import { PolicyStatus } from './PolicyStatus';
import { validated } from '../lib/forms';

/** Server problem → one line for the user. */
export function describeProblem(p: TaxPolicyDetailProblemsSlabsItem): string {
  switch (p.type) {
    case 'GAP':
      return `No GST rate for ${formatMoney(p.fromPaise)} – ${formatMoney(p.toPaise)}`;
    case 'NO_OPEN_END':
      return `No GST rate from ${formatMoney(p.fromPaise)} upwards (the last slab needs no upper limit)`;
    case 'OVERLAP':
      return `GST slab ${String((p.index ?? 0) + 1)} overlaps another slab`;
    case 'BAD_RANGE':
      return `GST slab ${String((p.index ?? 0) + 1)} ends before it starts`;
    case 'EMPTY':
      return 'Add the GST slabs';
    case 'MISSING_FILM_TYPE_RATE':
      return `LBET rate missing for film type ${enumLabel(p.filmType ?? '')}`;
    case 'NO_FIXED_RATE':
      return 'LBET fixed rate missing';
    case 'NO_RATE_MODE':
      return 'Choose how the LBET rate is determined';
    case 'NO_METHOD':
      return 'Choose the LBET calculation method';
    default:
      return p.type;
  }
}

type Values = Record<string, unknown>;

/** Detail → form values (request shape: LBET rates move under lbet). */
export function toValues(d: TaxPolicyDetail): Values {
  return {
    name: d.name,
    stateId: d.stateId,
    effectiveFromUtc: d.effectiveFromUtc,
    dateBasis: d.dateBasis,
    roundingMode: d.roundingMode,
    description: d.description,
    slabs: d.slabs,
    components: d.components,
    lbet: { ...d.lbet, rates: d.lbetRates },
  };
}

/** Form values → request body: blanks become null; scope decides which sections are sent. */
export function toBody(v: Values, scope: string): Values {
  const lbet = (v.lbet ?? {}) as Values;
  return {
    name: v.name,
    effectiveFromUtc: v.effectiveFromUtc,
    dateBasis: v.dateBasis,
    roundingMode: v.roundingMode,
    description: v.description || null,
    slabs:
      scope === 'INDIA'
        ? ((v.slabs as Values[] | undefined) ?? []).map((s) => ({ ...s, toPaise: s.toPaise ?? null }))
        : [],
    components:
      scope === 'STATE'
        ? ((v.components as Values[] | undefined) ?? []).map((c) => ({
            ...c,
            languageId: c.languageId ?? null,
          }))
        : [],
    lbet:
      scope === 'STATE'
        ? {
            enabled: Boolean(lbet.enabled),
            rateMode: lbet.rateMode ?? null,
            fixedRateBp: lbet.fixedRateBp ?? null,
            method: lbet.method ?? null,
            deductCgst: Boolean(lbet.deductCgst),
            deductSgst: Boolean(lbet.deductSgst),
            deductServiceCharge: Boolean(lbet.deductServiceCharge),
            deductTmc: Boolean(lbet.deductTmc),
            deductCess: Boolean(lbet.deductCess),
            rates: (lbet.rates as Values[] | undefined) ?? [],
          }
        : { enabled: false },
  };
}

export function TaxPolicyPage() {
  const { id: idParam } = useParams();
  const [sp] = useSearchParams();
  const id = idParam && idParam !== 'new' ? Number(idParam) : null;
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const [form] = Form.useForm<Values>();
  const [detail, setDetail] = useState<TaxPolicyDetail | null>(null);
  const [loading, setLoading] = useState(id !== null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<string[]>([]);
  // Unsaved edits: Publish acts on the saved draft, so it waits for Save (A7.4).
  const [dirty, setDirty] = useState(false);
  const scope = detail?.scope ?? (sp.get('scope') === 'STATE' ? 'STATE' : 'INDIA');
  const unsaved = useUnsaved();
  const canEdit = useCanTenantWide('Tax', 'edit');
  const canCreate = useCanTenantWide('Tax', 'create');
  const published = detail !== null && detail.status !== 'DRAFT';
  const readOnly = published || loading || !(id === null ? canCreate : canEdit);

  const afterSave = useAfterSave();
  // An answer that comes after the page moved on to another policy must not fill this one.
  const shownId = useRef(id);
  shownId.current = id;
  useEffect(() => {
    shownId.current = id;
    return () => {
      shownId.current = -1; // the page is closed
    };
  }, [id]);
  const loads = useRef(0);

  const load = useCallback(async () => {
    const mine = ++loads.current;
    // A new id (or "new") starts clean: nothing from the previous policy may linger (A88).
    setDetail(null);
    setLoadError(null);
    setStale(false);
    setBlocked([]);
    setDirty(false);
    unsaved.clear();
    form.resetFields();
    if (id === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const d = (await api.getTaxPolicy(id)).data as TaxPolicyDetail;
      if (mine !== loads.current) return;
      setDetail(d);
      form.setFieldsValue(toValues(d));
      setStale(false);
      setBlocked([]);
    } catch (err) {
      if (mine === loads.current) setLoadError(err);
    } finally {
      if (mine === loads.current) setLoading(false);
    }
  }, [id, form, unsaved]);

  useEffect(() => {
    void load();
  }, [load]);

  /** `leave`: after success, unless the page already shows something else. */
  const run = async (fn: () => Promise<TaxPolicyDetail | null>, done: string, leave?: () => void) => {
    setBusy(true);
    setBlocked([]);
    try {
      const d = await fn();
      void message.success(done);
      void afterSave('tax-policies');
      if (shownId.current !== id) return;
      leave?.();
      if (d) {
        setDetail(d);
        form.setFieldsValue(toValues(d));
        setDirty(false);
        unsaved.clear();
        if (d.id !== id) void navigate(`/tax/policies/${String(d.id)}`, { replace: id === null });
      }
    } catch (err) {
      if (shownId.current !== id) void message.error(describeError(err));
      else if (isStale(err)) setStale(true);
      else if (
        err instanceof ApiError &&
        (err.details as { reason?: string } | undefined)?.reason === 'PUBLISH_BLOCKED'
      ) {
        const pr = (
          err.details as {
            problems?: {
              slabs?: TaxPolicyDetailProblemsSlabsItem[];
              lbet?: TaxPolicyDetailProblemsSlabsItem[];
            };
          }
        ).problems;
        const listed = [...(pr?.slabs ?? []), ...(pr?.lbet ?? [])].map(describeProblem);
        setBlocked(listed.length ? listed : [describeError(err)]);
      } else {
        const rest = placeFieldErrors(form, err);
        if (rest) void message.error(rest);
      }
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!(await validated(form))) return;
    const v = form.getFieldsValue(true) as Values;
    const body = toBody(v, scope);
    await run(async () => {
      if (id === null)
        return (
          await api.createTaxPolicy({
            ...body,
            scope,
            stateId: scope === 'STATE' ? v.stateId : null,
          } as api.CreateTaxPolicyBody)
        ).data as TaxPolicyDetail;
      return (
        await api.updateTaxPolicy(id, { ...body, rowVersion: detail!.rowVersion } as api.UpdateTaxPolicyBody)
      ).data as TaxPolicyDetail;
    }, 'Draft saved');
  };

  const problems =
    detail && detail.status === 'DRAFT' ? [...detail.problems.slabs, ...detail.problems.lbet] : [];

  return (
    <RecordShell
      title={
        id === null
          ? `New ${scope === 'INDIA' ? 'India (GST)' : 'state'} tax policy`
          : `${detail?.name ?? 'Tax policy'} — v${String(detail?.version ?? '')}`
      }
      loading={loading}
      loadError={loadError}
      stale={stale ? STALE_MESSAGE : null}
      onReload={() => void load()}
      onBack={() => void navigate('/tax')}
    >
      <OldTaxNotice />
      {detail && (
        <Space style={{ marginBottom: 12 }}>
          <PolicyStatus status={detail.displayStatus} />
          <span>{detail.scope === 'INDIA' ? 'India (GST)' : 'State'}</span>
        </Space>
      )}
      {problems.length > 0 && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          title="This draft cannot be published yet"
          description={
            <ul style={{ paddingLeft: 18 }}>
              {problems.map((p, i) => (
                <li key={i}>{describeProblem(p)}</li>
              ))}
            </ul>
          }
        />
      )}
      {blocked.length > 0 && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          title="Publish refused"
          description={blocked.join('; ')}
        />
      )}
      <GuardedForm<Values>
        form={form}
        unsaved={unsaved}
        disabled={readOnly || busy}
        onValuesChange={() => setDirty(true)}
        initialValues={{
          dateBasis: 'SHOW',
          roundingMode: 'HALF_UP',
          slabs: [],
          components: [],
          lbet: { enabled: false, rates: [] },
        }}
      >
        <Row gutter={16}>
          <Col span={12}>
            <Form.Item
              name="name"
              label="Policy name"
              rules={[{ required: true, message: 'Policy name is required' }]}
            >
              <Input />
            </Form.Item>
          </Col>
          {scope === 'STATE' && (
            <Col span={12}>
              {/* The server keeps a saved policy's state: only a new policy picks one (A88). */}
              <ConfigProvider componentDisabled={id !== null ? true : undefined}>
                <FieldItem
                  field={{ name: 'stateId', label: 'State', kind: 'ref', ref: refs.state, required: true }}
                />
              </ConfigProvider>
            </Col>
          )}
          <Col span={6}>
            <Form.Item
              name="effectiveFromUtc"
              label="Effective from (IST)"
              rules={[{ required: true, message: 'Required' }, dateTimeRule]}
            >
              <DateTimeInput timeZone={STAFF_TZ} aria-label="Effective from" />
            </Form.Item>
          </Col>
          <Col span={6}>
            <Form.Item name="dateBasis" label="Tax date" extra="Which moment picks this policy (Q5)">
              <Select
                options={[
                  { value: 'SHOW', label: 'Show date' },
                  { value: 'SALE', label: 'Sale date' },
                ]}
              />
            </Form.Item>
          </Col>
          <Col span={6}>
            <Form.Item name="roundingMode" label="Rounding" extra="To the paisa (Q4)">
              <Select options={enumOptions(api.CreateTaxPolicyBodyRoundingMode)} />
            </Form.Item>
          </Col>
          <Col span={24}>
            <Form.Item name="description" label="Description">
              <Input.TextArea rows={2} />
            </Form.Item>
          </Col>
        </Row>

        {scope === 'INDIA' && (
          <>
            <Divider titlePlacement="start">GST slabs (by ticket selling price)</Divider>
            <Form.List name="slabs">
              {(rows, { add, remove }) => (
                <>
                  {rows.map((r) => (
                    <Row key={r.key} gutter={12} align="bottom">
                      <Col span={5}>
                        <Form.Item
                          name={[r.name, 'fromPaise']}
                          label="From"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <MoneyInput aria-label={`Slab ${String(r.name + 1)} from`} />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item name={[r.name, 'toPaise']} label="To (empty = no limit)">
                          <MoneyInput aria-label={`Slab ${String(r.name + 1)} to`} />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item
                          name={[r.name, 'cgstBp']}
                          label="CGST"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <PercentInput aria-label={`Slab ${String(r.name + 1)} CGST`} />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item
                          name={[r.name, 'sgstBp']}
                          label="SGST"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <PercentInput aria-label={`Slab ${String(r.name + 1)} SGST`} />
                        </Form.Item>
                      </Col>
                      <Col flex="none">
                        <Form.Item label=" ">
                          <Button
                            aria-label="Remove slab"
                            icon={<DeleteOutlined />}
                            onClick={() => remove(r.name)}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ))}
                  <Button
                    icon={<PlusOutlined />}
                    onClick={() => add({})}
                    disabled={readOnly || busy}
                    style={{ marginBottom: 16 }}
                  >
                    Add slab
                  </Button>
                </>
              )}
            </Form.List>
          </>
        )}

        {scope === 'STATE' && (
          <>
            <Divider titlePlacement="start">Service charge, TMC, CESS</Divider>
            <Form.List name="components">
              {(rows, { add, remove }) => (
                <>
                  {rows.map((r) => (
                    <Row key={r.key} gutter={12} align="bottom">
                      <Col span={6}>
                        <Form.Item
                          name={[r.name, 'componentType']}
                          label="Component"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <Select options={enumOptions(api.CreateTaxPolicyBodyComponentsItemComponentType)} />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item
                          name={[r.name, 'amountPaise']}
                          label="Amount"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <MoneyInput aria-label={`Component ${String(r.name + 1)} amount`} />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item
                          name={[r.name, 'amountBasis']}
                          label="Entered as"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <Select
                            options={[
                              { value: 'NET', label: 'Net' },
                              { value: 'GROSS', label: 'Gross (GST inclusive)' },
                            ]}
                          />
                        </Form.Item>
                      </Col>
                      <Col span={6}>
                        <FieldItem
                          field={{
                            name: 'languageId',
                            label: 'Language (empty = all)',
                            kind: 'ref',
                            ref: refs.language,
                          }}
                          name={[r.name, 'languageId']}
                        />
                      </Col>
                      <Col flex="none">
                        <Form.Item label=" ">
                          <Button
                            aria-label="Remove component"
                            icon={<DeleteOutlined />}
                            onClick={() => remove(r.name)}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ))}
                  <Button
                    icon={<PlusOutlined />}
                    onClick={() => add({ amountBasis: 'NET' })}
                    disabled={readOnly || busy}
                    style={{ marginBottom: 16 }}
                  >
                    Add component
                  </Button>
                </>
              )}
            </Form.List>

            <Divider titlePlacement="start">LBET (local body entertainment tax)</Divider>
            <Row gutter={16}>
              <Col span={4}>
                <Form.Item name={['lbet', 'enabled']} label="Applies" valuePropName="checked">
                  <Switch aria-label="LBET applies" />
                </Form.Item>
              </Col>
              <Col span={6}>
                <Form.Item name={['lbet', 'rateMode']} label="Rate">
                  <Select
                    allowClear
                    options={[
                      { value: 'FIXED', label: 'Fixed %' },
                      { value: 'BY_FILM_TYPE', label: 'By film type' },
                    ]}
                  />
                </Form.Item>
              </Col>
              <Col span={5}>
                <Form.Item name={['lbet', 'fixedRateBp']} label="Fixed rate">
                  <PercentInput aria-label="LBET fixed rate" />
                </Form.Item>
              </Col>
              <Col span={6}>
                <Form.Item name={['lbet', 'method']} label="Calculation">
                  <Select
                    allowClear
                    options={[
                      { value: 'INCLUSIVE', label: 'Inclusive (base × r / (100 + r))' },
                      { value: 'EXCLUSIVE', label: 'Exclusive (base × r / 100)' },
                    ]}
                  />
                </Form.Item>
              </Col>
            </Row>
            <Space wrap style={{ marginBottom: 12 }}>
              <span>Deduct from the ticket price for the LBET base:</span>
              {(
                [
                  ['deductCgst', 'CGST'],
                  ['deductSgst', 'SGST'],
                  ['deductServiceCharge', 'Service charge'],
                  ['deductTmc', 'TMC'],
                  ['deductCess', 'CESS'],
                ] as const
              ).map(([k, l]) => (
                <Form.Item key={k} name={['lbet', k]} valuePropName="checked" noStyle>
                  <Switch checkedChildren={l} unCheckedChildren={l} aria-label={`Deduct ${l}`} />
                </Form.Item>
              ))}
            </Space>
            <Form.List name={['lbet', 'rates']}>
              {(rows, { add, remove }) => (
                <>
                  {rows.map((r) => (
                    <Row key={r.key} gutter={12} align="bottom">
                      <Col span={6}>
                        <Form.Item
                          name={[r.name, 'filmType']}
                          label="Film type"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <Select options={enumOptions(api.MovieInputFilmType)} />
                        </Form.Item>
                      </Col>
                      <Col span={5}>
                        <Form.Item
                          name={[r.name, 'rateBp']}
                          label="LBET rate"
                          rules={[{ required: true, message: 'Required' }]}
                        >
                          <PercentInput aria-label={`Film type rate ${String(r.name + 1)}`} />
                        </Form.Item>
                      </Col>
                      <Col flex="none">
                        <Form.Item label=" ">
                          <Button
                            aria-label="Remove film type rate"
                            icon={<DeleteOutlined />}
                            onClick={() => remove(r.name)}
                          />
                        </Form.Item>
                      </Col>
                    </Row>
                  ))}
                  <Button
                    icon={<PlusOutlined />}
                    onClick={() => add({})}
                    disabled={readOnly || busy || rows.length >= 3}
                    style={{ marginBottom: 16 }}
                  >
                    Add film type rate
                  </Button>
                </>
              )}
            </Form.List>
          </>
        )}
      </GuardedForm>

      <Space style={{ marginTop: 16 }}>
        {!readOnly && (
          <Button type="primary" loading={busy} onClick={() => void save()}>
            Save draft
          </Button>
        )}
        {canEdit && detail && detail.status === 'DRAFT' && (
          <>
            <Popconfirm
              title="Publish this version?"
              description="It becomes read-only and replaces the current version from its start date."
              onConfirm={() =>
                void run(
                  async () =>
                    (await api.publishTaxPolicy(detail.id, { rowVersion: detail.rowVersion }))
                      .data as TaxPolicyDetail,
                  'Published',
                )
              }
            >
              <Button disabled={busy || dirty}>Publish</Button>
            </Popconfirm>
            <Popconfirm
              title="Discard this draft?"
              onConfirm={() =>
                void run(
                  async () => {
                    await api.discardTaxPolicy(detail.id, { rowVersion: detail.rowVersion });
                    return null;
                  },
                  'Draft discarded',
                  () => {
                    unsaved.clear();
                    void navigate('/tax');
                  },
                )
              }
            >
              <Button danger disabled={busy}>
                Discard
              </Button>
            </Popconfirm>
          </>
        )}
        {dirty && detail && detail.status === 'DRAFT' && (
          <Typography.Text type="secondary">Save the draft before publishing</Typography.Text>
        )}
        {canCreate && published && (
          <Button
            loading={busy}
            onClick={() =>
              void run(
                async () => (await api.copyTaxPolicy(detail.id, {})).data as TaxPolicyDetail,
                'New draft created',
              )
            }
          >
            Copy as new version
          </Button>
        )}
      </Space>
    </RecordShell>
  );
}
