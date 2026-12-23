'use strict';
// Company sub-resources (mockup tabs): GST registrations, contacts, documents. Each PUT replaces
// the tab's rows in ONE transaction that compare-and-sets the company's RowVersion
// (master.touch), so two admins saving the same tab can't overwrite each other. Rows are
// replaced wholesale (ids change on save); the audit row keeps before/after.
//
// Documents are never public: PDFs are uploaded as entity `company-document` and fetched only
// through the authenticated, tenant-checked download route. Files dropped from the list are
// deleted after the commit; a failed delete only logs (orphans: D33).
const fs = require('fs/promises');
const { invalid, NotFoundError } = require('@cbp/common/errors');
const { withTenant, getModels, Op, UniqueConstraintError } = require('@cbp/db');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { holds } = require('@cbp/common/auth/middleware');
const { audit } = require('@cbp/common/audit');
const { assertOwnUploadPath, resolveStoredPath } = require('@cbp/common/upload');
const { assertStillStored, dropUnreferencedAfterCommit } = require('../files');
const india = require('@cbp/common/india');

const { duplicateError, rowVersionB64 } = require('../masters/createMasterService');
const { maskEmail, maskTail } = require('./mask');
const { assertCompanyTenantWide } = require('../masters/companyMasters');

const TABS = {
  gst: {
    model: 'CompanyGst',
    entity: 'CompanyGst',
    attributes: ['Id', 'StateId', 'Gstin', 'RegistrationType', 'RegisteredOn', 'IsActive'],
    order: [['StateId', 'ASC']],
    toDto: (r) => ({
      id: r.Id,
      stateId: r.StateId,
      gstin: r.Gstin,
      registrationType: r.RegistrationType,
      registeredOn: r.RegisteredOn || null,
      isActive: Boolean(r.IsActive),
    }),
    toRow: (i) => ({
      StateId: i.stateId,
      Gstin: i.gstin,
      RegistrationType: i.registrationType,
      RegisteredOn: i.registeredOn || null,
      IsActive: i.isActive !== false,
    }),
    unique: { UQ_CompanyGst_TenantId_Gstin: 'gstin', UQ_CompanyGst_TenantId_CompanyId_StateId: 'stateId' },
  },
  contacts: {
    model: 'CompanyContact',
    entity: 'CompanyContact',
    attributes: ['Id', 'Name', 'Designation', 'Email', 'Phone', 'Mobile', 'IsPrimary'],
    order: [['Id', 'ASC']],
    toDto: (r) => ({
      id: r.Id,
      name: r.Name,
      designation: r.Designation || null,
      email: r.Email || null,
      phone: r.Phone || null,
      mobile: r.Mobile || null,
      isPrimary: Boolean(r.IsPrimary),
    }),
    toRow: (i) => ({
      Name: i.name,
      Designation: i.designation || null,
      Email: i.email || null,
      Phone: i.phone || null,
      Mobile: i.mobile || null,
      IsPrimary: Boolean(i.isPrimary),
    }),
    // N9: readers see who the contact is, not how to reach them privately
    forReaders: (d) => ({
      ...d,
      email: maskEmail(d.email),
      phone: maskTail(d.phone),
      mobile: maskTail(d.mobile),
    }),
    unique: {},
  },
  documents: {
    model: 'CompanyDocument',
    entity: 'CompanyDocument',
    attributes: ['Id', 'DocumentType', 'FilePath', 'FileName', 'ExpiresOn', 'IsActive'],
    order: [['Id', 'ASC']],
    toDto: (r) => ({
      id: r.Id,
      documentType: r.DocumentType,
      filePath: r.FilePath,
      fileName: r.FileName,
      expiresOn: r.ExpiresOn || null,
      isActive: Boolean(r.IsActive),
    }),
    toRow: (i) => ({
      DocumentType: i.documentType,
      FilePath: i.filePath,
      FileName: i.fileName,
      ExpiresOn: i.expiresOn || null,
      IsActive: i.isActive !== false,
    }),
    // N8: readers get no stored path
    forReaders: (d) => ({ ...d, filePath: null }),
    unique: { UQ_CompanyDocument_TenantId_FilePath: 'filePath' },
  },
};

/**
 * @param {ReturnType<import('../masters/createMasterService').createMasterService>} master Company
 * @param {{ roots: { images: string, documents: string } }} o
 */
