'use strict';
// Enumerations mirrored by CHECK constraints in packages/db/migrations.
// Changing a list here = a migration that changes the CHECK, in the same commit.
// packages/db/tests/migrations-static.test.js fails if the two drift.

const MODULES = Object.freeze({
  Dashboard: 'Dashboard',
  Users: 'Users',
  Roles: 'Roles',
  Masters: 'Masters',
  Cinemas: 'Cinemas',
  Screens: 'Screens',
  Movies: 'Movies',
  Schedules: 'Schedules',
  Pricing: 'Pricing',
  Tax: 'Tax',
  Vouchers: 'Vouchers',
  Bookings: 'Bookings',
  Refunds: 'Refunds',
  Customers: 'Customers',
  Inventory: 'Inventory',
  Purchasing: 'Purchasing',
  Reports: 'Reports',
  Partners: 'Partners',
  Settings: 'Settings',
});

const ACTIONS = Object.freeze({ read: 'read', create: 'create', edit: 'edit', delete: 'delete' });

const TENANT_STATUS = Object.freeze({ ACTIVE: 'ACTIVE', SUSPENDED: 'SUSPENDED' });
const USER_STATUS = Object.freeze({ ACTIVE: 'ACTIVE', INACTIVE: 'INACTIVE' });
const IDEMPOTENCY_STATUS = Object.freeze({ IN_PROGRESS: 'IN_PROGRESS', DONE: 'DONE' });
const EMAIL_OUTBOX_STATUS = Object.freeze({
  PENDING: 'PENDING',
  SENT: 'SENT',
  FAILED: 'FAILED',
  /** Not sent on purpose: the show is over, the kind is switched off, the booking was cancelled meanwhile. */
  SKIPPED: 'SKIPPED',
});
/** Emails to customers about their booking (D143): EmailOutbox.TemplateKey. */
const MESSAGE_KINDS = Object.freeze({
  BOOKING_CONFIRMED: 'BOOKING_CONFIRMED',
  BOOKING_CANCELLED: 'BOOKING_CANCELLED',
  PAYMENT_RETURNED: 'PAYMENT_RETURNED',
});
/** Master.State.StateType: the client's list. */
const STATE_TYPES = Object.freeze({
  STATE: 'STATE',
  UNION_TERRITORY: 'UNION TERRITORY',
  PROVINCE: 'PROVINCE',
  REGION: 'REGION',
  EMIRATE: 'EMIRATE',
  TERRITORY: 'TERRITORY',
  OTHER: 'OTHER',
});
const TIME_FORMATS = Object.freeze({ H12: '12H', H24: '24H' });
const UOM_DIMENSIONS = Object.freeze({ COUNT: 'COUNT', MASS: 'MASS', VOLUME: 'VOLUME' });
const REFRESH_REVOKED_REASONS = Object.freeze({
  ROTATED: 'ROTATED',
  REUSE: 'REUSE',
  LOGOUT: 'LOGOUT',
  PASSWORD_RESET: 'PASSWORD_RESET',
  ADMIN: 'ADMIN',
});

// SalesChannel.ChannelType, and the client's row for each in Master.SalesChannelCategory (D102). The migration
// inserts the two rows with these ids; a foreign key over both columns refuses any other pair.
const CHANNEL_TYPES = Object.freeze({ ONLINE: 'ONLINE', OFFLINE: 'OFFLINE' });
const CHANNEL_CATEGORY_IDS = Object.freeze({ OFFLINE: 1, ONLINE: 2 });
// System.Module codes a sales channel may sell (SalesChannel.AllowedModules).
const SALES_MODULES = Object.freeze({ TICKETING: 'TICKETING', FNB: 'FNB' });
const SELLS_ALL = Object.freeze([SALES_MODULES.TICKETING, SALES_MODULES.FNB]);

