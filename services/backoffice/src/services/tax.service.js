'use strict';
const tenantWide = require('./tenantWide');
// Tax policies, show tax rules and the simulator (docs/tax-engine.md). Policies are versions of
// a scope (INDIA, or STATE + StateId): one DRAFT at a time per scope (filtered unique index),
// edited as a whole with its RowVersion; PUBLISHED is immutable. Publishing refuses while the GST
// slabs leave a gap (Q3: the rate is never guessed) or LBET is incomplete, locks and closes the
// previous version at the new one's EffectiveFrom (two publishes of a scope serialise on that
// lock), then compare-and-sets the draft: one open-ended published version per scope (A36). Show tax rules are append-only per cinema. The calculator is
// @cbp/tax; this module only loads data and maps errors.
const {
  withTransaction,
  withTenant,
  getModels,
  Op,
  LOCK,
  cinemaScope,
  inCinemaScope,
  UniqueConstraintError,
  withDeadlockRetry,
} = require('@cbp/db');
const {
  invalid,
  staleWrite,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  UnprocessableError,
  CODES,
} = require('@cbp/common/errors');
const { holds } = require('@cbp/common/auth/middleware');
const { isoOrNull } = require('@cbp/common/time');
const { audit } = require('@cbp/common/audit');
const { toFindOptions, pageResult } = require('@cbp/common/pagination');
const {
  MODULES,
  ACTIONS,
  TAX_SCOPES,
  TAX_POLICY_STATUS,
  TAX_DISPLAY_STATUS,
  LBET_RATE_MODES,
} = require('@cbp/common/constants');
const tax = require('@cbp/tax');

const m = () => getModels();
const num = (v) => (v === null || v === undefined ? null : Number(v));
const rv = (row) => (row.RowVersion ? Buffer.from(row.RowVersion).toString('base64') : null);
/**
 * A unique-index refusal on policy writes, mapped by constraint name (A37, A4.24): the draft
 * index means the scope has a draft; a version collision means another publish/create won the
 * race (reload); a child row repeats a key Joi should have refused (409 DUPLICATE on that list).
 */
const POLICY_CHILD_UNIQUE = {
  UQ_TaxPolicyGstSlab_TenantId_TaxPolicyId_FromPaise: 'slabs',
  UQ_TaxPolicyComponent_TenantId_TaxPolicyId_Type_LanguageId: 'components',
  UQ_TaxPolicyLbetRate_TenantId_TaxPolicyId_FilmType: 'lbet.rates',
};
function policyUniqueError(err) {
  const text = String((err.parent && err.parent.message) || err.message || '');
  if (text.includes('UQ_TaxPolicy_TenantId_Scope_StateId_Draft'))
    return new ConflictError(CODES.CONFLICT, 'This scope already has a draft. Edit or discard it first.', {
      reason: 'DRAFT_EXISTS',
    });
  const child = Object.keys(POLICY_CHILD_UNIQUE).find((n) => text.includes(n));
  if (child) {
    const field = POLICY_CHILD_UNIQUE[child];
    return new ConflictError(CODES.DUPLICATE, `Two ${field} entries have the same key.`, { field });
  }
  return staleWrite();
}

// A published version may not take effect before this (no retroactive tax changes).
const BACKDATE_GRACE_MS = 5 * 60 * 1000;

const { POLICY_SORT, RULE_SORT } = require('../validators/tax.validators');
const POLICY_ATTRS = [
  'Id',
  'Scope',
  'StateId',
  'Name',
  'Version',
  'Status',
  'EffectiveFromUtc',
  'EffectiveToUtc',
  'DateBasis',
  'RoundingMode',
  'LbetEnabled',
  'LbetRateMode',
  'LbetFixedRateBp',
  'LbetMethod',
  'LbetDeductCgst',
  'LbetDeductSgst',
  'LbetDeductServiceCharge',
  'LbetDeductTmc',
  'LbetDeductCess',
  'Description',
  'PublishedBy',
  'PublishedAtUtc',
  'RowVersion',
  'CreatedAtUtc',
  'UpdatedAtUtc',
];
const RULE_ATTRS = [
  'Id',
  'CinemaId',
  'Version',
  'AmountPaise',
  'EffectiveFromUtc',
  'EffectiveToUtc',
  'Remarks',
  'CreatedAtUtc',
  'CreatedBy',
];

