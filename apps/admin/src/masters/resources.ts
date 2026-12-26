import { createElement } from 'react';
import type { ReactNode } from 'react';
import { SeatCategoryIcon } from './SeatCategoryIcon';
// Every master screen is described here and talks to the server only through the generated
// client (src/api/generated). The list/drawer page (MasterListPage) is the same for all.
import * as api from '../api/generated/backoffice';
import { enumOptions } from '../lib/labels';
import type { FieldDef, FieldGroup, Option, RefSource } from './fields';

type Res = Promise<{ data: unknown; status: number }>;

/** Form values: shaped by the field definitions, checked by the server (400 lands on the field). */
export type Body = Record<string, unknown>;
export interface ListParams {
  page?: number;
  pageSize?: number;
  q?: string;
  isActive?: boolean;
  [k: string]: unknown;
}
export interface Versioned {
  rowVersion: string | null;
}

/** What a master screen needs from the server; built from the generated calls by crud(). */
export interface MasterApi {
  list(params: ListParams): Promise<Page>;
  get(id: number): Promise<Row>;
  create(body: Body): Promise<Row>;
  update(id: number, body: Body & Versioned): Promise<Row>;
  activate(id: number, body: Versioned): Promise<unknown>;
  deactivate(id: number, body: Versioned): Promise<unknown>;
}

/**
 * The one place generated CRUD calls meet untyped form values (A91). The generated functions
 * are checked here (an id-taking call, a body-taking call...), so a wrong pairing fails to
 * compile; screens then call MasterApi without casts.
 */
export function crud<P, C, U, A, D>(c: {
  list: (params: P) => Res;
  get: (id: number) => Res;
  create: (body: C) => Res;
  update: (id: number, body: U) => Res;
  activate: (id: number, body: A) => Res;
  deactivate: (id: number, body: D) => Res;
}): MasterApi {
  return {
    list: async (params) => (await c.list(params as P)).data as Page,
    get: async (id) => (await c.get(id)).data as Row,
    create: async (body) => (await c.create(body as C)).data as Row,
    update: async (id, body) => (await c.update(id, body as U)).data as Row,
    activate: (id, body) => c.activate(id, body as A),
    deactivate: (id, body) => c.deactivate(id, body as D),
  };
}

export interface Row {
  id: number;
  isActive: boolean;
  rowVersion: string | null;
  [k: string]: unknown;
}

export interface Page {
  items: Row[];
  total: number;
  page: number;
  pageSize: number;
}

export interface Column {
  key: string;
  title: string;
  /** render a ref id through this source's labels */
  ref?: RefSource;
  color?: boolean;
  bool?: boolean;
}

export interface DrawerExtra {
  /** what the panel's own save changed, merged into the row; unsaved edits in the form stay */
  onChanged: (changed: Partial<Row>) => void;
  canEdit: boolean;
}

export interface MasterResource {
  key: string;
  title: string;
  /** permission module of its create / edit / activate calls (default Masters) */
  module?: 'Cinemas' | 'Screens' | 'Movies';
  /** singular, for buttons and drawer titles */
  noun: string;
  api: MasterApi;
  columns: Column[];
  groups: FieldGroup[];
  /** list filters (query params) beyond q / isActive */
  filters: FieldDef[];
  /** F10: only staff with access to every cinema may write it; read-only to the rest (cosmetic) */
  tenantWideOnly?: boolean;
  /** the same for creating only: staff limited to some cinemas may edit theirs, not add one (D38) */
  tenantWideCreate?: boolean;
  /** a shared list: platform admins write it, whatever permissions a company role holds (cosmetic) */
  platformOnly?: boolean;
  /** open a full page instead of the drawer (tabbed records) */
  detailPath?: (id: number | 'new') => string;
  /** rows that the server treats as read-only system rows */
  isSystemRow?: (row: Row) => boolean;
  /** what the form of such a row says */
  systemRowNote?: string;
  /** extra panel in the edit drawer of an existing row (e.g. the seat-category icon) */
  drawerExtra?: (row: Row, extra: DrawerExtra) => ReactNode;
}

// ---- reference sources (dropdowns) ------------------------------------------------------------

