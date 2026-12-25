// Shared lists (D100): one copy for every company, edited by platform admins only. Columns and
// groups follow the client's Country / State / City mockups.
import * as api from '../api/generated/backoffice';
import { enumOptions } from '../lib/labels';
import { crud, refFrom, refs } from './resources';
import type { MasterResource } from './resources';
import type { FieldDef, FieldGroup } from './fields';

const country = refFrom(api.listCountries, api.getCountry);
const countryField: FieldDef = {
  name: 'countryId',
  label: 'Country',
  kind: 'ref',
  ref: country,
  required: true,
};
const stateField: FieldDef = {
  name: 'stateId',
  label: 'State',
  kind: 'ref',
  ref: refs.state,
  required: true,
};
const languageField: FieldDef = { name: 'languageId', label: 'Language', kind: 'ref', ref: refs.language };
/** Date and time formats are shown as they are: they are patterns, not words. */
const asIs = (o: Record<string, string>) => Object.values(o).map((v) => ({ value: v, label: v }));

const VALIDITY: FieldGroup = {
  title: 'Validity',
  fields: [
    { name: 'effectiveFrom', label: 'Effective from', kind: 'date' },
    { name: 'effectiveTo', label: 'Effective to', kind: 'date' },
    { name: 'remarks', label: 'Remarks', kind: 'textarea', span: 24 },
  ],
};

/** A list with a name, a code and a description, as in the client's cinema opening masters (D101). */
function named(
  key: string,
  title: string,
  noun: string,
  resourceApi: MasterResource['api'],
  extra: Partial<Pick<MasterResource, 'columns' | 'filters'>> & { fields?: FieldDef[] } = {},
): MasterResource {
  return {
    key,
    title,
    noun,
    platformOnly: true,
    api: resourceApi,
    columns: [
      { key: 'name', title: `${noun} name` },
      { key: 'code', title: 'Code' },
      ...(extra.columns ?? []),
      { key: 'description', title: 'Description' },
    ],
    groups: [
      {
        fields: [
          { name: 'name', label: `${noun} name`, kind: 'text', required: true },
          {
            name: 'code',
            label: 'Code',
            kind: 'text',
            required: true,
            help: 'Capital letters, digits and _',
          },
          ...(extra.fields ?? []),
          { name: 'description', label: 'Description', kind: 'textarea', span: 24 },
        ],
      },
    ],
    filters: extra.filters ?? [],
  };
}
const yesNo = (name: string, label: string): FieldDef => ({
  name,
  label,
  kind: 'switch',
  defaultValue: false,
});

/** The server takes whole hours only: shows are dated by the hour the day starts. */
const WHOLE_HOURS = Array.from({ length: 24 }, (_, h) => {
  const value = `${String(h).padStart(2, '0')}:00`;
  return { value, label: value };
});

