// What the chosen film and screen offer: languages, formats, sound and sales channels. Only to keep the
// pickers short; the server checks every choice again.
import { useQuery } from '@tanstack/react-query';
import * as api from '../api/generated/backoffice';
import type {
  MovieClassification,
  MovieSalesChannels,
  SalesChannel,
  ScreenFormats,
  ShowDetail,
} from '../api/generated/backoffice';
import type { Option } from '../masters/fields';
import { listAll } from '../masters/resources';
import type { Row } from '../masters/resources';
import { useGlobalOptions } from '../masters/useGlobalOptions';

export interface Choice {
  /** what may be picked */
  options: Option[];
  /** the name of any row, for a saved value that is no longer offered */
  nameOf: (id: number) => string;
  loading: boolean;
}

function choice(ids: number[], rows: Row[] | undefined, loading: boolean): Choice {
  const names = new Map((rows ?? []).map((r) => [r.id, String(r.name)]));
  const nameOf = (id: number) => names.get(id) ?? `#${String(id)}`;
  return { options: ids.map((id) => ({ value: id, label: nameOf(id) })), nameOf, loading };
}

export function useFilmChoices(movieId: number | undefined, screenId: number | undefined) {
  const film = useQuery({
    queryKey: ['movies', movieId, 'classification'],
    enabled: movieId !== undefined,
    queryFn: async () => (await api.getMovieClassification(movieId!)).data as MovieClassification,
  });
  const screen = useQuery({
    queryKey: ['screens', screenId, 'formats'],
    enabled: screenId !== undefined,
    queryFn: async () => (await api.getScreenFormats(screenId!)).data as ScreenFormats,
  });
  const languages = useGlobalOptions('languages', api.listLanguages);
  const formats = useGlobalOptions('movie-formats', api.listMovieFormats);
  const sounds = useGlobalOptions('sound-formats', api.listSoundFormats);
  const onScreen = screen.data?.movieFormatIds;
  return {
    language: choice(film.data?.languageIds ?? [], languages.data, film.isFetching),
    format: choice(
      (film.data?.movieFormatIds ?? []).filter((id) => !onScreen || onScreen.includes(id)),
      formats.data,
      film.isFetching || screen.isFetching,
    ),
    sound: choice(film.data?.soundFormatIds ?? [], sounds.data, film.isFetching),
    /** true while the format is not known: the server decides */
    maybe3D: (formatId: number | undefined) => formats.data?.find((f) => f.id === formatId)?.is3D !== false,
    error: film.error ?? screen.error ?? languages.error ?? formats.error ?? sounds.error,
  };
}
export type FilmChoices = ReturnType<typeof useFilmChoices>;

export interface ChannelChoice {
  id: number;
  name: string;
  /** may be ticked */
  isAvailable: boolean;
}

export interface Channels {
  /** null = not known yet, or the user may not read them: the server then decides */
  choices: ChannelChoice[] | null;
  /** open while the user hasn't touched the list */
  openByDefault: number[];
  /** why they could not be loaded */
  error: unknown;
}

/**
 * The channels of a show. With its own film the show says so itself; for a new show or another film they
 * come from the film, without the channels that don't sell tickets.
 */
export function useShowChannels(show: ShowDetail | null, movieId: number | undefined): Channels {
  const own = show !== null && show.movieId === movieId;
  const film = useQuery({
    queryKey: ['shows', 'film-channels', movieId],
    enabled: movieId !== undefined && !own,
    retry: false,
    queryFn: async (): Promise<ChannelChoice[]> => {
      const [ofFilm, all] = await Promise.all([
        api.getMovieSalesChannels(movieId!),
        listAll(api.listSalesChannels, { isActive: true }),
      ]);
      const sells = new Set(
        (all as unknown as SalesChannel[])
          .filter((c) => c.allowedModules.includes('TICKETING'))
          .map((c) => c.id),
      );
      return (ofFilm.data as MovieSalesChannels).items
        .filter((c) => sells.has(c.salesChannelId))
        .map((c) => ({ id: c.salesChannelId, name: c.name, isAvailable: c.isAllowed }));
    },
  });
  const wasOpen = new Set((show?.salesChannels ?? []).filter((c) => c.isOpen).map((c) => c.salesChannelId));
  if (own)
    return {
      choices: show.salesChannels.map((c) => ({
        id: c.salesChannelId,
        name: c.name,
        // one that is open may stay open, so a tick taken off by mistake can be put back
        isAvailable: c.isAvailable || c.isOpen,
      })),
      openByDefault: [...wasOpen],
      error: null,
    };
  const choices = film.data ?? null;
  return {
    choices,
    openByDefault: (choices ?? [])
      .filter((c) => c.isAvailable && (show === null || wasOpen.has(c.id)))
      .map((c) => c.id),
    error: film.error,
  };
}