/** A generated list call; its own params type is inferred, so callers need no cast. */
export type Lister<P> = (params: P) => Promise<{ data: unknown }>;

export { objectKey } from '../lib/objectKey';

/** Labels need every row, not the first page: read up to this many pages of 100 (A7.5). */
export const ALL_PAGES_MAX = 10;

/** Every row of a list call (active and inactive), up to ALL_PAGES_MAX pages. */
export async function listAll<P>(list: Lister<P>, params: ListParams = {}): Promise<Row[]> {
  const rows: Row[] = [];
  for (let page = 1; page <= ALL_PAGES_MAX; page += 1) {
    const res = (await list({ ...params, page, pageSize: 100 } as P)).data as Page;
    rows.push(...(res.items ?? []));
    if (rows.length >= (res.total ?? 0) || !res.items?.length) break;
  }
  return rows;
}

/** A row as an option; an inactive one says so. */
const rowOption = (r: Row, label = String(r.name)): Option => ({
  value: r.id,
  label: r.isActive === false ? `${label} (inactive)` : label,
});

/**
 * Options from a pair of generated calls: `list` gives active rows, searched by q; `get` names a
 * chosen row the list didn't return (inactive, or past the first page).
 */
export function refFrom<P>(
  list: Lister<P>,
  get: (id: number) => Promise<{ data: unknown }>,
  opts: {
    label?: (r: Row) => string;
    dependsOn?: RefSource['dependsOn'];
    /** fixed list filter, e.g. one cinema's screens */
    filter?: ListParams;
  } = {},
): RefSource {
  const { label = (r: Row) => String(r.name), dependsOn, filter: fixed } = opts;
  const marked = (r: Row) => rowOption(r, label(r));
  return {
    dependsOn,
    all: async () => (await listAll(list, fixed)).map(marked),
    get: async (id) => marked((await get(Number(id))).data as Row),
    async load(q, filter) {
      const params: ListParams = {
        pageSize: 100,
        isActive: true,
        ...(q ? { q } : {}),
        ...filter,
        ...fixed,
      };
      const res = await list(params as P);
      return ((res.data as Page).items ?? []).map(marked);
    },
  };
}

const codeAndName = (r: Row) => `${String(r.code)} — ${String(r.name)}`;
const cityOf = (field: string) =>
  refFrom(api.listCities, api.getCity, { dependsOn: { field, param: 'stateId' } });

/**
 * Any city. No `all`: the client's list has about 5,000, so cells and filters name only the ones
 * they show (D103).
 */
const longCityList = (filter: ListParams = {}): RefSource => ({
  ...refFrom(api.listCities, api.getCity, { filter }),
  all: undefined,
  getMany: async (ids) => {
    const { items } = (await api.listCities({ ids: ids.join(','), pageSize: 100 })).data as api.CityPage;
    return items.map((r) => rowOption(r as unknown as Row));
  },
});

/** Sales modules by code: a sales channel stores the codes (D102). */
const activeModules = { isActive: true, isSalesModule: true };
const moduleOption = (r: Row): Option => ({
  value: String(r.code),
  label:
    r.isActive === false
      ? `${String(r.name)} (inactive)`
      : r.isSalesModule === false
        ? `${String(r.name)} (not for sale)`
        : String(r.name),
});
const salesModule: RefSource = {
  all: async () => (await listAll(api.listModules)).map(moduleOption),
  load: async (q) =>
    (await listAll(api.listModules, { ...activeModules, ...(q ? { q } : {}) })).map(moduleOption),
  // Chosen, but no longer offered: the list has no lookup by code.
  get: async (code) =>
    (await listAll(api.listModules)).map(moduleOption).find((o) => o.value === code) ?? {
      value: code,
      label: String(code),
    },
};