// Seeded for every tenant at creation with IsSystem = 1: can't be renamed or deactivated.
const SYSTEM_SALES_CHANNELS = Object.freeze([
  Object.freeze({ code: 'WEB', name: 'Website', channelType: 'ONLINE', modules: SELLS_ALL }),
  Object.freeze({ code: 'APP', name: 'Mobile App', channelType: 'ONLINE', modules: SELLS_ALL }),
  Object.freeze({
    code: 'BOXOFFICEPOS',
    name: 'BoxOfficePOS',
    channelType: 'OFFLINE',
    modules: [SALES_MODULES.TICKETING],
  }),
  Object.freeze({ code: 'BMS', name: 'BookMyShow', channelType: 'ONLINE', modules: SELLS_ALL }),
  Object.freeze({ code: 'DISTRICT', name: 'District', channelType: 'ONLINE', modules: SELLS_ALL }),
]);

// The client's cinema types: every new company starts with them and may change them (D102).
const DEFAULT_CINEMA_TYPES = Object.freeze([
  Object.freeze({
    code: 'DOME',
    name: 'Dome Cinema',
    description: 'Cinema operating within a dome structure.',
  }),
  Object.freeze({
    code: 'DRIVEIN',
    name: 'Drive-In Cinema',
    description: 'Outdoor cinema designed for viewing from vehicles.',
  }),
  Object.freeze({ code: 'MINI', name: 'Miniplex', description: 'Compact cinema format.' }),
  Object.freeze({ code: 'MULTI', name: 'Multiplex', description: 'Cinema with multiple screens.' }),
  Object.freeze({
    code: 'SINGLE',
    name: 'Single Screen',
    description: 'Cinema operating with a single screen.',
  }),
]);

const FILM_TERRITORY_TYPES = Object.freeze({ CIRCUIT: 'CIRCUIT', NATIONAL: 'NATIONAL' });

const PRINCIPAL_TYPES = Object.freeze({
  STAFF: 'staff',
  CUSTOMER: 'customer',
  PARTNER: 'partner',
  // Buying without an account (D113).
  GUEST: 'guest',
  // Anyone on a company's web address: may read what is public there, owns nothing.
  VISITOR: 'visitor',
});

const PLATFORM_ADMIN_ROLE = 'platform_admin';
// System roles that see every cinema of the tenant (no UserCinema rows needed, D38).
const TENANT_WIDE_ROLES = Object.freeze(['tenant_admin', 'accountant', 'report_viewer']);

// System roles created for every tenant (tenancy-and-security.md → Authorization).
// Value: module → actions granted. tenant_admin gets everything.
const ALL = [ACTIONS.read, ACTIONS.create, ACTIONS.edit, ACTIONS.delete];
const RCE = [ACTIONS.read, ACTIONS.create, ACTIONS.edit];
const R = [ACTIONS.read];
const SYSTEM_ROLES = Object.freeze({
  tenant_admin: Object.fromEntries(Object.values(MODULES).map((m) => [m, ALL])),
  cinema_manager: {
    Dashboard: R,
    Users: R,
    Masters: R,
    Cinemas: RCE,
    Screens: ALL,
    Movies: RCE,
    Schedules: ALL,
    Pricing: RCE,
    Tax: R,
    Vouchers: R,
    Bookings: RCE,
    Refunds: RCE,
    Customers: R,
    Inventory: R,
    Reports: R,
  },
  box_office: {
    Dashboard: R,
    Cinemas: R,
    Screens: R,
    Movies: R,
    Schedules: R,
    Pricing: R,
    Vouchers: R,
    Bookings: RCE,
    Customers: R,
  },
  inventory_manager: {
    Dashboard: R,
    Cinemas: R,
    Masters: R,
    Inventory: ALL,
    Purchasing: ALL,
    Reports: R,
  },
  accountant: {
    Dashboard: R,
    Cinemas: R,
    Tax: R,
    Pricing: R,
    Bookings: R,
    Refunds: RCE,
    Purchasing: R,
    Reports: R,
  },
  report_viewer: { Dashboard: R, Reports: R },
});

// TenantSetting keys and their defaults for a new tenant.
const TENANT_SETTING_DEFAULTS = Object.freeze({
  HOLD_TTL_SECONDS: '600',
  MAX_SEATS_PER_BOOKING: '10',
  // Seats that guests from one IP address may hold at once in one show: many phones share an address.
  MAX_HELD_SEATS_PER_ADDRESS: '40',
  BUSINESS_DAY_START_HOUR: '6',
});
// What each may be: a typing mistake must not lock seats for a year. Read with readTenantSetting (tenantSettings.js).
const TENANT_SETTING_LIMITS = Object.freeze({
  HOLD_TTL_SECONDS: Object.freeze({ min: 60, max: 3600 }),
  MAX_SEATS_PER_BOOKING: Object.freeze({ min: 1, max: 50 }),
  MAX_HELD_SEATS_PER_ADDRESS: Object.freeze({ min: 1, max: 1000 }),
  BUSINESS_DAY_START_HOUR: Object.freeze({ min: 0, max: 23 }),
});