export const SHARED_LISTS: MasterResource[] = [
  {
    key: 'countries',
    title: 'Countries',
    noun: 'Country',
    platformOnly: true,
    api: crud({
      list: api.platformListCountries,
      get: api.platformGetCountry,
      create: api.platformCreateCountry,
      update: api.platformUpdateCountry,
      activate: api.platformActivateCountry,
      deactivate: api.platformDeactivateCountry,
    }),
    columns: [
      { key: 'name', title: 'Country name' },
      { key: 'iso2', title: 'ISO code' },
      { key: 'phoneCode', title: 'Phone code' },
    ],
    groups: [
      {
        title: 'Basic details',
        fields: [
          { name: 'name', label: 'Country name', kind: 'text', required: true },
          { name: 'iso2', label: 'ISO code (2 letters)', kind: 'text', required: true, placeholder: 'IN' },
          { name: 'iso3', label: 'ISO code (3 letters)', kind: 'text', required: true, placeholder: 'IND' },
          { name: 'phoneCode', label: 'Phone code', kind: 'text', required: true, placeholder: '+91' },
          { name: 'nationality', label: 'Nationality', kind: 'text' },
        ],
      },
      {
        title: 'Additional info',
        fields: [
          { name: 'currencyId', label: 'Currency', kind: 'ref', ref: refs.currency, required: true },
          { name: 'timeZoneId', label: 'Default time zone', kind: 'ref', ref: refs.timeZone, required: true },
          {
            name: 'dateFormat',
            label: 'Date format',
            kind: 'select',
            options: asIs(api.CountryInputDateFormat),
            required: true,
            defaultValue: 'DD-MM-YYYY',
          },
          {
            name: 'timeFormat',
            label: 'Time format',
            kind: 'select',
            options: asIs(api.CountryInputTimeFormat),
            required: true,
            defaultValue: '24H',
          },
          languageField,
        ],
      },
      VALIDITY,
    ],
    filters: [],
  },
  {
    key: 'states',
    title: 'States',
    noun: 'State',
    platformOnly: true,
    api: crud({
      list: api.platformListStates,
      get: api.platformGetState,
      create: api.platformCreateState,
      update: api.platformUpdateState,
      activate: api.platformActivateState,
      deactivate: api.platformDeactivateState,
    }),
    columns: [
      { key: 'name', title: 'State name' },
      { key: 'code', title: 'State code' },
      { key: 'gstStateCode', title: 'GST code' },
      { key: 'countryId', title: 'Country', ref: country },
    ],
    groups: [
      {
        title: 'Basic details',
        fields: [
          countryField,
          { name: 'name', label: 'State name', kind: 'text', required: true },
          { name: 'code', label: 'State code', kind: 'text', required: true, placeholder: 'MH' },
          {
            name: 'stateType',
            label: 'Type',
            kind: 'select',
            options: enumOptions(api.StateInputStateType),
            required: true,
            defaultValue: 'STATE',
          },
          { name: 'gstStateCode', label: 'GST state code', kind: 'text', placeholder: '27' },
          { name: 'lgdStateCode', label: 'LGD state code', kind: 'number', min: 1 },
        ],
      },
      {
        title: 'State settings',
        fields: [
          { name: 'timeZoneId', label: 'Default time zone', kind: 'ref', ref: refs.timeZone },
          { name: 'currencyId', label: 'Default currency', kind: 'ref', ref: refs.currency },
          { ...languageField, label: 'Default language' },
          { name: 'gstApplicable', label: 'GST applicable', kind: 'switch', defaultValue: true },
          { name: 'allowNewCityCreation', label: 'Allow new cities', kind: 'switch', defaultValue: true },
        ],
      },
      VALIDITY,
    ],
    filters: [{ ...countryField, required: false }],
  },
  {
    key: 'cities',
    title: 'Cities',
    noun: 'City',
    platformOnly: true,
    api: crud({
      list: api.platformListCities,
      get: api.platformGetCity,
      create: api.platformCreateCity,
      update: api.platformUpdateCity,
      activate: api.platformActivateCity,
      deactivate: api.platformDeactivateCity,
    }),
    columns: [
      { key: 'name', title: 'City name' },
      { key: 'stateId', title: 'State', ref: refs.state },
      { key: 'pincode', title: 'Pincode' },
    ],
    groups: [
      {
        title: 'Basic details',
        fields: [
          stateField,
          { name: 'name', label: 'City name', kind: 'text', required: true },
          { name: 'code', label: 'City code', kind: 'text', placeholder: 'MUM' },
          { name: 'pincode', label: 'Pincode', kind: 'text' },
          { name: 'lgdLocalBodyCode', label: 'LGD local body code', kind: 'number', min: 1 },
          { name: 'lgdLocalBodyTypeCode', label: 'LGD local body type', kind: 'number', min: 1 },
          { name: 'census2011Code', label: 'Census 2011 code', kind: 'text' },
        ],
      },
      {
        title: 'City settings',
        fields: [
          { name: 'timeZoneId', label: 'Time zone', kind: 'ref', ref: refs.timeZone },
          { name: 'isMajorCity', label: 'Major city (metro)', kind: 'switch', defaultValue: false },
          { name: 'allowNewCinemaCreation', label: 'Allow new cinemas', kind: 'switch', defaultValue: true },
        ],
      },
      VALIDITY,
    ],
    filters: [{ ...stateField, required: false }],
  },
  {
    key: 'currencies',
    title: 'Currencies',
    noun: 'Currency',
    platformOnly: true,
    api: crud({
      list: api.platformListCurrencies,
      get: api.platformGetCurrency,
      create: api.platformCreateCurrency,
      update: api.platformUpdateCurrency,
      activate: api.platformActivateCurrency,
      deactivate: api.platformDeactivateCurrency,
    }),
    columns: [
      { key: 'code', title: 'Code' },
      { key: 'name', title: 'Currency name' },
      { key: 'symbol', title: 'Symbol' },
    ],
    groups: [
      {
        fields: [
          { name: 'code', label: 'Currency code', kind: 'text', required: true, placeholder: 'INR' },
          { name: 'name', label: 'Currency name', kind: 'text', required: true },
          { name: 'symbol', label: 'Symbol', kind: 'text', required: true },
          {
            name: 'minorUnits',
            label: 'Decimal places',
            kind: 'number',
            required: true,
            min: 0,
            max: 4,
            defaultValue: 2,
          },
        ],
      },
    ],
    filters: [],
  },
  {
    key: 'time-zones',
    title: 'Time zones',
    noun: 'Time zone',
    platformOnly: true,
    api: crud({
      list: api.platformListTimeZones,
      get: api.platformGetTimeZone,
      create: api.platformCreateTimeZone,
      update: api.platformUpdateTimeZone,
      activate: api.platformActivateTimeZone,
      deactivate: api.platformDeactivateTimeZone,
    }),
    columns: [
      { key: 'displayName', title: 'Time zone' },
      { key: 'ianaName', title: 'Zone name' },
      { key: 'abbreviation', title: 'Short name' },
      { key: 'utcOffsetMinutes', title: 'UTC offset (minutes)' },
    ],
    groups: [
      {
        fields: [
          { name: 'displayName', label: 'Time zone', kind: 'text', required: true },
          {
            name: 'ianaName',
            label: 'Zone name',
            kind: 'text',
            required: true,
            placeholder: 'Asia/Kolkata',
            help: 'Cannot change once created',
          },
          { name: 'abbreviation', label: 'Short name', kind: 'text', required: true, placeholder: 'IST' },
          {
            name: 'utcOffsetMinutes',
            label: 'UTC offset (minutes)',
            kind: 'number',
            required: true,
            min: -720,
            max: 840,
          },
          {
            name: 'windowsZoneId',
            label: 'Windows zone name',
            kind: 'text',
            required: true,
            placeholder: 'India Standard Time',
          },
        ],
      },
    ],
    filters: [],
  },
  named(
    'cinema-tiers',
    'Cinema tiers',
    'Cinema tier',
    crud({
      list: api.platformListCinemaTiers,
      get: api.platformGetCinemaTier,
      create: api.platformCreateCinemaTier,
      update: api.platformUpdateCinemaTier,
      activate: api.platformActivateCinemaTier,
      deactivate: api.platformDeactivateCinemaTier,
    }),
  ),
  named(
    'cinema-grades',
    'Cinema grades',
    'Cinema grade',
    crud({
      list: api.platformListCinemaGrades,
      get: api.platformGetCinemaGrade,
      create: api.platformCreateCinemaGrade,
      update: api.platformUpdateCinemaGrade,
      activate: api.platformActivateCinemaGrade,
      deactivate: api.platformDeactivateCinemaGrade,
    }),
    {
      columns: [{ key: 'displayOrder', title: 'Order' }],
      fields: [
        {
          name: 'displayOrder',
          label: 'Order',
          kind: 'number',
          required: true,
          min: 1,
          help: 'Each grade has its own',
        },
      ],
    },
  ),
  named(
    'cinema-territories',
    'Cinema territories',
    'Cinema territory',
    crud({
      list: api.platformListCinemaTerritories,
      get: api.platformGetCinemaTerritory,
      create: api.platformCreateCinemaTerritory,
      update: api.platformUpdateCinemaTerritory,
      activate: api.platformActivateCinemaTerritory,
      deactivate: api.platformDeactivateCinemaTerritory,
    }),
  ),
  named(
    'film-territories',
    'Film territories',
    'Film territory',
    crud({
      list: api.platformListFilmTerritories,
      get: api.platformGetFilmTerritory,
      create: api.platformCreateFilmTerritory,
      update: api.platformUpdateFilmTerritory,
      activate: api.platformActivateFilmTerritory,
      deactivate: api.platformDeactivateFilmTerritory,
    }),
    {
      columns: [{ key: 'territoryType', title: 'Type' }],
      fields: [
        {
          name: 'territoryType',
          label: 'Type',
          kind: 'select',
          options: enumOptions(api.FilmTerritoryInputTerritoryType),
          required: true,
          defaultValue: 'CIRCUIT',
        },
      ],
    },
  ),
  named(
    'payment-modes',
    'Payment modes',
    'Payment mode',
    crud({
      list: api.platformListPaymentModes,
      get: api.platformGetPaymentMode,
      create: api.platformCreatePaymentMode,
      update: api.platformUpdatePaymentMode,
      activate: api.platformActivatePaymentMode,
      deactivate: api.platformDeactivatePaymentMode,
    }),
    {
      columns: [
        { key: 'allowOnline', title: 'Online', bool: true },
        { key: 'allowOffline', title: 'Offline', bool: true },
      ],
      fields: [
        yesNo('allowOnline', 'Allowed online'),
        yesNo('allowOffline', 'Allowed offline'),
        yesNo('requiresReferenceNumber', 'Needs a reference number'),
        yesNo('requiresGateway', 'Needs a payment gateway'),
      ],
    },
  ),
  named(
    'business-hours',
    'Business hours',
    'Business hours',
    crud({
      list: api.platformListCinemaBusinessHoursList,
      get: api.platformGetCinemaBusinessHours,
      create: api.platformCreateCinemaBusinessHours,
      update: api.platformUpdateCinemaBusinessHours,
      activate: api.platformActivateCinemaBusinessHours,
      deactivate: api.platformDeactivateCinemaBusinessHours,
    }),
    {
      columns: [
        { key: 'startTime', title: 'Day starts at' },
        { key: 'defaultIntervalMinutes', title: 'Interval (minutes)' },
      ],
      fields: [
        {
          name: 'startTime',
          label: 'Business day starts at',
          kind: 'select',
          options: WHOLE_HOURS,
          required: true,
          help: 'Cannot change while a cinema uses these hours',
        },
        {
          name: 'defaultIntervalMinutes',
          label: 'Default interval (minutes)',
          kind: 'number',
          required: true,
          min: 1,
          max: 1440,
          defaultValue: 15,
        },
      ],
    },
  ),
  named(
    'modules',
    'Modules',
    'Module',
    crud({
      list: api.platformListModules,
      get: api.platformGetModule,
      create: api.platformCreateModule,
      update: api.platformUpdateModule,
      activate: api.platformActivateModule,
      deactivate: api.platformDeactivateModule,
    }),
    {
      columns: [
        { key: 'displayOrder', title: 'Order' },
        { key: 'isSalesModule', title: 'Sales', bool: true },
      ],
      fields: [
        { name: 'displayOrder', label: 'Order', kind: 'number', min: 1, required: true },
        yesNo('isSalesModule', 'Sales channels can sell it'),
      ],
    },
  ),
];