export const refs = {
  salesModule,
  businessHours: refFrom(api.listCinemaBusinessHoursList, api.getCinemaBusinessHours),
  state: refFrom(api.listStates, api.getState),
  anyCity: longCityList(),
  /** the inactive ones too: records of a closed city can still be looked for */
  everyCity: longCityList({ isActive: undefined }),
  /** `city` / `regCity` / `commCity` follow the state chosen on the same form */
  city: cityOf('stateId'),
  regCity: cityOf('regStateId'),
  commCity: cityOf('commStateId'),
  currency: refFrom(api.listCurrencies, api.getCurrency, { label: codeAndName }),
  timeZone: refFrom(api.listTimeZones, api.getTimeZone, { label: (r) => String(r.ianaName) }),
  company: refFrom(api.listCompanies, api.getCompany),
  brand: refFrom(api.listBrands, api.getBrand, {
    dependsOn: { field: 'companyId', param: 'companyId' },
  }),
  cinemaType: refFrom(api.listCinemaTypes, api.getCinemaType),
  cinemaTier: refFrom(api.listCinemaTiers, api.getCinemaTier),
  cinemaGrade: refFrom(api.listCinemaGrades, api.getCinemaGrade),
  projectionType: refFrom(api.listProjectionTypes, api.getProjectionType),
  filmIndustry: refFrom(api.listFilmIndustries, api.getFilmIndustry),
  // the same name may exist in two cities (N12): the code tells them apart
  area: refFrom(api.listAreas, api.getArea, { label: codeAndName }),
  cinemaTerritory: refFrom(api.listCinemaTerritories, api.getCinemaTerritory),
  territory: refFrom(api.listTerritories, api.getTerritory),
  cinema: refFrom(api.listCinemas, api.getCinema, { label: codeAndName }),
  censorRating: refFrom(api.listCensorRatings, api.getCensorRating, { label: codeAndName }),
  person: refFrom(api.listPeople, api.getPerson),
  distributor: refFrom(api.listDistributors, api.getDistributor),
  filmTerritory: refFrom(api.listFilmTerritories, api.getFilmTerritory),
  seatCategory: refFrom(api.listSeatCategories, api.getSeatCategory),
  /** online channels only: seat rules are about online sales (the server refuses others) */
  onlineChannel: refFrom(api.listSalesChannels, api.getSalesChannel, {
    filter: { channelType: 'ONLINE' },
  }),
  language: refFrom(api.listLanguages, api.getLanguage),
  movie: refFrom(api.listMovies, api.getMovie, {
    label: (r) => `${String(r.code)} — ${String(r.title)}`,
  }),
};

// ---- simple tenant masters --------------------------------------------------------------------

const nameCode: FieldDef[] = [
  { name: 'name', label: 'Name', kind: 'text', required: true },
  { name: 'code', label: 'Code', kind: 'text', required: true, placeholder: 'UPPER_CASE' },
];
const description: FieldDef = { name: 'description', label: 'Description', kind: 'textarea', span: 24 };
const baseColumns: Column[] = [
  { key: 'code', title: 'Code' },
  { key: 'name', title: 'Name' },
];

/** A company's own list: every cinema shares it, so only tenant-wide staff may change it. */
function simple(
  key: string,
  title: string,
  noun: string,
  calls: MasterResource['api'],
  extra: FieldDef[] = [],
  extraColumns: Column[] = [],
  filters: FieldDef[] = [],
): MasterResource {
  return {
    key,
    title,
    noun,
    api: calls,
    columns: [...baseColumns, ...extraColumns],
    groups: [{ fields: [...nameCode, ...extra, description] }],
    filters,
    tenantWideOnly: true,
  };
}

const cityField: FieldDef = {
  name: 'cityId',
  label: 'City',
  kind: 'ref',
  ref: refs.anyCity,
};
const stateField: FieldDef = { name: 'stateId', label: 'State', kind: 'ref', ref: refs.state };
const channel = (name: string): FieldDef => ({
  name,
  label: 'Type',
  kind: 'select',
  required: true,
  options: enumOptions(api.SalesChannelInputChannelType),
});