/** Draft / Scheduled / Active / Expired, derived from the dates (no job flips it). */
function displayStatus(row, now = Date.now()) {
  const S = TAX_DISPLAY_STATUS;
  if (row.Status === TAX_POLICY_STATUS.DRAFT) return S.DRAFT;
  if (new Date(row.EffectiveFromUtc).getTime() > now) return S.SCHEDULED;
  if (row.EffectiveToUtc && new Date(row.EffectiveToUtc).getTime() <= now) return S.EXPIRED;
  return S.ACTIVE;
}

function statusWhere(status, now) {
  const P = TAX_POLICY_STATUS.PUBLISHED;
  switch (status) {
    case TAX_DISPLAY_STATUS.DRAFT:
      return { Status: TAX_POLICY_STATUS.DRAFT };
    case TAX_DISPLAY_STATUS.SCHEDULED:
      return { Status: P, EffectiveFromUtc: { [Op.gt]: now } };
    case TAX_DISPLAY_STATUS.ACTIVE:
      return {
        Status: P,
        EffectiveFromUtc: { [Op.lte]: now },
        [Op.or]: [{ EffectiveToUtc: null }, { EffectiveToUtc: { [Op.gt]: now } }],
      };
    case TAX_DISPLAY_STATUS.EXPIRED:
      return { Status: P, EffectiveToUtc: { [Op.lte]: now } };
    default:
      return {};
  }
}

const lbetDto = (r) => ({
  enabled: Boolean(r.LbetEnabled),
  rateMode: r.LbetRateMode ?? null,
  fixedRateBp: r.LbetFixedRateBp ?? null,
  method: r.LbetMethod ?? null,
  deductCgst: Boolean(r.LbetDeductCgst),
  deductSgst: Boolean(r.LbetDeductSgst),
  deductServiceCharge: Boolean(r.LbetDeductServiceCharge),
  deductTmc: Boolean(r.LbetDeductTmc),
  deductCess: Boolean(r.LbetDeductCess),
});

function policyDto(r, now) {
  return {
    id: r.Id,
    scope: r.Scope,
    stateId: r.StateId ?? null,
    name: r.Name,
    version: r.Version,
    status: r.Status,
    displayStatus: displayStatus(r, now),
    effectiveFromUtc: isoOrNull(r.EffectiveFromUtc),
    effectiveToUtc: isoOrNull(r.EffectiveToUtc),
    dateBasis: r.DateBasis,
    roundingMode: r.RoundingMode,
    description: r.Description ?? null,
    publishedAtUtc: isoOrNull(r.PublishedAtUtc),
    publishedBy: r.PublishedBy ?? null,
    rowVersion: rv(r),
    createdAtUtc: isoOrNull(r.CreatedAtUtc),
    updatedAtUtc: isoOrNull(r.UpdatedAtUtc),
  };
}

const ruleDto = (r) => ({
  id: r.Id,
  cinemaId: r.CinemaId,
  version: r.Version,
  amountPaise: num(r.AmountPaise),
  effectiveFromUtc: isoOrNull(r.EffectiveFromUtc),
  effectiveToUtc: isoOrNull(r.EffectiveToUtc),
  remarks: r.Remarks ?? null,
  createdAtUtc: isoOrNull(r.CreatedAtUtc),
  createdBy: r.CreatedBy ?? null,
});

/** Children of some policies: three queries whatever the number of policies. */
async function loadChildren(ctx, ids) {
  const byPolicy = new Map(ids.map((id) => [id, { slabs: [], components: [], lbetRates: [] }]));
  if (!ids.length) return byPolicy;
  const where = withTenant(ctx, { TaxPolicyId: { [Op.in]: ids } });
  // Sequential: a transaction owns one connection, which runs one query at a time (A32).
  const slabs = await m().TaxPolicyGstSlab.findAll({
    where,
    attributes: ['TaxPolicyId', 'FromPaise', 'ToPaise', 'CgstBp', 'SgstBp'],
    order: [['FromPaise', 'ASC']],
  });
  const comps = await m().TaxPolicyComponent.findAll({
    where,
    attributes: ['TaxPolicyId', 'ComponentType', 'AmountPaise', 'AmountBasis', 'LanguageId'],
    order: [['ComponentType', 'ASC']],
  });
  const rates = await m().TaxPolicyLbetRate.findAll({
    where,
    attributes: ['TaxPolicyId', 'FilmType', 'RateBp'],
    order: [['FilmType', 'ASC']],
  });
  for (const s of slabs)
    byPolicy.get(s.TaxPolicyId).slabs.push({
      fromPaise: num(s.FromPaise),
      toPaise: num(s.ToPaise),
      cgstBp: s.CgstBp,
      sgstBp: s.SgstBp,
    });
  for (const c of comps)
    byPolicy.get(c.TaxPolicyId).components.push({
      componentType: c.ComponentType,
      amountPaise: num(c.AmountPaise),
      amountBasis: c.AmountBasis,
      languageId: c.LanguageId ?? null,
    });
  for (const r of rates)
    byPolicy.get(r.TaxPolicyId).lbetRates.push({ filmType: r.FilmType, rateBp: r.RateBp });
  return byPolicy;
}

