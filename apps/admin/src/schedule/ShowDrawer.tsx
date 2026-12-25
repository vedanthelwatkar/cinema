// Add or change one show: the show, its prices and its channels in one save. The page mounts a new
// drawer for every show it opens.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, App as AntApp, Button, Collapse, Drawer, Form, Space, Spin, Typography } from 'antd';
import type { FormInstance } from 'antd';
import * as api from '../api/generated/backoffice';
import type { Show, ShowDetail } from '../api/generated/backoffice';
import { describeError, isStale, STALE_MESSAGE } from '../api/errors';
import { ApiError } from '../api/http';
import { useCan } from '../auth/useCan';
import { useAfterSave } from '../lib/afterSave';
import { validated } from '../lib/forms';
import { GuardedForm } from '../lib/GuardedForm';
import { placeFieldErrors } from '../lib/placeFieldErrors';
import { mayDiscard, useUnsaved } from '../lib/unsaved';
import { categoryList } from '../screens/useCategories';
import type { Category } from '../screens/useCategories';
import { clockAt, dayLabel } from './dates';
import { useFilmChoices, useShowChannels } from './filmChoices';
import { ShowActions } from './ShowActions';
import type { ShowCall } from './ShowActions';
import { overlapOf, priceProblemsOf, refusalText, statusChanged } from './showErrors';
import type { OverlapShow, PriceProblem } from './showErrors';
import { PriceHistory } from './PriceHistory';
import { filmValues, newShowValues, onVisibleFields, priceRows, showValues, toShowBody } from './showForm';
import type { PriceRow, ShowFormValues } from './showForm';
import { ShowFields } from './ShowFields';
import { ShowNotices } from './ShowNotices';
import { ShowStatusTag } from './status';
import { freeAtUtc } from './timeline';
import type { CinemaClock, ScreenRow } from './timeline';

const STATUS_MESSAGE =
  'The status of this show has changed meanwhile, so this is no longer possible. Reload it to see it as it is.';

/** Brings the first field with an error into view: the form is longer than the screen. */
function showFirstError(form: FormInstance) {
  const field = form.getFieldsError().find((f) => f.errors.length);
  if (field) form.scrollToField(field.name, { block: 'center', focus: true });
}

export interface DrawerTarget {
  id: number | 'new';
  /** for a new show */
  day: string;
  screenId?: number;
}

interface Loaded {
  show: ShowDetail | null;
  /** fixed while the form is open: a price's place in the list is its field name */
  rows: PriceRow[];
  pricesProblem: string | null;
  /** the seat categories, or the text of the error that kept them away */
  categories: Category[] | string;
}