export const SIMPLE_MASTERS: MasterResource[] = [
  simple(
    'areas',
    'Areas',
    'Area',
    crud({
      list: api.listAreas,
      get: api.getArea,
      create: api.createArea,
      update: api.updateArea,
      activate: api.activateArea,
      deactivate: api.deactivateArea,
    }),
    [cityField, { name: 'pincode', label: 'Pincode', kind: 'text' }],
    [{ key: 'pincode', title: 'Pincode' }],
    [{ ...cityField, ref: refs.everyCity }],
  ),
  simple(
    'territories',
    'Territories',
    'Territory',
    crud({
      list: api.listTerritories,
      get: api.getTerritory,
      create: api.createTerritory,
      update: api.updateTerritory,
      activate: api.activateTerritory,
      deactivate: api.deactivateTerritory,
    }),
    [stateField],
    [],
    [stateField],
  ),
  simple(
    'cinema-types',
    'Cinema types',
    'Cinema type',
    crud({
      list: api.listCinemaTypes,
      get: api.getCinemaType,
      create: api.createCinemaType,
      update: api.updateCinemaType,
      activate: api.activateCinemaType,
      deactivate: api.deactivateCinemaType,
    }),
    [],
    [{ key: 'description', title: 'Description' }],
  ),
  {
    ...simple(
      'seat-categories',
      'Seat categories',
      'Seat category',
      crud({
        list: api.listSeatCategories,
        get: api.getSeatCategory,
        create: api.createSeatCategory,
        update: api.updateSeatCategory,
        activate: api.activateSeatCategory,
        deactivate: api.deactivateSeatCategory,
      }),
      [
        { name: 'colorHex', label: 'Colour', kind: 'color', required: true },
        { name: 'sortOrder', label: 'Sort order', kind: 'number', min: 0 },
        {
          name: 'showOnline',
          label: 'Show online',
          kind: 'switch',
          defaultValue: true,
          help: 'Offered on the website, app and partner channels',
        },
      ],
      [
        { key: 'colorHex', title: 'Colour', color: true },
        { key: 'sortOrder', title: 'Order' },
        { key: 'showOnline', title: 'Online', bool: true },
      ],
    ),
    drawerExtra: (row, extra) =>
      createElement(SeatCategoryIcon, {
        id: row.id,
        iconSha256: row.iconSha256 as string | null | undefined,
        rowVersion: String(row.rowVersion),
        ...extra,
      }),
  },
  {
    ...simple(
      'sales-channels',
      'Sales channels',
      'Sales channel',
      crud({
        list: api.listSalesChannels,
        get: api.getSalesChannel,
        create: api.createSalesChannel,
        update: api.updateSalesChannel,
        activate: api.activateSalesChannel,
        deactivate: api.deactivateSalesChannel,
      }),
      [
        channel('channelType'),
        {
          name: 'allowedModules',
          label: 'Sells',
          kind: 'refs',
          ref: refs.salesModule,
          defaultValue: [],
          span: 24,
          help: 'What this channel may sell',
        },
      ],
      [
        { key: 'channelType', title: 'Type' },
        { key: 'allowedModules', title: 'Sells', ref: refs.salesModule },
        { key: 'isSystem', title: 'System', bool: true },
      ],
    ),
    isSystemRow: (r) => r.isSystem === true,
    systemRowNote: 'System channel: its name, code and type cannot change.',
  },
];

// ---- company & brand --------------------------------------------------------------------------

/** The PIN box and the state and city it fills (D103). */
const place = (state: FieldDef, city: FieldDef, pincode: string): FieldDef[] => [
  { name: pincode, label: 'Pincode', kind: 'pincode', span: 8, fills: { state, city: city.name } },
  state,
  city,
];

const address = (prefix: 'reg' | 'comm', cityRef: RefSource): FieldDef[] => [
  { name: `${prefix}AddressLine1`, label: 'Address line 1', kind: 'text', span: 24 },
  { name: `${prefix}AddressLine2`, label: 'Address line 2', kind: 'text', span: 24 },
  ...place(
    { name: `${prefix}StateId`, label: 'State', kind: 'ref', ref: refs.state, span: 8 },
    { name: `${prefix}CityId`, label: 'City', kind: 'ref', ref: cityRef, span: 8 },
    `${prefix}Pincode`,
  ),
];

