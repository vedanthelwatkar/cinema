// Movie record (mockups Film-Master, Detail-creations-required-for-Movie-Creation): details plus
// one tab per sub-resource, each saved as a whole with the movie's rowVersion (shared with the
// main form and the other tabs). Every rule is the server's; 400 details land on the fields.
import { useCallback, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { App as AntApp, Button, Form, Input, Select, Switch, Table, Tabs } from 'antd';
import * as api from '../api/generated/backoffice';
import type {
  MovieCinemaIntervalsItemsItem,
  MovieClassification,
  MovieCreditsItemsItem,
  MovieMedia,
  MovieSalesChannels,
  MovieSalesChannelsItemsItem,
} from '../api/generated/backoffice';
import { describeError } from '../api/errors';
import { FieldsGrid, ImageField } from '../masters/fields';
import type { FieldDef } from '../masters/fields';
import { listAll, MOVIES, refs } from '../masters/resources';
import { TabListEditor } from '../masters/TabListEditor';
import type { TabData } from '../masters/TabListEditor';
import { useRecord } from '../masters/useRecord';
import { RecordShell } from '../pages/RecordShell';
import { MovieTabForm } from './MovieTabForm';
import { CertificateTab } from './CertificateTab';
import { RebatesTab } from './RebatesTab';
import { DISTRIBUTOR_FIELDS, fromDistributorRows, toDistributorItems } from './distributorShares';

const label = (v: string) =>
  v
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/^\w/, (c) => c.toUpperCase());

export const CREDIT_FIELDS: FieldDef[] = [
  { name: 'personId', label: 'Person', kind: 'ref', ref: refs.person, required: true, span: 7 },
  {
    name: 'creditType',
    label: 'Role',
    kind: 'select',
    required: true,
    options: Object.values(api.ReplaceMovieCreditsBodyItemsItemCreditType).map((v) => ({
      value: v,
      label: label(v),
    })),
    span: 5,
  },
  { name: 'characterName', label: 'Character (actors)', kind: 'text', span: 6 },
  { name: 'sortOrder', label: 'Order', kind: 'number', min: 0, span: 3 },
];

export const INTERVAL_FIELDS: FieldDef[] = [
  { name: 'cinemaId', label: 'Cinema', kind: 'ref', ref: refs.cinema, required: true, span: 10 },
  {
    name: 'intervalMinutes',
    label: 'Interval (minutes)',
    kind: 'number',
    min: 0,
    max: 60,
    required: true,
    span: 6,
  },
];

/** Active rows of a global master, plus any inactive ones already selected. */
function useGlobalOptions(key: string, list: (p: { pageSize: number }) => Promise<{ data: unknown }>) {
  return useQuery({
    queryKey: [key, 'all'],
    staleTime: 60_000,
    // every page: small global lists, and inactive rows are needed to label old choices (A7.5)
    queryFn: () => listAll(list),
  });
}

function ClassificationTab({ id, rowVersion, onSaved }: TabProps) {
  const sources = {
    languageIds: useGlobalOptions('languages', api.listLanguages),
    genreIds: useGlobalOptions('genres', api.listGenres),
    movieFormatIds: useGlobalOptions('movie-formats', api.listMovieFormats),
    soundFormatIds: useGlobalOptions('sound-formats', api.listSoundFormats),
  };
  const names: Record<keyof typeof sources, string> = {
    languageIds: 'Languages (first = primary)',
    genreIds: 'Genres',
    movieFormatIds: 'Formats (2D, 3D, IMAX…)',
    soundFormatIds: 'Sound formats',
  };
  const load = useCallback(
    async () => (await api.getMovieClassification(id)).data as MovieClassification,
    [id],
  );
  return (
    <MovieTabForm<Omit<MovieClassification, 'rowVersion'>>
      load={load}
      save={async (v, rv) =>
        (await api.replaceMovieClassification(id, { ...v, rowVersion: rv })).data as MovieClassification
      }
      rowVersion={rowVersion}
      onSaved={onSaved}
    >
      {(form) =>
        (Object.keys(sources) as (keyof typeof sources)[]).map((k) => {
          const chosen = (form.getFieldValue(k) as number[] | undefined) ?? [];
          return (
            <Form.Item key={k} name={k} label={names[k]} style={{ maxWidth: 640 }}>
              <Select
                mode="multiple"
                aria-label={names[k]}
                loading={sources[k].isLoading}
                options={(sources[k].data ?? [])
                  .filter((r) => r.isActive || chosen.includes(r.id))
                  .map((r) => ({
                    value: r.id,
                    label: r.isActive ? String(r.name) : `${String(r.name)} (inactive)`,
                  }))}
              />
            </Form.Item>
          );
        })
      }
    </MovieTabForm>
  );
}

