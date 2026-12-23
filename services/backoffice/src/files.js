'use strict';
// Stored uploads referenced by records (logos, photos, posters, documents): a new reference must
// name a file that exists, and a file a save stops referencing is deleted after the commit, if
// no other row still names it (A22, A3.6, A39, A4.21; docs/tenancy-and-security.md → Uploads).
const { afterCommit, withTransaction, getModels, withTenant, Op, LOCK } = require('@cbp/db');
const { ValidationError } = require('@cbp/common/errors');
const { logger } = require('@cbp/common/logger');
const {
  parseStoredPath,
  storedExists,
  deleteStoredVariants,
  assertOwnUploadPath,
} = require('@cbp/common/upload');

/** Where each upload entity is referenced: one column per entity. */
const REFERENCED_BY = Object.freeze({
  'company-logo': ['Company', 'LogoPath'],
  brand: ['Brand', 'LogoPath'],
  person: ['Person', 'PhotoPath'],
  'movie-poster': ['MovieMedia', 'FilePath'],
  'movie-still': ['MovieMedia', 'FilePath'],
  'company-document': ['CompanyDocument', 'FilePath'],
  'movie-certificate': ['MovieCertificate', 'FilePath'],
});

let configured = null;
/** Called once when the app is built (createApp), with uploadRoots(env). */
function configureFiles({ roots }) {
  configured = roots;
}
const roots = () => {
  if (!configured) throw new Error('files: configureFiles() was not called');
  return configured;
};

/**
 * New references must name files that exist. Images are referenced by their `md` variant (what
 * the upload endpoint hands the admin; clients swap the suffix for thumb/lg). Checked before
 * the transaction: a filesystem call never holds locks. 400 on the field otherwise.
 * Ownership first: another tenant's (or a malformed) path is 404 whether or not the file exists,
 * so the answer never tells one tenant what another has stored (D29).
 * @param {object} ctx
 * @param {{ path: string, rel: string, entity: string }[]} refs  body path → stored path, entity
 */
async function assertFilesExist(ctx, refs) {
  const details = [];
  for (const { path, rel, entity } of refs) {
    const p = assertOwnUploadPath(ctx, rel, entity);
    if (p.variant && p.variant !== 'md')
      details.push({ path, message: 'must be the md variant of an upload', type: 'any.invalid' });
    else if (!(await storedExists(roots(), rel)))
      details.push({ path, message: 'is not an uploaded file', type: 'any.invalid' });
  }
  if (details.length) throw new ValidationError('Request validation failed.', details);
}

/**
 * After the outermost commit, delete the files of these references unless a row still names
 * them (another save may have attached one meanwhile). A failed delete only logs (D33).
 */
function dropUnreferencedAfterCommit(ctx, rels) {
  // only this tenant's files of a known entity: anything else is never deleted from here
  const gone = [...new Set(rels.filter(Boolean))].filter((rel) => {
    const p = parseStoredPath(rel);
    return p && p.tenantId === ctx.tenantId && Object.hasOwn(REFERENCED_BY, p.entity);
  });
  if (!gone.length) return Promise.resolve();
  return afterCommit(async () => {
    const byTable = new Map();
    for (const rel of gone) {
      const p = parseStoredPath(rel);
      const key = REFERENCED_BY[p.entity].join('.');
      byTable.set(key, [...(byTable.get(key) || []), rel]);
    }
    // Locking read (HOLDLOCK), and the delete happens while the locks are held: a save that is
    // attaching one of these files right now either committed first (its row is seen, the file
    // stays) or waits for this transaction and then finds the file gone (assertStillStored).
    // A snapshot read would miss an uncommitted attach and delete a file in use.
    await withTransaction(ctx, async () => {
      const stillUsed = new Set();
      for (const [key, list] of byTable) {
        const [model, column] = key.split('.');
        const rows = await getModels()[model].findAll({
          where: withTenant(ctx, { [column]: { [Op.in]: list } }),
          attributes: [column],
          ...LOCK.HOLD,
        });
        for (const r of rows) stillUsed.add(r[column]);
      }
      for (const rel of gone.filter((g) => !stillUsed.has(g)))
        await deleteStoredVariants(roots(), rel).catch((err) =>
          logger.warn('stored file delete failed', { err: err.message, path: rel }),
        );
    });
  });
}

/**
 * Inside the saving transaction, AFTER the row naming the file is written: the file is still on
 * disk. Pairs with the locked cleanup above: if a cleanup deleted it between the pre-check and
 * the insert, the save fails with the same 400 instead of committing a row that names nothing.
 */
async function assertStillStored(refs) {
  const details = [];
  for (const { path, rel } of refs)
    if (!(await storedExists(roots(), rel)))
      details.push({ path, message: 'is not an uploaded file', type: 'any.invalid' });
  if (details.length) throw new ValidationError('Request validation failed.', details);
}

module.exports = {
  configureFiles,
  assertFilesExist,
  assertStillStored,
  dropUnreferencedAfterCommit,
  REFERENCED_BY,
};