export const COMPANY_GROUPS: FieldGroup[] = [
  {
    title: 'Company',
    fields: [
      { name: 'name', label: 'Legal name', kind: 'text', required: true },
      { name: 'shortName', label: 'Short name', kind: 'text', required: true },
      {
        name: 'companyType',
        label: 'Company type',
        kind: 'select',
        required: true,
        options: enumOptions(api.CompanyInputCompanyType),
      },
      { name: 'incorporatedOn', label: 'Incorporated on', kind: 'date' },
      { name: 'pan', label: 'PAN', kind: 'text', required: true, placeholder: 'AAAAA9999A' },
      { name: 'cin', label: 'CIN / LLPIN', kind: 'text' },
      { name: 'tan', label: 'TAN', kind: 'text' },
      { name: 'fssaiNumber', label: 'FSSAI number', kind: 'text' },
      { name: 'currencyId', label: 'Currency', kind: 'ref', ref: refs.currency },
      { name: 'timeZoneId', label: 'Time zone', kind: 'ref', ref: refs.timeZone },
      { name: 'logoPath', label: 'Logo', kind: 'image', entity: 'company-logo', span: 24 },
    ],
  },
  { title: 'Registered address', fields: address('reg', refs.regCity) },
  {
    title: 'Communication address',
    fields: [
      {
        name: 'commSameAsRegistered',
        label: 'Same as registered',
        kind: 'switch',
        span: 24,
        defaultValue: true,
        help: 'While this is on, saving copies the registered address here. Turn it off to enter another one.',
      },
      ...address('comm', refs.commCity).map((f) => ({ ...f, lockedWhile: 'commSameAsRegistered' })),
    ],
  },
  {
    title: 'Business',
    fields: [
      { name: 'businessGroup', label: 'Business group', kind: 'text' },
      { name: 'industryType', label: 'Industry type', kind: 'text' },
      { name: 'yearEstablished', label: 'Year established', kind: 'number', min: 1800, max: 2100 },
      { name: 'employeeCount', label: 'Employees', kind: 'number', min: 0 },
      { name: 'website', label: 'Website', kind: 'text' },
      { name: 'primaryActivity', label: 'Primary activity', kind: 'text' },
      { name: 'remarks', label: 'Remarks', kind: 'textarea', span: 24 },
    ],
  },
];

export const COMPANIES: MasterResource = {
  key: 'companies',
  title: 'Companies',
  noun: 'Company',
  tenantWideOnly: true,
  api: crud({
    list: api.listCompanies,
    get: api.getCompany,
    create: api.createCompany,
    update: api.updateCompany,
    activate: api.activateCompany,
    deactivate: api.deactivateCompany,
  }),
  columns: [
    { key: 'name', title: 'Name' },
    { key: 'shortName', title: 'Short name' },
    { key: 'pan', title: 'PAN' },
    { key: 'companyType', title: 'Type' },
  ],
  groups: COMPANY_GROUPS,
  filters: [
    { name: 'companyType', label: 'Type', kind: 'select', options: enumOptions(api.CompanyInputCompanyType) },
  ],
  detailPath: (id) => `/masters/companies/${id}`,
};

export const BRANDS: MasterResource = {
  key: 'brands',
  tenantWideOnly: true,
  title: 'Brands',
  noun: 'Brand',
  api: crud({
    list: api.listBrands,
    get: api.getBrand,
    create: api.createBrand,
    update: api.updateBrand,
    activate: api.activateBrand,
    deactivate: api.deactivateBrand,
  }),
  columns: [
    { key: 'code', title: 'Code' },
    { key: 'name', title: 'Name' },
    { key: 'companyId', title: 'Company', ref: refs.company },
    { key: 'primaryColor', title: 'Colour', color: true },
  ],
  groups: [
    {
      fields: [
        { name: 'companyId', label: 'Company', kind: 'ref', ref: refs.company, required: true, span: 24 },
        { name: 'name', label: 'Name', kind: 'text', required: true },
        { name: 'code', label: 'Code', kind: 'text', required: true },
        { name: 'shortName', label: 'Short name', kind: 'text' },
        { name: 'tagLine', label: 'Tag line', kind: 'text' },
        { name: 'logoPath', label: 'Logo', kind: 'image', entity: 'brand', span: 24 },
        { name: 'primaryColor', label: 'Primary colour', kind: 'color', span: 8 },
        { name: 'secondaryColor', label: 'Secondary colour', kind: 'color', span: 8 },
        { name: 'textColor', label: 'Text colour', kind: 'color', span: 8 },
        { name: 'website', label: 'Website', kind: 'text' },
        { name: 'supportEmail', label: 'Support email', kind: 'text' },
        { name: 'supportPhone', label: 'Support phone', kind: 'text' },
        { name: 'remarks', label: 'Remarks', kind: 'textarea', span: 24 },
      ],
    },
  ],
  filters: [{ name: 'companyId', label: 'Company', kind: 'ref', ref: refs.company }],
};