interface MediaForm {
  trailerUrl?: string | null;
  poster?: string | null;
  banner?: string | null;
  stills?: (string | null)[];
}

function MediaTab({ id, rowVersion, onSaved }: TabProps) {
  const toForm = (m: MovieMedia): MediaForm & { rowVersion: string } => ({
    rowVersion: m.rowVersion,
    trailerUrl: m.trailerUrl ?? undefined,
    poster: m.items.find((i) => i.mediaType === 'POSTER')?.filePath ?? null,
    banner: m.items.find((i) => i.mediaType === 'BANNER')?.filePath ?? null,
    stills: m.items.filter((i) => i.mediaType === 'STILL').map((i) => i.filePath),
  });
  const load = useCallback(async () => toForm((await api.getMovieMedia(id)).data as MovieMedia), [id]);
  return (
    <MovieTabForm<MediaForm>
      load={load}
      save={async (v, rv) => {
        const items: api.ReplaceMovieMediaBodyItemsItem[] = [];
        if (v.poster) items.push({ mediaType: 'POSTER', filePath: v.poster, sortOrder: 0 });
        if (v.banner) items.push({ mediaType: 'BANNER', filePath: v.banner, sortOrder: 0 });
        (v.stills ?? []).forEach((p, i) => {
          if (p) items.push({ mediaType: 'STILL', filePath: p, sortOrder: i });
        });
        const body = { rowVersion: rv, trailerUrl: v.trailerUrl || null, items };
        return toForm((await api.replaceMovieMedia(id, body)).data as MovieMedia);
      }}
      rowVersion={rowVersion}
      onSaved={onSaved}
    >
      {() => (
        <>
          <Form.Item name="trailerUrl" label="Trailer URL (YouTube or Vimeo)" style={{ maxWidth: 640 }}>
            <Input placeholder="https://" />
          </Form.Item>
          <Form.Item name="poster" label="Poster">
            <ImageField entity="movie-poster" />
          </Form.Item>
          <Form.Item name="banner" label="Banner">
            <ImageField entity="movie-poster" />
          </Form.Item>
          <Form.List name="stills">
            {(rows, { add, remove }) => (
              <Form.Item label="Gallery stills (up to 20)">
                {rows.map((r) => (
                  <div key={r.key} style={{ display: 'flex', gap: 8, alignItems: 'start', marginBottom: 8 }}>
                    <Form.Item name={r.name} noStyle>
                      <ImageField entity="movie-still" />
                    </Form.Item>
                    <Button onClick={() => remove(r.name)}>Drop</Button>
                  </div>
                ))}
                <Button disabled={rows.length >= 20} onClick={() => add(null)}>
                  Add still
                </Button>
              </Form.Item>
            )}
          </Form.List>
        </>
      )}
    </MovieTabForm>
  );
}

function SalesChannelsTab({ id, rowVersion, onSaved }: TabProps) {
  const load = useCallback(
    async () => (await api.getMovieSalesChannels(id)).data as MovieSalesChannels,
    [id],
  );
  return (
    <MovieTabForm<Omit<MovieSalesChannels, 'rowVersion'>>
      load={load}
      save={async (v, rv) =>
        (
          await api.replaceMovieSalesChannels(id, {
            rowVersion: rv,
            items: v.items.map((c) => ({ salesChannelId: c.salesChannelId, isAllowed: c.isAllowed })),
          })
        ).data as MovieSalesChannels
      }
      rowVersion={rowVersion}
      onSaved={onSaved}
    >
      {(form) => (
        <Form.List name="items">
          {(rows) => (
            <Table<{ key: number; name: number }>
              size="small"
              pagination={false}
              rowKey="key"
              dataSource={rows.map((r) => ({ key: r.key, name: r.name }))}
              style={{ maxWidth: 640, marginBottom: 16 }}
              columns={[
                {
                  title: 'Channel',
                  render: (_, r) => {
                    const c = form.getFieldValue(['items', r.name]) as MovieSalesChannelsItemsItem;
                    return `${c.name} (${c.channelType.toLowerCase()})`;
                  },
                },
                {
                  title: 'Allowed',
                  render: (_, r) => (
                    <Form.Item name={[r.name, 'isAllowed']} valuePropName="checked" noStyle>
                      <Switch aria-label={`Allowed ${String(r.name)}`} />
                    </Form.Item>
                  ),
                },
              ]}
            />
          )}
        </Form.List>
      )}
    </MovieTabForm>
  );
}