/** DB policy + children → the calculator's input shape. */
function calcPolicy(row, kids) {
  return {
    id: row.Id,
    version: row.Version,
    rounding: row.RoundingMode,
    dateBasis: row.DateBasis,
    effectiveFromUtc: row.EffectiveFromUtc,
    effectiveToUtc: row.EffectiveToUtc,
    slabs: kids.slabs,
    components: kids.components.map((c) => ({
      type: c.componentType,
      amountPaise: c.amountPaise,
      basis: c.amountBasis,
      languageId: c.languageId,
    })),
    lbet: {
      enabled: Boolean(row.LbetEnabled),
      rateMode: row.LbetRateMode,
      fixedRateBp: row.LbetFixedRateBp,
      method: row.LbetMethod,
      deduct: {
        cgst: Boolean(row.LbetDeductCgst),
        sgst: Boolean(row.LbetDeductSgst),
        serviceCharge: Boolean(row.LbetDeductServiceCharge),
        tmc: Boolean(row.LbetDeductTmc),
        cess: Boolean(row.LbetDeductCess),
      },
      rates: Object.fromEntries(kids.lbetRates.map((r) => [r.filmType, r.rateBp])),
    },
  };
}

/** What stops this policy from being published (shown on the draft before anyone tries). */
function publishProblems(row, kids) {
  const p = calcPolicy(row, kids);
  return {
    slabs: row.Scope === TAX_SCOPES.INDIA ? tax.slabProblems(p.slabs) : [],
    lbet: tax.lbetProblems(p.lbet),
  };
}