// ---- cinema -----------------------------------------------------------------------------------

export const CINEMA_GROUPS: FieldGroup[] = [
  {
    title: 'Cinema',
    fields: [
      { name: 'name', label: 'Name', kind: 'text', required: true },
      { name: 'code', label: 'Code', kind: 'text', required: true },
      { name: 'displayName', label: 'Display name', kind: 'text' },
      { name: 'erpCode', label: 'ERP code', kind: 'text' },
      {
        name: 'companyId',
        label: 'Company',
        kind: 'ref',
        ref: refs.company,
        required: true,
        tenantWideOnly: true,
      },
      { name: 'brandId', label: 'Brand', kind: 'ref', ref: refs.brand },
      { name: 'cinemaTypeId', label: 'Cinema type', kind: 'ref', ref: refs.cinemaType },
      { name: 'cinemaTierId', label: 'Cinema tier', kind: 'ref', ref: refs.cinemaTier },
      { name: 'cinemaRatingId', label: 'Cinema grade', kind: 'ref', ref: refs.cinemaGrade },
    ],
  },
  {
    title: 'Location',
    fields: [
      ...place(
        {
          name: 'stateId',
          label: 'State',
          kind: 'ref',
          ref: refs.state,
          required: true,
          span: 8,
          tenantWideOnly: true,
        },
        { name: 'cityId', label: 'City', kind: 'ref', ref: refs.city, required: true, span: 8 },
        'pincode',
      ),
      { name: 'addressLine1', label: 'Address line 1', kind: 'text', required: true, span: 24 },
      { name: 'addressLine2', label: 'Address line 2', kind: 'text', span: 24 },
      { name: 'landmark', label: 'Landmark', kind: 'text' },
      { name: 'areaId', label: 'Area', kind: 'ref', ref: refs.area },
      { name: 'regionId', label: 'Cinema territory', kind: 'ref', ref: refs.cinemaTerritory },
      { name: 'territoryId', label: 'Company territory', kind: 'ref', ref: refs.territory },
      { name: 'latitude', label: 'Latitude', kind: 'number', min: -90, max: 90 },
      { name: 'longitude', label: 'Longitude', kind: 'number', min: -180, max: 180 },
    ],
  },
  {
    title: 'Operations & compliance',
    fields: [
      {
        name: 'timeZoneId',
        label: 'Time zone',
        kind: 'ref',
        ref: refs.timeZone,
        required: true,
        tenantWideOnly: true,
      },
      { name: 'currencyId', label: 'Currency', kind: 'ref', ref: refs.currency },
      {
        name: 'businessHoursId',
        label: 'Business hours',
        kind: 'ref',
        ref: refs.businessHours,
        help: 'Empty on a new cinema = your company default; empty on edit keeps the current ones',
        tenantWideOnly: true,
      },
      {
        name: 'showBrokenSeatsOnline',
        label: 'Show broken seats to customers',
        kind: 'switch',
        defaultValue: false,
        help: 'Off: broken seats look like any unavailable seat',
      },
      {
        name: 'defaultTrailerMinutes',
        label: 'Trailers and ads (minutes)',
        kind: 'number',
        min: 0,
        required: true,
        max: 60,
        defaultValue: 0,
        help: 'What a new show starts with; each show can have its own',
      },
      {
        name: 'defaultBookingClosesMinutes',
        label: 'Online booking closes (minutes from the start)',
        kind: 'number',
        min: -1440,
        required: true,
        max: 1440,
        defaultValue: -10,
        help: '-120 = 2 hours before the show starts, 120 = 2 hours after. What a new show starts with',
      },
      {
        name: 'gstinOverride',
        label: 'GSTIN',
        kind: 'gstin',
        tenantWideOnly: true,
        help: 'The seller on the bookings of this cinema',
      },
      { name: 'fssaiNumber', label: 'FSSAI number', kind: 'text' },
      { name: 'fssaiExpiresOn', label: 'FSSAI expires on', kind: 'date' },
      { name: 'phone', label: 'Phone', kind: 'text' },
      { name: 'alternatePhone', label: 'Alternate phone', kind: 'text' },
      { name: 'email', label: 'Email', kind: 'text' },
      { name: 'website', label: 'Website', kind: 'text' },
      { name: 'remarks', label: 'Remarks', kind: 'textarea', span: 24 },
    ],
  },
];