export function ShowDrawer({
  target,
  clock,
  screens,
  onClose,
  onCopy,
}: {
  target: DrawerTarget;
  clock: CinemaClock;
  screens: ScreenRow[];
  onClose: () => void;
  onCopy: (show: Show) => void;
}) {
  const { message } = AntApp.useApp();
  const qc = useQueryClient();
  const afterSave = useAfterSave();
  const unsaved = useUnsaved();
  const [form] = Form.useForm<ShowFormValues>();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [priced, setPriced] = useState<{ title: string; problems: PriceProblem[] } | null>(null);
  const [overlap, setOverlap] = useState<OverlapShow[] | null>(null);
  // The film and screen on the form decide what the other fields offer.
  const [picked, setPicked] = useState<{ movieId?: number; screenId?: number }>({});

  const isNew = target.id === 'new';
  const show = loaded?.show ?? null;
  const mayCreate = useCan('Schedules', 'create');
  const mayEdit = useCan('Schedules', 'edit');
  // First prices need only create (D128); on a saved show every price field is a change.
  const mayChangePrices = useCan('Pricing', 'edit');
  const mayAddPrices = useCan('Pricing', 'create');
  const mayPrice = mayChangePrices || (isNew && mayAddPrices);
  const seesHistory = useCan('Pricing', 'read');
  const isDraft = isNew ? mayCreate : mayEdit && show?.status === 'DRAFT';
  // A show on sale keeps its film, screen and time; its prices and channels may change.
  const onSale = mayEdit && show?.status === 'OPEN';
  const canSave = isDraft || onSale;

  const sameFilm = show !== null && show.movieId === picked.movieId;
  const choices = useFilmChoices(picked.movieId, picked.screenId);
  const channels = useShowChannels(show, picked.movieId);

  /** Puts a show (null = a new one) on the form, as the server has it. */
  const fill = useCallback(
    (fresh: ShowDetail | null, categories: Category[] | string) => {
      const failed = typeof categories === 'string';
      const rows = priceRows(failed ? [] : categories, fresh?.prices ?? []);
      const values = fresh ? showValues(fresh, rows) : newShowValues(target.day, clock, target.screenId);
      form.resetFields();
      form.setFieldsValue(values);
      unsaved.clear();
      setDirty(false);
      setPicked({ movieId: values.movieId, screenId: values.screenId });
      setStale(null);
      setOverlap(null);
      setPriced(null);
      setLoaded({
        show: fresh,
        rows,
        pricesProblem: failed ? `Could not load the seat categories. ${categories}` : null,
        categories,
      });
    },
    [target, clock, form, unsaved],
  );

  const loads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++loads.current;
    setLoaded(null);
    setLoadError(null);
    try {
      const [fresh, categories] = await Promise.all([
        target.id === 'new' ? null : api.getShow(target.id).then((r) => r.data as ShowDetail),
        // without the list the show's own prices can still be shown
        qc.fetchQuery(categoryList).catch((err: unknown) => describeError(err)),
      ]);
      if (mine !== loads.current) return;
      fill(fresh, categories);
    } catch (err) {
      if (mine === loads.current) setLoadError(err);
    }
  }, [target, qc, fill]);
  useEffect(() => {
    void load();
    return () => {
      loads.current += 1;
    };
  }, [load]);

  const askAndClose = () => {
    // a save under way finishes first, so its answer is never lost
    if (saving || !mayDiscard()) return;
    unsaved.clear();
    onClose();
  };

  const onValuesChange = (changed: ShowFormValues) => {
    setDirty(true);
    if ('screenId' in changed) setPicked((p) => ({ ...p, screenId: changed.screenId }));
    if (!('movieId' in changed)) return;
    const movieId = changed.movieId ?? undefined;
    setPicked((p) => ({ ...p, movieId }));
    form.setFieldsValue(filmValues(show, movieId));
  };

  /** A refusal the notices at the top explain; false for any other error. */
  const refused = (err: unknown): boolean => {
    const inTheWay = overlapOf(err);
    const problems = priceProblemsOf(err);
    if (isStale(err)) setStale(STALE_MESSAGE);
    else if (statusChanged(err)) setStale(STATUS_MESSAGE);
    else if (inTheWay) setOverlap(inTheWay);
    else if (problems.length) setPriced({ title: describeError(err), problems });
    else return false;
    return true;
  };

  const save = async () => {
    if (!loaded) return;
    setOverlap(null);
    setPriced(null);
    // on sale only prices and channels are sent, so nothing else is checked
    const values = onSale ? (form.getFieldsValue() as ShowFormValues) : await validated<ShowFormValues>(form);
    if (!values) {
      showFirstError(form);
      return;
    }
    // Untouched channels are left to the server, except when the film of a saved show changes.
    const untouched = values.salesChannels === undefined && (isNew || sameFilm);
    const open = values.salesChannels ?? channels.openByDefault;
    const listed = untouched ? null : channels.choices;
    const body = toShowBody(values, {
      rows: mayPrice ? loaded.rows : null,
      channels: listed?.map((c) => ({ salesChannelId: c.id, isOpen: open.includes(c.id) })),
      sameFilm,
    });
    setSaving(true);
    try {
      if (show && onSale)
        await api.updateShowSales(show.id, {
          rowVersion: show.rowVersion,
          prices: body.prices,
          salesChannels: body.salesChannels,
        });
      else if (show) await api.updateShow(show.id, { ...body, rowVersion: show.rowVersion });
      else await api.createShow(body);
      void message.success('Show saved');
      unsaved.clear();
      onClose();
      await afterSave('shows');
    } catch (err) {
      if (refused(err)) return;
      const rest = placeFieldErrors(form, onVisibleFields(err, listed?.map((c) => c.name) ?? []));
      if (rest) void message.error(rest);
      showFirstError(form);
    } finally {
      setSaving(false);
    }
  };

  /** Open, take off sale, close, cancel: the drawer stays and shows the show as it is now. */
  const run = async (call: ShowCall, done: string, answered?: (err: unknown) => boolean) => {
    if (!loaded || !show) return;
    setPriced(null);
    setSaving(true);
    try {
      const fresh = (await call(show.id, { rowVersion: show.rowVersion })).data as ShowDetail;
      fill(fresh, loaded.categories);
      void message.success(done);
      void afterSave('shows');
    } catch (err) {
      if (!answered?.(err) && !refused(err))
        // a server fault keeps its reference number for support
        void message.error(
          err instanceof ApiError && err.status < 500 ? refusalText(err, clock.timeZone) : describeError(err),
        );
    } finally {
      setSaving(false);
    }
  };

  const offered = screens.filter((s) => s.isActive || s.id === show?.screenId);
  const screenOptions = offered.map((s) => ({ value: s.id, label: s.name }));
  if (show && !offered.some((s) => s.id === show.screenId))
    screenOptions.push({ value: show.screenId, label: show.screenName });

  return (
    <Drawer
      open
      size={760}
      title={isNew ? 'New show' : show ? `${show.movieTitle}, ${show.screenName}` : 'Show'}
      onClose={askAndClose}
      extra={
        <Space>
          <Button onClick={askAndClose} disabled={saving}>
            Back
          </Button>
          {canSave && (
            <Button type="primary" loading={saving} disabled={!loaded} onClick={() => void save()}>
              {onSale ? 'Save prices and channels' : 'Save draft'}
            </Button>
          )}
        </Space>
      }
    >
      {loadError ? (
        <Alert
          type="error"
          showIcon
          title={describeError(loadError)}
          action={<Button onClick={() => void load()}>Try again</Button>}
        />
      ) : !loaded ? (
        <Spin />
      ) : (
        <>
          <ShowNotices
            stale={stale}
            onReload={() => void load()}
            overlap={overlap}
            prices={priced}
            timeZone={clock.timeZone}
          />
          {show && (
            <Space wrap style={{ marginBottom: 16 }}>
              <ShowStatusTag status={show.status} />
              <Typography.Text>
                {dayLabel(show.businessDate)}, {show.time} to {clockAt(show.endsAtUtc, clock.timeZone)},
                screen free at {clockAt(freeAtUtc(show), clock.timeZone)}
              </Typography.Text>
            </Space>
          )}
          {show && (
            <ShowActions show={show} unsaved={dirty} busy={saving} run={run} onCopy={() => onCopy(show)} />
          )}
          {show && show.status !== 'DRAFT' && (
            <Alert
              type="info"
              showIcon
              title={
                show.status === 'OPEN'
                  ? 'On sale: only prices and sales channels can be changed.'
                  : 'Only a draft can be changed.'
              }
              style={{ marginBottom: 16 }}
            />
          )}
          <GuardedForm<ShowFormValues>
            form={form}
            unsaved={unsaved}
            disabled={saving || !isDraft}
            onValuesChange={onValuesChange}
          >
            <ShowFields
              clock={clock}
              screens={screenOptions}
              choices={choices}
              channels={channels}
              prices={loaded.rows}
              salesDisabled={saving || !canSave}
              pricesReadOnly={!mayPrice}
              priceProblems={priced?.problems ?? []}
              pricesProblem={loaded.pricesProblem}
              sameFilm={sameFilm}
            />
          </GuardedForm>
          {show && seesHistory && (
            <Collapse
              items={[
                {
                  key: 'history',
                  label: 'Price history',
                  children: <PriceHistory showId={show.id} rows={loaded.rows} timeZone={clock.timeZone} />,
                },
              ]}
            />
          )}
        </>
      )}
    </Drawer>
  );
}