function createTaxService() {
  async function findPolicy(ctx, id, attributes = POLICY_ATTRS) {
    const row = await m().TaxPolicy.findOne({ where: withTenant(ctx, { Id: id }), attributes });
    if (!row) throw new NotFoundError();
    return row;
  }

  async function detail(ctx, row) {
    const kids = (await loadChildren(ctx, [row.Id])).get(row.Id);
    return {
      ...policyDto(row),
      lbet: lbetDto(row),
      slabs: kids.slabs,
      components: kids.components,
      lbetRates: kids.lbetRates,
      problems: publishProblems(row, kids),
    };
  }

  function listPolicies(ctx, query) {
    return withTransaction(ctx, async () => {
      const now = new Date();
      const where = { ...statusWhere(query.status, now) };
      if (query.scope) where.Scope = query.scope;
      if (query.stateId) where.StateId = query.stateId;
      const { rows, count } = await m().TaxPolicy.findAndCountAll({
        where: withTenant(ctx, where),
        attributes: POLICY_ATTRS,
        ...toFindOptions(query, POLICY_SORT),
      });
      return pageResult(
        rows.map((r) => policyDto(r, now.getTime())),
        count,
        query,
      );
    });
  }

  function getPolicy(ctx, id) {
    return withTransaction(ctx, async () => detail(ctx, await findPolicy(ctx, id)));
  }

  /** Scope-dependent content rules and active refs (languages); 400 details on body paths. */
  async function checkContent(ctx, scope, body) {
    const details = [];
    const d = (path, message, type = 'any.invalid') => details.push({ path, message, type });
    if (scope === TAX_SCOPES.INDIA) {
      if (body.components.length)
        d('body.components', 'only state policies carry fixed components', 'array.max');
      // no LBET setting at all, not only `enabled` (A23)
      for (const [k, v] of Object.entries(body.lbet))
        if (k === 'rates' ? v.length : v !== null && v !== false)
          d(`body.lbet.${k}`, 'only state policies carry LBET', k === 'rates' ? 'array.max' : 'any.invalid');
    } else {
      if (body.slabs.length) d('body.slabs', 'only the India policy carries GST slabs', 'array.max');
      body.lbet = applicableLbet(body.lbet);
    }
    (await inactiveLanguages(body.components)).forEach((i) =>
      d(`body.components.${i}.languageId`, 'does not exist or is inactive', 'ref.invalid'),
    );
    if (details.length) throw invalid(details);
  }

  /**
   * Only the LBET settings that take effect are stored (A23): none when LBET is off, film-type
   * rates only in BY_FILM_TYPE mode, a fixed rate only in FIXED mode. A switched-off LBET then
   * can't come back half-configured, and reports never see rates the calculator ignored.
   */
  function applicableLbet(lbet) {
    if (!lbet.enabled)
      return {
        ...Object.fromEntries(
          Object.entries(lbet).map(([k, v]) => [k, typeof v === 'boolean' ? false : null]),
        ),
        rates: [],
      };
    return {
      ...lbet,
      fixedRateBp: lbet.rateMode === LBET_RATE_MODES.FIXED ? lbet.fixedRateBp : null,
      rates: lbet.rateMode === LBET_RATE_MODES.BY_FILM_TYPE ? lbet.rates : [],
    };
  }

  /** Indexes of components whose language is missing or inactive (a global ref, D40: no lock). */
  async function inactiveLanguages(components) {
    const langs = [...new Set(components.map((c) => c.languageId).filter((x) => x !== null))];
    if (!langs.length) return [];
    const ok = new Set(
      (
        await m().Language.findAll({
          where: { Id: { [Op.in]: langs }, IsActive: true },
          attributes: ['Id'],
        })
      ).map((l) => l.Id),
    );
    return components.flatMap((c, i) => (c.languageId !== null && !ok.has(c.languageId) ? [i] : []));
  }

  const columns = (body) => ({
    Name: body.name,
    EffectiveFromUtc: new Date(body.effectiveFromUtc),
    // Open-ended: only a successor's publish closes a version, so no gap can be published.
    EffectiveToUtc: null,
    DateBasis: body.dateBasis,
    RoundingMode: body.roundingMode,
    Description: body.description,
    LbetEnabled: body.lbet.enabled,
    LbetRateMode: body.lbet.rateMode,
    LbetFixedRateBp: body.lbet.fixedRateBp,
    LbetMethod: body.lbet.method,
    LbetDeductCgst: body.lbet.deductCgst,
    LbetDeductSgst: body.lbet.deductSgst,
    LbetDeductServiceCharge: body.lbet.deductServiceCharge,
    LbetDeductTmc: body.lbet.deductTmc,
    LbetDeductCess: body.lbet.deductCess,
  });

  async function destroyChildren(ctx, policyId) {
    const where = withTenant(ctx, { TaxPolicyId: policyId });
    await m().TaxPolicyGstSlab.destroy({ where });
    await m().TaxPolicyComponent.destroy({ where });
    await m().TaxPolicyLbetRate.destroy({ where });
  }

  async function replaceChildren(ctx, policyId, body) {
    const base = { TenantId: ctx.tenantId, TaxPolicyId: policyId, CreatedBy: ctx.userId };
    await destroyChildren(ctx, policyId);
    if (body.slabs.length)
      await m().TaxPolicyGstSlab.bulkCreate(
        body.slabs.map((s) => ({
          ...base,
          FromPaise: s.fromPaise,
          ToPaise: s.toPaise,
          CgstBp: s.cgstBp,
          SgstBp: s.sgstBp,
        })),
      );
    if (body.components.length)
      await m().TaxPolicyComponent.bulkCreate(
        body.components.map((c) => ({
          ...base,
          ComponentType: c.componentType,
          AmountPaise: c.amountPaise,
          AmountBasis: c.amountBasis,
          LanguageId: c.languageId,
        })),
      );
    if (body.lbet.rates.length)
      await m().TaxPolicyLbetRate.bulkCreate(
        body.lbet.rates.map((r) => ({ ...base, FilmType: r.filmType, RateBp: r.rateBp })),
      );
  }

  async function insertDraft(ctx, scope, stateId, body) {
    const last = await m().TaxPolicy.findOne({
      where: withTenant(ctx, { Scope: scope, StateId: stateId }),
      attributes: ['Version'],
      order: [['Version', 'DESC']],
    });
    try {
      const row = await m().TaxPolicy.create({
        TenantId: ctx.tenantId,
        Scope: scope,
        StateId: stateId,
        Version: last ? last.Version + 1 : 1,
        Status: TAX_POLICY_STATUS.DRAFT,
        ...columns(body),
        CreatedBy: ctx.userId,
        UpdatedBy: ctx.userId,
      });
      await replaceChildren(ctx, row.Id, body);
      return row.Id;
    } catch (err) {
      if (err instanceof UniqueConstraintError) throw policyUniqueError(err);
      throw err;
    }
  }

  /** A policy applies to every cinema of the state, so staff limited to some can't change it (D87). */
  const assertTenantWide = (ctx) => tenantWide.assertTenantWide(ctx, 'Tax policies apply to every cinema');

  function createPolicy(ctx, body) {
    return withTransaction(ctx, async () => {
      assertTenantWide(ctx);
      if (body.scope === TAX_SCOPES.STATE) {
        const st = await m().State.findOne({
          where: { Id: body.stateId, IsActive: true },
          attributes: ['Id'],
        });
        if (!st)
          throw invalid([
            { path: 'body.stateId', message: 'does not exist or is inactive', type: 'ref.invalid' },
          ]);
      }
      await checkContent(ctx, body.scope, body);
      const id = await insertDraft(ctx, body.scope, body.stateId, body);
      const out = await detail(ctx, await findPolicy(ctx, id));
      await audit(ctx, { action: 'TAX_POLICY_CREATED', entity: 'TaxPolicy', entityId: id, after: out });
      return out;
    });
  }

  /** Compare-and-set a draft's RowVersion (plus column changes); 404 / immutable / stale. */
  async function casDraft(ctx, id, rowVersion, values) {
    const row = await findPolicy(ctx, id, ['Id', 'Status', 'RowVersion']);
    if (row.Status !== TAX_POLICY_STATUS.DRAFT)
      throw new ConflictError(CODES.CONFLICT, 'A published policy cannot change. Copy it as a new version.', {
        reason: 'PUBLISHED',
      });
    const [n] = await m().TaxPolicy.update(
      { ...values, UpdatedBy: ctx.userId, UpdatedAtUtc: new Date() },
      {
        where: withTenant(ctx, {
          Id: id,
          Status: TAX_POLICY_STATUS.DRAFT,
          RowVersion: Buffer.from(rowVersion, 'base64'),
        }),
      },
    );
    if (n !== 1) throw staleWrite();
  }

  function updatePolicy(ctx, id, body) {
    return withTransaction(ctx, async () => {
      assertTenantWide(ctx);
      const before = await detail(ctx, await findPolicy(ctx, id));
      if (before.status === TAX_POLICY_STATUS.DRAFT) await checkContent(ctx, before.scope, body);
      await casDraft(ctx, id, body.rowVersion, columns(body));
      try {
        await replaceChildren(ctx, id, body);
      } catch (err) {
        if (err instanceof UniqueConstraintError) throw policyUniqueError(err);
        throw err;
      }
      const after = await detail(ctx, await findPolicy(ctx, id));
      await audit(ctx, { action: 'TAX_POLICY_UPDATED', entity: 'TaxPolicy', entityId: id, before, after });
      return after;
    });
  }

  function copyPolicy(ctx, id, body) {
    return withTransaction(ctx, async () => {
      assertTenantWide(ctx);
      const src = await detail(ctx, await findPolicy(ctx, id));
      const content = {
        name: body.name || src.name,
        effectiveFromUtc: src.effectiveFromUtc,
        dateBasis: src.dateBasis,
        roundingMode: src.roundingMode,
        description: src.description,
        slabs: src.slabs,
        components: src.components,
        lbet: { ...src.lbet, rates: src.lbetRates },
      };
      const newId = await insertDraft(ctx, src.scope, src.stateId, content);
      const out = await detail(ctx, await findPolicy(ctx, newId));
      await audit(ctx, {
        action: 'TAX_POLICY_COPIED',
        entity: 'TaxPolicy',
        entityId: newId,
        after: { ...out, copiedFrom: { id: src.id, version: src.version } },
      });
      return out;
    });
  }

  function discardPolicy(ctx, id, { rowVersion }) {
    return withTransaction(ctx, async () => {
      assertTenantWide(ctx);
      const before = await detail(ctx, await findPolicy(ctx, id));
      await casDraft(ctx, id, rowVersion, {});
      await destroyChildren(ctx, id);
      await m().TaxPolicy.destroy({ where: withTenant(ctx, { Id: id, Status: TAX_POLICY_STATUS.DRAFT }) });
      await audit(ctx, { action: 'TAX_POLICY_DISCARDED', entity: 'TaxPolicy', entityId: id, before });
    });
  }

  // A scope's first version has no predecessor to queue on, so two publishes of its draft can
  // deadlock. The victim is rolled back whole and retried: it then sees the published row (409).
  function publishPolicy(ctx, id, { rowVersion }) {
    return withDeadlockRetry(() =>
      withTransaction(ctx, async () => {
        assertTenantWide(ctx);
        const row = await findPolicy(ctx, id);
        const kids = (await loadChildren(ctx, [id])).get(id);
        if (row.Status !== TAX_POLICY_STATUS.DRAFT)
          throw new ConflictError(CODES.CONFLICT, 'This policy is already published.', {
            reason: 'PUBLISHED',
          });
        const problems = publishProblems(row, kids);
        if (problems.slabs.length || problems.lbet.length)
          throw new ConflictError(
            CODES.CONFLICT,
            'Fix the listed problems before publishing (e.g. a GST range with no rate).',
            { reason: 'PUBLISH_BLOCKED', problems },
          );
        if (row.Scope === TAX_SCOPES.STATE) {
          // The state must still be active (a global ref: tenants can't retire it, so no lock, D40).
          const st = await m().State.findOne({
            where: { Id: row.StateId, IsActive: true },
            attributes: ['Id'],
          });
          if (!st)
            throw new ConflictError(CODES.CONFLICT, 'The state is inactive.', {
              reason: 'REF_INACTIVE',
              field: 'stateId',
            });
        }
        // A copy (or a draft saved before a language was retired) may still name one.
        if ((await inactiveLanguages(kids.components)).length)
          throw new ConflictError(CODES.CONFLICT, 'A component uses a language that is inactive.', {
            reason: 'REF_INACTIVE',
            field: 'components',
          });
        // The previous version is locked (UPDLOCK, held to commit) and closed BEFORE the draft is
        // claimed: the database allows one open-ended published version per scope (A36), so the
        // draft can only become published once its predecessor has an end. Two publishes of one
        // scope queue on that lock; the second then fails the draft's compare-and-set (stale), and
        // everything it did rolls back with it.
        const now = new Date();
        const from = new Date(row.EffectiveFromUtc);
        const prev = await m().TaxPolicy.findOne({
          where: withTenant(ctx, {
            Scope: row.Scope,
            StateId: row.StateId,
            Status: TAX_POLICY_STATUS.PUBLISHED,
            Id: { [Op.ne]: id },
          }),
          attributes: ['Id', 'Version', 'DateBasis', 'EffectiveFromUtc', 'EffectiveToUtc'],
          order: [['EffectiveFromUtc', 'DESC']],
          ...LOCK.UPDATE,
        });
        if (prev) {
          // Show-date → sale-date at the switch leaves advance sales matching neither version
          // (nothing applies), so the tax date stays fixed per scope until Q5 is settled (D46).
          if (prev.DateBasis !== row.DateBasis)
            throw new ConflictError(
              CODES.CONFLICT,
              `Version ${prev.Version} uses a different tax date. Changing it between versions is not supported yet.`,
              { reason: 'BASIS_CHANGE', policyId: prev.Id },
            );
          if (from <= new Date(prev.EffectiveFromUtc))
            throw new ConflictError(
              CODES.CONFLICT,
              `Version ${prev.Version} already starts on or after this date. A new version must start later.`,
              { reason: 'OVERLAP', policyId: prev.Id },
            );
          if (from.getTime() < now.getTime() - BACKDATE_GRACE_MS)
            throw new ConflictError(CODES.CONFLICT, 'A new version cannot take effect in the past.', {
              reason: 'BACKDATED',
            });
          if (prev.EffectiveToUtc === null || new Date(prev.EffectiveToUtc) > from)
            await m().TaxPolicy.update(
              { EffectiveToUtc: from, UpdatedBy: ctx.userId, UpdatedAtUtc: now },
              { where: withTenant(ctx, { Id: prev.Id }) },
            );
        }
        await casDraft(ctx, id, rowVersion, {
          Status: TAX_POLICY_STATUS.PUBLISHED,
          PublishedAtUtc: now,
          PublishedBy: ctx.userId,
        });
        const out = await detail(ctx, await findPolicy(ctx, id));
        await audit(ctx, {
          action: 'TAX_POLICY_PUBLISHED',
          entity: 'TaxPolicy',
          entityId: id,
          after: { ...out, closedPolicyId: prev ? prev.Id : null },
        });
        return out;
      }),
    );
  }

  // ---- show tax rules ---------------------------------------------------------------------------

  function listShowTaxRules(ctx, query) {
    return withTransaction(ctx, async () => {
      const where = { ...cinemaScope(ctx, 'CinemaId') };
      if (query.cinemaId) {
        if (!inCinemaScope(ctx, query.cinemaId)) return pageResult([], 0, query);
        where.CinemaId = query.cinemaId;
      }
      const { rows, count } = await m().ShowTaxRule.findAndCountAll({
        where: withTenant(ctx, where),
        attributes: RULE_ATTRS,
        ...toFindOptions(query, RULE_SORT),
      });
      return pageResult(rows.map(ruleDto), count, query);
    });
  }

  function createShowTaxRule(ctx, body) {
    return withTransaction(ctx, async () => {
      const bad = () =>
        invalid([{ path: 'body.cinemaId', message: 'does not exist or is inactive', type: 'ref.invalid' }]);
      if (!inCinemaScope(ctx, body.cinemaId)) throw bad();
      const cinema = await m().Cinema.findOne({
        where: withTenant(ctx, { Id: body.cinemaId, IsActive: true }),
        attributes: ['Id'],
        // Update lock, not HOLD: two appenders for one cinema queue here instead of deadlocking
        // on ShowTaxRule range locks (it still blocks a concurrent deactivation, D40).
        ...LOCK.UPDATE,
      });
      if (!cinema) throw bad();
      const from = new Date(body.effectiveFromUtc);
      const now = new Date();
      const prev = await m().ShowTaxRule.findOne({
        where: withTenant(ctx, { CinemaId: body.cinemaId }),
        attributes: ['Id', 'Version', 'EffectiveFromUtc', 'EffectiveToUtc'],
        order: [['EffectiveFromUtc', 'DESC']],
        ...LOCK.HOLD,
      });
      if (prev) {
        // D99: the first amount is a new record; the next one ends the amount in force, so it needs edit too.
        if (!holds(ctx, MODULES.Tax, ACTIONS.edit))
          throw new ForbiddenError(
            'This cinema already has a show tax amount. Replacing it needs permission to edit tax.',
          );
        if (from <= new Date(prev.EffectiveFromUtc))
          throw new ConflictError(
            CODES.CONFLICT,
            `Version ${prev.Version} already starts on or after this date. A new rule must start later.`,
            { reason: 'OVERLAP', ruleId: prev.Id },
          );
        if (from.getTime() < now.getTime() - BACKDATE_GRACE_MS)
          throw new ConflictError(CODES.CONFLICT, 'A new rule cannot take effect in the past.', {
            reason: 'BACKDATED',
          });
        if (prev.EffectiveToUtc === null || new Date(prev.EffectiveToUtc) > from)
          await m().ShowTaxRule.update(
            { EffectiveToUtc: from, UpdatedBy: ctx.userId, UpdatedAtUtc: now },
            { where: withTenant(ctx, { Id: prev.Id }) },
          );
      }
      let row;
      try {
        row = await m().ShowTaxRule.create({
          TenantId: ctx.tenantId,
          CinemaId: body.cinemaId,
          Version: prev ? prev.Version + 1 : 1,
          AmountPaise: body.amountPaise,
          EffectiveFromUtc: from,
          EffectiveToUtc: null,
          Remarks: body.remarks,
          CreatedBy: ctx.userId,
          UpdatedBy: ctx.userId,
        });
      } catch (err) {
        if (err instanceof UniqueConstraintError) throw staleWrite();
        throw err;
      }
      const out = ruleDto(
        await m().ShowTaxRule.findOne({ where: withTenant(ctx, { Id: row.Id }), attributes: RULE_ATTRS }),
      );
      await audit(ctx, {
        action: 'SHOW_TAX_RULE_CREATED',
        entity: 'ShowTaxRule',
        entityId: row.Id,
        after: { ...out, closedRuleId: prev ? prev.Id : null },
      });
      return out;
    });
  }

  // ---- simulator --------------------------------------------------------------------------------

  /** Published candidates of one scope around the two instants (selectPolicy picks). */
  async function candidates(ctx, scope, stateId, lo, hi) {
    return m().TaxPolicy.findAll({
      where: withTenant(ctx, {
        Scope: scope,
        StateId: stateId,
        Status: TAX_POLICY_STATUS.PUBLISHED,
        EffectiveFromUtc: { [Op.lte]: hi },
        [Op.or]: [{ EffectiveToUtc: null }, { EffectiveToUtc: { [Op.gt]: lo } }],
      }),
      attributes: POLICY_ATTRS,
    });
  }

  function simulate(ctx, input) {
    return withTransaction(ctx, async () => {
      const notFound = (path) =>
        invalid([{ path: `body.${path}`, message: 'does not exist', type: 'ref.invalid' }]);
      if (!inCinemaScope(ctx, input.cinemaId)) throw notFound('cinemaId');
      const cinema = await m().Cinema.findOne({
        where: withTenant(ctx, { Id: input.cinemaId }),
        attributes: ['Id', 'StateId'],
      });
      if (!cinema) throw notFound('cinemaId');
      let filmType = input.filmType ?? null;
      if (input.movieId) {
        const movie = await m().Movie.findOne({
          where: withTenant(ctx, { Id: input.movieId }),
          attributes: ['Id', 'Title', 'FilmType'],
        });
        if (!movie) throw notFound('movieId');
        filmType = movie.FilmType;
      }
      const showAt = new Date(input.showAtUtc);
      const saleAt = input.saleAtUtc ? new Date(input.saleAtUtc) : showAt;
      const lo = showAt < saleAt ? showAt : saleAt;
      const hi = showAt < saleAt ? saleAt : showAt;
      // Sequential: a transaction owns one connection, which runs one query at a time (A32).
      const indiaRows = await candidates(ctx, TAX_SCOPES.INDIA, null, lo, hi);
      const stateRows = await candidates(ctx, TAX_SCOPES.STATE, cinema.StateId, lo, hi);
      const pick = (rows) => {
        const chosen = tax.selectPolicy(
          rows.map((r) => ({
            id: r.Id,
            dateBasis: r.DateBasis,
            effectiveFromUtc: r.EffectiveFromUtc,
            effectiveToUtc: r.EffectiveToUtc,
          })),
          { showAtUtc: showAt, saleAtUtc: saleAt },
        );
        return chosen ? rows.find((r) => r.Id === chosen.id) : null;
      };
      let india = pick(indiaRows);
      let state = pick(stateRows);
      if (input.draftPolicyId) {
        const draft = await m().TaxPolicy.findOne({
          where: withTenant(ctx, { Id: input.draftPolicyId, Status: TAX_POLICY_STATUS.DRAFT }),
          attributes: POLICY_ATTRS,
        });
        if (!draft)
          throw invalid([
            { path: 'body.draftPolicyId', message: 'is not a draft policy', type: 'ref.invalid' },
          ]);
        if (draft.Scope === TAX_SCOPES.INDIA) india = draft;
        else if (draft.StateId === cinema.StateId) state = draft;
        else
          throw invalid([
            {
              path: 'body.draftPolicyId',
              message: "is for another state than the cinema's",
              type: 'any.invalid',
            },
          ]);
      }
      const kids = await loadChildren(
        ctx,
        [india, state].filter(Boolean).map((p) => p.Id),
      );
      const rule = await m().ShowTaxRule.findOne({
        where: withTenant(ctx, {
          CinemaId: cinema.Id,
          EffectiveFromUtc: { [Op.lte]: showAt },
          [Op.or]: [{ EffectiveToUtc: null }, { EffectiveToUtc: { [Op.gt]: showAt } }],
        }),
        attributes: ['Id', 'Version', 'AmountPaise'],
      });
      const ref = (p) => (p ? { id: p.Id, name: p.Name, version: p.Version, status: p.Status } : null);
      let breakup;
      try {
        breakup = tax.calculate({
          sellingPricePaise: input.sellingPricePaise,
          filmType,
          languageId: input.languageId,
          india: india ? calcPolicy(india, kids.get(india.Id)) : null,
          state: state ? calcPolicy(state, kids.get(state.Id)) : null,
        });
      } catch (err) {
        if (err instanceof tax.TaxError)
          throw new UnprocessableError(CODES.UNPROCESSABLE, err.message, {
            reason: err.code,
            ...(err.details || {}),
            policies: { india: ref(india), state: ref(state) },
          });
        throw err;
      }
      return {
        ...breakup,
        filmType,
        policies: { india: ref(india), state: ref(state) },
        showTax: rule
          ? { ruleId: rule.Id, version: rule.Version, amountPaise: num(rule.AmountPaise), perShow: true }
          : null,
      };
    });
  }

  return {
    listPolicies,
    getPolicy,
    createPolicy,
    updatePolicy,
    copyPolicy,
    discardPolicy,
    publishPolicy,
    listShowTaxRules,
    createShowTaxRule,
    simulate,
  };
}

module.exports = { createTaxService, displayStatus, policyUniqueError };