export const CINEMAS: MasterResource = {
  key: 'cinemas',
  title: 'Cinemas',
  noun: 'Cinema',
  module: 'Cinemas',
  api: crud({
    list: api.listCinemas,
    get: api.getCinema,
    create: api.createCinema,
    update: api.updateCinema,
    activate: api.activateCinema,
    deactivate: api.deactivateCinema,
  }),
  columns: [
    { key: 'code', title: 'Code' },
    { key: 'name', title: 'Name' },
    { key: 'cityId', title: 'City', ref: refs.anyCity },
    { key: 'companyId', title: 'Company', ref: refs.company },
  ],
  groups: CINEMA_GROUPS,
  filters: [
    { name: 'companyId', label: 'Company', kind: 'ref', ref: refs.company },
    { name: 'stateId', label: 'State', kind: 'ref', ref: refs.state },
  ],
  tenantWideCreate: true,
  detailPath: (id) => `/cinemas/${id}`,
};

export const SCREENS: MasterResource = {
  key: 'screens',
  title: 'Screens',
  noun: 'Screen',
  module: 'Screens',
  api: crud({
    list: api.listScreens,
    get: api.getScreen,
    create: api.createScreen,
    update: api.updateScreen,
    activate: api.activateScreen,
    deactivate: api.deactivateScreen,
  }),
  columns: [
    { key: 'code', title: 'Code' },
    { key: 'name', title: 'Name' },
    { key: 'cinemaId', title: 'Cinema', ref: refs.cinema },
    { key: 'screenType', title: 'Type' },
    { key: 'capacity', title: 'Seats' },
  ],
  groups: [
    {
      fields: [
        { name: 'cinemaId', label: 'Cinema', kind: 'ref', ref: refs.cinema, required: true },
        {
          name: 'screenType',
          label: 'Screen type',
          kind: 'select',
          required: true,
          options: enumOptions(api.ScreenInputScreenType),
        },
        ...nameCode,
        {
          name: 'cleaningMinutes',
          label: 'Cleaning time (minutes)',
          kind: 'number',
          min: 0,
          max: 120,
          help: 'Gap kept free after each show; empty = 15',
        },
        { name: 'projectionTypeId', label: 'Projection', kind: 'ref', ref: refs.projectionType },
        { name: 'widthMeters', label: 'Screen width (m)', kind: 'number', min: 0 },
        { name: 'heightMeters', label: 'Screen height (m)', kind: 'number', min: 0 },
        description,
      ],
    },
  ],
  filters: [
    { name: 'cinemaId', label: 'Cinema', kind: 'ref', ref: refs.cinema },
    { name: 'screenType', label: 'Type', kind: 'select', options: enumOptions(api.ScreenInputScreenType) },
  ],
  detailPath: (id) => `/screens/${id}`,
};

// ---- movies (module Movies) -------------------------------------------------------------------

export const DISTRIBUTORS: MasterResource = {
  key: 'distributors',
  title: 'Distributors',
  noun: 'Distributor',
  module: 'Movies',
  api: crud({
    list: api.listDistributors,
    get: api.getDistributor,
    create: api.createDistributor,
    update: api.updateDistributor,
    activate: api.activateDistributor,
    deactivate: api.deactivateDistributor,
  }),
  columns: [
    ...baseColumns,
    { key: 'gstin', title: 'GSTIN' },
    { key: 'stateId', title: 'State', ref: refs.state },
  ],
  groups: [
    {
      fields: [
        ...nameCode,
        { name: 'gstin', label: 'GSTIN', kind: 'text' },
        { name: 'stateId', label: 'State', kind: 'ref', ref: refs.state },
        { name: 'contactName', label: 'Contact name', kind: 'text' },
        { name: 'contactEmail', label: 'Contact email', kind: 'text' },
        { name: 'contactPhone', label: 'Contact phone', kind: 'text' },
        { name: 'addressLine', label: 'Address', kind: 'text' },
        { name: 'remarks', label: 'Remarks', kind: 'textarea', span: 24 },
      ],
    },
  ],
  filters: [{ name: 'stateId', label: 'State', kind: 'ref', ref: refs.state }],
};