function createCompanyService(master, { roots }) {
  async function load(ctx, tab, companyId) {
    const t = TABS[tab];
    const rows = await getModels()[t.model].findAll({
      where: withTenant(ctx, { CompanyId: companyId }),
      attributes: t.attributes,
      order: t.order,
    });
    return rows.map((r) => t.toDto(r.get ? r.get({ plain: true }) : r));
  }

  async function get(ctx, tab, companyId) {
    return master.read(ctx, async () => {
      const company = await master.findById(ctx, companyId, ['Id', 'RowVersion']);
      const items = await load(ctx, tab, companyId);
      const { forReaders } = TABS[tab];
      const whole = !forReaders || holds(ctx, MODULES.Masters, ACTIONS.edit);
      return { items: whole ? items : items.map(forReaders), rowVersion: rowVersionB64(company) };
    });
  }

  /** GSTIN: check digit, state prefix = State.GstStateCode, embedded PAN = company PAN, unused elsewhere. */
  async function checkGst(ctx, companyId, company, items, before) {
    const errors = [];
    const { State, CompanyGst } = getModels();
    const stateIds = [...new Set(items.map((i) => i.stateId))];
    const states = stateIds.length
      ? await State.findAll({
          where: { Id: { [Op.in]: stateIds } },
          attributes: ['Id', 'GstStateCode', 'GstApplicable', 'IsActive'],
        })
      : [];
    const byId = new Map(states.map((s) => [s.Id, s]));
    // A registration saved earlier stays valid if its state was retired since (D37); new or
    // changed rows need an active state where GST applies.
    const kept = new Set(before.map((b) => `${b.stateId}|${b.gstin}`));
    items.forEach((i, n) => {
      const state = byId.get(i.stateId);
      const unchanged = kept.has(`${i.stateId}|${i.gstin}`);
      if (state && !unchanged && !state.GstApplicable) {
        errors.push({
          path: `body.items.${n}.stateId`,
          message: 'GST does not apply in this state',
          type: 'gst.notApplicable',
        });
        return;
      }
      if (!state || (!state.IsActive && !unchanged)) {
        errors.push({
          path: `body.items.${n}.stateId`,
          message: 'does not exist or is inactive',
          type: 'ref.invalid',
        });
        return;
      }
      const problem = india.gstinProblem(i.gstin, { state, pan: company.Pan });
      if (problem) errors.push({ path: `body.items.${n}.gstin`, ...problem });
    });
    if (errors.length) throw invalid(errors);
    if (!items.length) return;
    const taken = await CompanyGst.findAll({
      where: withTenant(ctx, {
        Gstin: { [Op.in]: items.map((i) => i.gstin) },
        CompanyId: { [Op.ne]: companyId },
      }),
      attributes: ['Gstin'],
    });
    if (taken.length) {
      const used = new Set(taken.map((r) => r.Gstin));
      throw invalid(
        items
          .map((i, n) => [i, n])
          .filter(([i]) => used.has(i.gstin))
          .map(([, n]) => ({
            path: `body.items.${n}.gstin`,
            message: 'is registered to another company',
            type: 'any.duplicate',
          })),
      );
    }
  }

  function checkContacts(items) {
    const primaries = items.map((i, n) => [i, n]).filter(([i]) => i.isPrimary);
    if (primaries.length > 1)
      throw invalid(
        primaries.slice(1).map(([, n]) => ({
          path: `body.items.${n}.isPrimary`,
          message: 'only one contact can be primary',
          type: 'any.duplicate',
        })),
      );
  }

  /**
   * R21/A54: the filesystem is checked BEFORE the transaction (in parallel), so no row lock is
   * held while the disk answers. path → { pdf: own uploaded PDF on disk } or { err } (not ours).
   * A file deleted between this check and the commit is the same race as before: the upload
   * cleanup never deletes a file a row references.
   */
  async function probeDocuments(ctx, items) {
    const paths = [...new Set(items.map((i) => i.filePath))];
    const results = await Promise.allSettled(
      paths.map(async (filePath) => {
        const parsed = assertOwnUploadPath(ctx, filePath, 'company-document');
        const abs = resolveStoredPath(roots, filePath);
        const onDisk = abs
          ? await fs.access(abs).then(
              () => true,
              () => false,
            )
          : false;
        return parsed.ext === 'pdf' && onDisk;
      }),
    );
    return new Map(
      paths.map((p, n) => [
        p,
        results[n].status === 'fulfilled' ? { pdf: results[n].value } : { err: results[n].reason },
      ]),
    );
  }

  /** New document paths: this tenant's own company-document PDFs, not attached to another company. */
  async function checkDocuments(ctx, companyId, items, before, probed) {
    const known = new Set(before.map((d) => d.filePath));
    const errors = [];
    for (const [n, i] of items.entries()) {
      if (known.has(i.filePath)) continue;
      const probe = probed.get(i.filePath);
      if (probe.err) throw probe.err;
      if (!probe.pdf)
        errors.push({
          path: `body.items.${n}.filePath`,
          message: 'must be an uploaded PDF',
          type: 'any.invalid',
        });
    }
    if (errors.length) throw invalid(errors);
    const fresh = items.filter((i) => !known.has(i.filePath)).map((i) => i.filePath);
    if (!fresh.length) return;
    const taken = await getModels().CompanyDocument.findAll({
      where: withTenant(ctx, { FilePath: { [Op.in]: fresh }, CompanyId: { [Op.ne]: companyId } }),
      attributes: ['FilePath'],
    });
    if (taken.length) {
      const used = new Set(taken.map((r) => r.FilePath));
      throw invalid(
        items
          .map((i, n) => [i, n])
          .filter(([i]) => used.has(i.filePath))
          .map(([, n]) => ({
            path: `body.items.${n}.filePath`,
            message: 'is attached to another company',
            type: 'any.duplicate',
          })),
      );
    }
  }

  async function replace(ctx, tab, companyId, { rowVersion, items }) {
    const t = TABS[tab];
    const probed = tab === 'documents' ? await probeDocuments(ctx, items) : null;
    const result = await master.write(ctx, tab, async () => {
      const newRowVersion = await master.touch(ctx, companyId, rowVersion);
      assertCompanyTenantWide(ctx); // after touch: another tenant's company stays a 404
      const before = await load(ctx, tab, companyId);
      if (tab === 'gst') {
        const company = await master.findById(ctx, companyId, ['Id', 'Pan']);
        await checkGst(ctx, companyId, company, items, before);
      } else if (tab === 'contacts') {
        checkContacts(items);
      } else {
        await checkDocuments(ctx, companyId, items, before, probed);
      }
      const Model = getModels()[t.model];
      await Model.destroy({ where: withTenant(ctx, { CompanyId: companyId }) });
      try {
        if (items.length)
          await Model.bulkCreate(
            items.map((i) => ({
              ...t.toRow(i),
              TenantId: ctx.tenantId,
              CompanyId: companyId,
              CreatedBy: ctx.userId,
              UpdatedBy: ctx.userId,
            })),
          );
      } catch (err) {
        if (err instanceof UniqueConstraintError) throw duplicateError(t, err);
        throw err;
      }
      if (tab === 'documents') {
        const known = new Set(before.map((d) => d.filePath));
        await assertStillStored(
          items
            .map((i, n) => ({ path: `body.items.${n}.filePath`, rel: i.filePath }))
            .filter((r) => !known.has(r.rel)),
        );
      }
      const after = await load(ctx, tab, companyId);
      if (tab === 'documents') {
        const kept = new Set(items.map((i) => i.filePath));
        // deleted after the OUTERMOST commit, if no row names them by then (A39, A4.21, D33)
        await dropUnreferencedAfterCommit(
          ctx,
          before.map((d) => d.filePath).filter((p) => !kept.has(p)),
        );
      }
      await audit(ctx, {
        action: 'MASTER_UPDATED',
        entity: t.entity,
        entityId: companyId,
        before: { items: before },
        after: { items: after },
      });
      return { items: after, rowVersion: newRowVersion };
    });
    return result;
  }

  /** Resolve a document for download: company in scope, document of that company, own tenant. */
  async function documentFile(ctx, companyId, documentId) {
    const doc = await master.read(ctx, async () => {
      await master.findById(ctx, companyId, ['Id']);
      const found = await getModels().CompanyDocument.findOne({
        where: withTenant(ctx, { Id: documentId, CompanyId: companyId }),
        attributes: ['Id', 'DocumentType', 'FilePath', 'FileName'],
      });
      // N9: who opened a private file is on record, like who changed it
      if (found)
        await audit(ctx, {
          action: 'DOCUMENT_DOWNLOADED',
          entity: 'CompanyDocument',
          entityId: documentId,
          after: { companyId, documentType: found.DocumentType, fileName: found.FileName },
        });
      return found;
    });
    if (!doc) throw new NotFoundError();
    assertOwnUploadPath(ctx, doc.FilePath, 'company-document');
    const abs = resolveStoredPath(roots, doc.FilePath);
    if (!abs) throw new NotFoundError();
    return { abs, fileName: doc.FileName };
  }

  return { get, replace, documentFile, TABS };
}

/** RFC 6266 Content-Disposition: ASCII fallback plus UTF-8 filename*, always attachment. */
function contentDisposition(name) {
  // never empty and never a dotfile, in either form (".pdf" alone, "..hidden"; A28)
  const base =
    String(name || '')
      .replace(/\.pdf$/i, '')
      .replace(/^\.+/, '') || 'document';
  const ascii =
    base
      .replace(/[^A-Za-z0-9 ._-]/g, '_')
      .slice(0, 100)
      .replace(/^\.+/, '') || 'document';
  return `attachment; filename="${ascii}.pdf"; filename*=UTF-8''${encodeURIComponent(`${base}.pdf`)}`;
}

module.exports = { createCompanyService, contentDisposition, TABS };