const COMPANY_TYPES = Object.freeze({
  PRIVATE_LIMITED: 'PRIVATE_LIMITED',
  PUBLIC_LIMITED: 'PUBLIC_LIMITED',
  LLP: 'LLP',
  PARTNERSHIP: 'PARTNERSHIP',
  PROPRIETORSHIP: 'PROPRIETORSHIP',
  OTHER: 'OTHER',
});
const GST_REGISTRATION_TYPES = Object.freeze({
  REGULAR: 'REGULAR',
  COMPOSITION: 'COMPOSITION',
  SEZ: 'SEZ',
  ISD: 'ISD',
  CASUAL: 'CASUAL',
});
const COMPANY_DOCUMENT_TYPES = Object.freeze({
  INCORPORATION: 'INCORPORATION',
  PAN: 'PAN',
  TAN: 'TAN',
  GST: 'GST',
  FSSAI: 'FSSAI',
  TRADE_LICENSE: 'TRADE_LICENSE',
  BANK: 'BANK',
  PARTNERSHIP_DEED: 'PARTNERSHIP_DEED',
  OTHER: 'OTHER',
});

const UPLOAD_ENTITIES = Object.freeze([
  'tenant-logo',
  'company-logo',
  'brand',
  'cinema',
  'movie-poster',
  'movie-still',
  'person',
  'product',
  'company-document',
  'movie-certificate',
]);

// Screens & seat layout (docs/backoffice.md → Screens & seat layout; CHECKs in migration
// 202612071000-screens-layouts).
const SCREEN_TYPES = Object.freeze({
  STANDARD: 'STANDARD',
  PREMIUM: 'PREMIUM',
  IMAX: 'IMAX',
  FOUR_DX: '4DX',
  SCREENX: 'SCREENX',
  OTHER: 'OTHER',
});
const LAYOUT_STATUS = Object.freeze({ DRAFT: 'DRAFT', PUBLISHED: 'PUBLISHED' });
const SEAT_TYPES = Object.freeze({
  NORMAL: 'NORMAL',
  WHEELCHAIR: 'WHEELCHAIR',
  COMPANION: 'COMPANION',
  COUPLE: 'COUPLE',
});
const SEAT_BLOCK_REASONS = Object.freeze({ BROKEN: 'BROKEN', HOUSE: 'HOUSE', VIP: 'VIP' });
// SeatChannelRule.BlockFor (D83; CHECK in migration 202612221100-seat-channel-house-rules):
// ONLINE = not sold on the web app or partner channels, POS = not sold at the box office / POS.
const SEAT_CHANNEL_BLOCKS = Object.freeze({ ONLINE: 'ONLINE', POS: 'POS' });
// Seat status in SeatStatusHistory (maintenance view; ShowSeat has its own, SEAT_SALE_STATUS).
const SEAT_STATUS = Object.freeze({ AVAILABLE: 'AVAILABLE', BLOCKED: 'BLOCKED' });
const MAX_LAYOUT_SEATS = 1000;

// Shows (docs/backoffice.md → Scheduling; CHECKs in migration 202612301000-shows).
const SHOW_STATUS = Object.freeze({ DRAFT: 'DRAFT', OPEN: 'OPEN', CLOSED: 'CLOSED', CANCELLED: 'CANCELLED' });
// ShowSeat.Status: the sale state only; a block is stored beside it (D90).
const SEAT_SALE_STATUS = Object.freeze({ AVAILABLE: 'AVAILABLE', HELD: 'HELD', BOOKED: 'BOOKED' });
const PRICE_SOURCE = Object.freeze({ MANUAL: 'MANUAL', COPY: 'COPY' });