export const PEOPLE: MasterResource = {
  key: 'people',
  title: 'Cast & crew',
  noun: 'Person',
  module: 'Movies',
  api: crud({
    list: api.listPeople,
    get: api.getPerson,
    create: api.createPerson,
    update: api.updatePerson,
    activate: api.activatePerson,
    deactivate: api.deactivatePerson,
  }),
  columns: baseColumns,
  groups: [
    {
      fields: [
        ...nameCode,
        { name: 'photoPath', label: 'Photo', kind: 'image', entity: 'person', span: 24 },
        { name: 'bio', label: 'Bio', kind: 'textarea', span: 24 },
      ],
    },
  ],
  filters: [],
};

export const MOVIES: MasterResource = {
  key: 'movies',
  title: 'Movies',
  noun: 'Movie',
  module: 'Movies',
  api: crud({
    list: api.listMovies,
    get: api.getMovie,
    create: api.createMovie,
    update: api.updateMovie,
    activate: api.activateMovie,
    deactivate: api.deactivateMovie,
  }),
  columns: [
    { key: 'code', title: 'Code' },
    { key: 'title', title: 'Title' },
    { key: 'releaseDate', title: 'Release' },
    { key: 'durationMinutes', title: 'Minutes' },
    { key: 'censorRatingId', title: 'Censor', ref: refs.censorRating },
    { key: 'filmType', title: 'Film type' },
  ],
  groups: [
    {
      fields: [
        { name: 'title', label: 'Title', kind: 'text', required: true },
        { name: 'code', label: 'Code', kind: 'text', required: true, placeholder: 'UPPER_CASE' },
        { name: 'originalTitle', label: 'Original title', kind: 'text' },
        { name: 'tagLine', label: 'Tag line', kind: 'text' },
        {
          name: 'censorRatingId',
          label: 'Censor rating',
          kind: 'ref',
          ref: refs.censorRating,
          required: true,
        },
        {
          name: 'filmType',
          label: 'Film type',
          kind: 'select',
          required: true,
          options: enumOptions(api.MovieInputFilmType),
          help: 'For information: ticket tax depends on the state, the language and the price, not on this',
        },
        { name: 'filmIndustryId', label: 'Film industry', kind: 'ref', ref: refs.filmIndustry },
        { name: 'releaseDate', label: 'Release date', kind: 'date', required: true, span: 8 },
        {
          name: 'durationMinutes',
          label: 'Running time (minutes)',
          kind: 'number',
          min: 1,
          max: 600,
          required: true,
          span: 8,
        },
        {
          name: 'intervalMinutes',
          label: 'Interval (minutes)',
          kind: 'number',
          min: 0,
          max: 60,
          span: 8,
          help: 'Empty = 15',
        },
        {
          name: 'endCreditMinutes',
          label: 'End credits (minutes)',
          kind: 'number',
          min: 0,
          max: 60,
          span: 8,
        },
        { name: 'displayOrder', label: 'Display order', kind: 'number', min: 0, span: 8 },
        { name: 'synopsis', label: 'Synopsis', kind: 'textarea', span: 24 },
      ],
    },
  ],
  filters: [
    { name: 'censorRatingId', label: 'Censor', kind: 'ref', ref: refs.censorRating },
    { name: 'filmType', label: 'Film type', kind: 'select', options: enumOptions(api.MovieInputFilmType) },
  ],
  detailPath: (id) => `/movies/${id}`,
};

/** The Masters screen's list, in mockup order. */
export const MASTERS_MENU: MasterResource[] = [COMPANIES, BRANDS, ...SIMPLE_MASTERS];

export const allFields = (groups: FieldGroup[]): FieldDef[] => groups.flatMap((g) => g.fields);
