// The fields of a show inside its form. Only presentation: the server checks every value.
import type { ReactNode } from 'react';
import { Alert, Col, Form, Input, InputNumber, Row, Select, Switch, Typography } from 'antd';
import { describeError } from '../api/errors';
import { DateTimeInput, dateTimeRule } from '../lib/DateTimeInput';
import { FieldItem } from '../masters/fields';
import type { Option } from '../masters/fields';
import { refs } from '../masters/resources';
import { ChannelField } from './ChannelField';
import type { Channels, Choice, FilmChoices } from './filmChoices';
import { PriceFields } from './PriceFields';
import type { PriceProblem } from './showErrors';
import type { PriceRow } from './showForm';
import type { CinemaClock } from './timeline';

const required = (label: string) => [{ required: true, message: `${label} is required` }];

/** A saved value that is no longer offered stays named, so the user sees what must change. */
function ChoiceSelect({
  choice,
  value,
  ...rest
}: {
  choice: Choice;
  id?: string;
  value?: number | null;
  onChange?: (v: number | undefined) => void;
  allowClear?: boolean;
}) {
  const missing = value != null && !choice.options.some((o) => o.value === value);
  const label = missing ? choice.nameOf(value) : '';
  return (
    <Select
      {...rest}
      placeholder="Select"
      loading={choice.loading}
      value={value ?? undefined}
      options={
        missing
          ? [...choice.options, { value, label: choice.loading ? label : `${label} (not offered)` }]
          : choice.options
      }
      notFoundContent="Nothing that this film and screen both offer"
    />
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <Typography.Title level={5} style={{ marginTop: 8 }}>
        {title}
      </Typography.Title>
      {children}
    </section>
  );
}

function Minutes({ name, label, max, extra, must }: MinutesProps) {
  return (
    <Col span={8}>
      <Form.Item name={name} label={label} extra={extra} rules={must ? required(label) : []}>
        <InputNumber min={0} max={max} precision={0} style={{ width: '100%' }} />
      </Form.Item>
    </Col>
  );
}
interface MinutesProps {
  name: string;
  label: string;
  max: number;
  extra?: string;
  must?: boolean;
}

export function ShowFields(p: {
  clock: CinemaClock;
  screens: Option[];
  choices: FilmChoices;
  channels: Channels;
  prices: PriceRow[];
  /** prices and channels can't be changed now; a show on sale still can */
  salesDisabled: boolean;
  pricesReadOnly: boolean;
  priceProblems: PriceProblem[];
  /** the seat categories could not be loaded */
  pricesProblem: string | null;
  /** the show keeps the film it was saved with, and so its copied interval and credits */
  sameFilm: boolean;
}) {
  const dayStart = `${String(p.clock.dayStartHour).padStart(2, '0')}:00`;
  const formatId = Form.useWatch<number | undefined>('movieFormatId');
  const filmsOwn = p.sameFilm ? undefined : "Empty = the film's own";
  return (
    <>
      <Section title="Film and screen">
        <Row gutter={16}>
          <Col span={12}>
            <Form.Item name="screenId" label="Screen" rules={required('Screen')}>
              <Select placeholder="Select" options={p.screens} />
            </Form.Item>
          </Col>
          <Col span={12}>
            <FieldItem
              field={{
                name: 'movieId',
                label: 'Film',
                kind: 'ref',
                ref: refs.movie,
                required: true,
                placeholder: 'Type a title or code',
              }}
            />
          </Col>
          {p.choices.error && (
            <Col span={24}>
              <Alert
                type="warning"
                showIcon
                title={`Could not load what the film and screen offer. ${describeError(p.choices.error)}`}
                style={{ marginBottom: 16 }}
              />
            </Col>
          )}
          <Col span={8}>
            <Form.Item name="languageId" label="Language" rules={required('Language')}>
              <ChoiceSelect choice={p.choices.language} />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="movieFormatId" label="Format" rules={required('Format')}>
              <ChoiceSelect choice={p.choices.format} />
            </Form.Item>
          </Col>
          <Col span={8}>
            <Form.Item name="soundFormatId" label="Sound">
              <ChoiceSelect choice={p.choices.sound} allowClear />
            </Form.Item>
          </Col>
        </Row>
      </Section>
      <Section title="Timing">
        <Row gutter={16}>
          <Col span={12}>
            <Form.Item name="businessDate" label="Business date" rules={required('Business date')}>
              <Input type="date" />
            </Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item
              name="time"
              label="Start time"
              extra={`Cinema clock.${p.clock.dayStartHour > 0 ? ` A time before ${dayStart} is early the next morning.` : ''}`}
              rules={required('Start time')}
            >
              <Input type="time" />
            </Form.Item>
          </Col>
          <Minutes name="trailerMinutes" label="Trailers and ads (minutes)" max={60} must />
          <Minutes
            name="intervalMinutes"
            label="Interval (minutes)"
            max={60}
            extra={filmsOwn}
            must={p.sameFilm}
          />
          <Minutes name="endCreditMinutes" label="End credits (minutes)" max={60} extra={filmsOwn} />
        </Row>
      </Section>
      <Section title="Prices">
        {p.pricesProblem && (
          <Alert type="warning" showIcon title={p.pricesProblem} style={{ marginBottom: 8 }} />
        )}
        <PriceFields
          rows={p.prices}
          disabled={p.salesDisabled || p.pricesReadOnly}
          threeD={p.choices.maybe3D(formatId)}
          problems={p.priceProblems}
        />
        <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
          In rupees. The 3D extra is added to the price, and only a show in a 3D format has one.
          {p.pricesReadOnly && ' You may not change prices.'}
        </Typography.Paragraph>
      </Section>
      <Section title="Sales">
        {p.channels.choices ? (
          <Form.Item name="salesChannels" label="Sales channels">
            <ChannelField channels={p.channels} disabled={p.salesDisabled} />
          </Form.Item>
        ) : p.channels.error ? (
          <Alert
            type="warning"
            showIcon
            title={`Could not load the sales channels. ${describeError(p.channels.error)}`}
            style={{ marginBottom: 16 }}
          />
        ) : (
          <Typography.Paragraph type="secondary">
            A new show opens on every sales channel its film may be sold on. Choose a film to see them.
          </Typography.Paragraph>
        )}
        <Row gutter={16}>
          <Col span={12}>
            <Form.Item
              name="bookingOpensAtUtc"
              label="Booking opens"
              extra="Cinema clock. Empty = as soon as the show is open"
              rules={[dateTimeRule]}
            >
              <DateTimeInput timeZone={p.clock.timeZone} />
            </Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item
              name="bookingClosesMinutes"
              label="Online booking closes (minutes from the start)"
              extra="-120 = 2 hours before, 120 = 2 hours after"
              rules={required('Booking closes')}
            >
              <InputNumber min={-1440} max={1440} precision={0} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
      </Section>
      <Section title="Other">
        <Row gutter={16}>
          <Col span={12}>
            <Form.Item name="isSpecialShow" label="Special show" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item
              name="isPaidPreview"
              label="Paid preview"
              valuePropName="checked"
              extra="May be shown before the release date"
            >
              <Switch />
            </Form.Item>
          </Col>
        </Row>
        <Form.Item name="remarks" label="Remarks" extra="For staff only">
          <Input.TextArea rows={2} maxLength={300} showCount />
        </Form.Item>
      </Section>
    </>
  );
}