// Holds and bookings (docs/booking-engine.md; CHECKs in migration 202612301040-booking-tables).
// Who sells: ONLINE = our website and app, BookMyShow, District; POS = the box office.
const SALE_SIDES = Object.freeze({ ONLINE: 'ONLINE', POS: 'POS' });
const PARTNER_TYPES = Object.freeze({ BMS: 'BMS', DISTRICT: 'DISTRICT', POS: 'POS', OTHER: 'OTHER' });
const HOLD_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  CONVERTED: 'CONVERTED',
  RELEASED: 'RELEASED',
  EXPIRED: 'EXPIRED',
});
const BOOKING_STATUS = Object.freeze({ CONFIRMED: 'CONFIRMED', CANCELLED: 'CANCELLED' });

// Payments (docs/payments.md; CHECKs in migration 202612301100-payments).
const GATEWAY_PROVIDERS = Object.freeze({ CASHFREE: 'CASHFREE' });
// A partner and the box office take the money themselves.
const PAYMENT_PROVIDERS = Object.freeze({ ...GATEWAY_PROVIDERS, PARTNER: 'PARTNER', OFFLINE: 'OFFLINE' });
const GATEWAY_ENVIRONMENTS = Object.freeze({ SANDBOX: 'SANDBOX', PRODUCTION: 'PRODUCTION' });
const PAYMENT_STATUS = Object.freeze({
  CREATED: 'CREATED',
  PENDING: 'PENDING',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
  CAPTURED: 'CAPTURED',
});
const PAYMENT_OUTCOMES = Object.freeze({ BOOKED: 'BOOKED', REFUND_DUE: 'REFUND_DUE' });
// Why captured money got no ticket. The first four are the confirm's own (booking-core, NoBookingError).
const REFUND_REASONS = Object.freeze({
  HOLD_ENDED: 'HOLD_ENDED',
  SEATS_LOST: 'SEATS_LOST',
  SHOW_CANCELLED: 'SHOW_CANCELLED',
  SHOW_OVER: 'SHOW_OVER',
  REFUNDED_OUTSIDE: 'REFUNDED_OUTSIDE',
  ALREADY_BOOKED: 'ALREADY_BOOKED',
  AMOUNT_MISMATCH: 'AMOUNT_MISMATCH',
  DUPLICATE_CAPTURE: 'DUPLICATE_CAPTURE',
});
const REFUND_STATUS = Object.freeze({
  PENDING: 'PENDING',
  SENT: 'SENT',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  SETTLED_OUTSIDE: 'SETTLED_OUTSIDE',
});

// Vouchers (docs/backoffice.md → Vouchers; CHECKs in migration 202612301200-vouchers).
// SHARED = one code for everybody; GENERATED = many codes, each good for one booking.
const VOUCHER_CODE_TYPES = Object.freeze({ SHARED: 'SHARED', GENERATED: 'GENERATED' });
const VOUCHER_DISCOUNT_TYPES = Object.freeze({ FLAT: 'FLAT', PERCENT: 'PERCENT' });

// Movies (docs/backoffice.md → Movies; CHECKs in migration 202612081000-movies).
// FilmType picks the LBET rate where a state taxes by film type (tax-engine.md): REGIONAL is
// the spec's "Tamil" (regional-language film), OTHERS is "Bollywood & others".
const FILM_TYPES = Object.freeze({ REGIONAL: 'REGIONAL', HOLLYWOOD: 'HOLLYWOOD', OTHERS: 'OTHERS' });
// Film rebates (scope v2 3.5): the whole tax waived, or a rate of it given back.
const REBATE_BENEFITS = Object.freeze({ TAX_FREE: 'TAX_FREE', TAX_REBATE: 'TAX_REBATE' });
const CREDIT_TYPES = Object.freeze({
  ACTOR: 'ACTOR',
  DIRECTOR: 'DIRECTOR',
  PRODUCER: 'PRODUCER',
  WRITER: 'WRITER',
  MUSIC: 'MUSIC',
  CINEMATOGRAPHER: 'CINEMATOGRAPHER',
  EDITOR: 'EDITOR',
  CREW: 'CREW',
});
const MOVIE_MEDIA_TYPES = Object.freeze({ POSTER: 'POSTER', BANNER: 'BANNER', STILL: 'STILL' });