interface TabProps {
  id: number;
  rowVersion: string;
  onSaved: (rowVersion: string) => void;
}

export function MoviePage() {
  const { id: idParam } = useParams();
  const id = idParam && idParam !== 'new' ? Number(idParam) : null;
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const [form] = Form.useForm();
  const rec = useRecord(MOVIES, id, form);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const row = rec.row;
  // Stable loaders: a tab reloads when its load changes (A7.1).
  const movieId = id ?? 0;
  const loadCredits = useCallback(
    async () => (await api.getMovieCredits(movieId)).data as TabData<MovieCreditsItemsItem>,
    [movieId],
  );
  const loadDistributors = useCallback(
    async () => fromDistributorRows((await api.getMovieDistributors(movieId)).data as api.MovieDistributors),
    [movieId],
  );
  const loadIntervals = useCallback(
    async () => (await api.getMovieCinemaIntervals(movieId)).data as TabData<MovieCinemaIntervalsItemsItem>,
    [movieId],
  );

  const save = async () => {
    setSaving(true);
    const out = await rec.save().finally(() => setSaving(false));
    setStale(out.stale);
    if (out.ok) {
      void message.success('Movie saved');
      if (id === null && out.row) void navigate(`/movies/${out.row.id}`, { replace: true });
    } else if (out.error) void message.error(describeError(out.error));
  };

  const main = (
    <Form form={form} layout="vertical">
      <FieldsGrid groups={MOVIES.groups} />
      <Button type="primary" loading={saving} onClick={() => void save()}>
        Save
      </Button>
    </Form>
  );

  const tabs = [{ key: 'main', label: 'Details', children: main }];
  if (id !== null && row) {
    const shared = { id, rowVersion: row.rowVersion ?? '', onSaved: rec.bumpRowVersion };
    tabs.push(
      { key: 'classification', label: 'Languages & formats', children: <ClassificationTab {...shared} /> },
      {
        key: 'credits',
        label: 'Cast & crew',
        children: (
          <TabListEditor<MovieCreditsItemsItem>
            load={loadCredits}
            save={async (body) =>
              (await api.replaceMovieCredits(id, body as api.ReplaceMovieCreditsBody))
                .data as TabData<MovieCreditsItemsItem>
            }
            {...shared}
            fields={CREDIT_FIELDS}
            newItem={() => ({ creditType: 'ACTOR', sortOrder: 0 })}
            max={200}
            addLabel="Add person"
          />
        ),
      },
      {
        key: 'distributors',
        label: 'Distributors & share',
        children: (
          <TabListEditor<api.ReplaceMovieDistributorsBodyItemsItem>
            load={loadDistributors}
            save={async (body) =>
              fromDistributorRows(
                (await api.replaceMovieDistributors(id, body)).data as api.MovieDistributors,
              )
            }
            {...shared}
            fields={DISTRIBUTOR_FIELDS}
            toItems={toDistributorItems}
            newItem={() => ({})}
            max={50}
            addLabel="Add period"
          />
        ),
      },
      { key: 'media', label: 'Media', children: <MediaTab {...shared} /> },
      { key: 'certificate', label: 'Censor certificate', children: <CertificateTab {...shared} /> },
      { key: 'rebates', label: 'Rebates', children: <RebatesTab {...shared} /> },
      { key: 'channels', label: 'Sales channels', children: <SalesChannelsTab {...shared} /> },
      {
        key: 'intervals',
        label: 'Cinema intervals',
        children: (
          <TabListEditor<MovieCinemaIntervalsItemsItem>
            load={loadIntervals}
            save={async (body) =>
              (await api.replaceMovieCinemaIntervals(id, body as api.ReplaceMovieCinemaIntervalsBody))
                .data as TabData<MovieCinemaIntervalsItemsItem>
            }
            {...shared}
            fields={INTERVAL_FIELDS}
            newItem={() => ({ intervalMinutes: 15 })}
            max={500}
            addLabel="Add cinema"
          />
        ),
      },
    );
  }

  return (
    <RecordShell
      title={id === null ? 'New movie' : String(row?.title ?? 'Movie')}
      isActive={row?.isActive}
      loading={rec.loading}
      loadError={rec.loadError}
      stale={stale}
      onReload={() => {
        setStale(false);
        void rec.load();
      }}
      onBack={() => void navigate('/movies')}
    >
      <Tabs items={tabs} destroyOnHidden />
    </RecordShell>
  );
}