// Tax policies (docs/tax-engine.md; CHECKs in migration 202612091000-tax-policies).
const TAX_SCOPES = Object.freeze({ INDIA: 'INDIA', STATE: 'STATE' });
const TAX_POLICY_STATUS = Object.freeze({ DRAFT: 'DRAFT', PUBLISHED: 'PUBLISHED' });
// What the admin list shows for a policy: DRAFT, or PUBLISHED split by its effective range.
const TAX_DISPLAY_STATUS = Object.freeze({
  DRAFT: 'DRAFT',
  SCHEDULED: 'SCHEDULED',
  ACTIVE: 'ACTIVE',
  EXPIRED: 'EXPIRED',
});
// A6.12: one IANA zone name rule for tenant defaults and the TimeZone master.
const IANA_ZONE = /^(UTC|[A-Z][A-Za-z_]+(\/[A-Z][A-Za-z0-9_+-]+){1,2})$/;
const TAX_DATE_BASIS = Object.freeze({ SHOW: 'SHOW', SALE: 'SALE' });
const TAX_ROUNDING = Object.freeze({ HALF_UP: 'HALF_UP', HALF_EVEN: 'HALF_EVEN', DOWN: 'DOWN', UP: 'UP' });
const TAX_COMPONENT_TYPES = Object.freeze({ SERVICE_CHARGE: 'SERVICE_CHARGE', TMC: 'TMC', CESS: 'CESS' });
const TAX_AMOUNT_BASIS = Object.freeze({ NET: 'NET', GROSS: 'GROSS' });
const LBET_RATE_MODES = Object.freeze({ FIXED: 'FIXED', BY_FILM_TYPE: 'BY_FILM_TYPE' });
const LBET_METHODS = Object.freeze({ INCLUSIVE: 'INCLUSIVE', EXCLUSIVE: 'EXCLUSIVE' });

module.exports = {
  SCREEN_TYPES,
  LAYOUT_STATUS,
  SEAT_TYPES,
  SEAT_BLOCK_REASONS,
  SEAT_CHANNEL_BLOCKS,
  SEAT_STATUS,
  MAX_LAYOUT_SEATS,
  SHOW_STATUS,
  SEAT_SALE_STATUS,
  PRICE_SOURCE,
  SALE_SIDES,
  PARTNER_TYPES,
  HOLD_STATUS,
  BOOKING_STATUS,
  GATEWAY_PROVIDERS,
  PAYMENT_PROVIDERS,
  GATEWAY_ENVIRONMENTS,
  PAYMENT_STATUS,
  PAYMENT_OUTCOMES,
  REFUND_REASONS,
  REFUND_STATUS,
  VOUCHER_CODE_TYPES,
  VOUCHER_DISCOUNT_TYPES,
  FILM_TYPES,
  REBATE_BENEFITS,
  TAX_SCOPES,
  TAX_POLICY_STATUS,
  TAX_DISPLAY_STATUS,
  IANA_ZONE,
  TAX_DATE_BASIS,
  TAX_ROUNDING,
  TAX_COMPONENT_TYPES,
  TAX_AMOUNT_BASIS,
  LBET_RATE_MODES,
  LBET_METHODS,
  CREDIT_TYPES,
  MOVIE_MEDIA_TYPES,
  MODULES,
  ACTIONS,
  TENANT_STATUS,
  USER_STATUS,
  IDEMPOTENCY_STATUS,
  EMAIL_OUTBOX_STATUS,
  MESSAGE_KINDS,
  UOM_DIMENSIONS,
  STATE_TYPES,
  TIME_FORMATS,
  REFRESH_REVOKED_REASONS,
  CHANNEL_TYPES,
  CHANNEL_CATEGORY_IDS,
  SALES_MODULES,
  DEFAULT_CINEMA_TYPES,
  SYSTEM_SALES_CHANNELS,
  FILM_TERRITORY_TYPES,
  COMPANY_TYPES,
  GST_REGISTRATION_TYPES,
  COMPANY_DOCUMENT_TYPES,
  PRINCIPAL_TYPES,
  PLATFORM_ADMIN_ROLE,
  TENANT_WIDE_ROLES,
  SYSTEM_ROLES,
  TENANT_SETTING_DEFAULTS,
  TENANT_SETTING_LIMITS,
  UPLOAD_ENTITIES,
};
