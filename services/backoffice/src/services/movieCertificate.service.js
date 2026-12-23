'use strict';
// Film censor certificate (scope v2 G9): at most one per movie, saved with the movie's RowVersion
// (compare-and-set) like the other movie tabs. The PDF is a private upload of entity
// `movie-certificate`: another tenant's path is 404 (D29), a new path must be an uploaded file,
// and the file a save replaces or removes is deleted after the commit (A22). Download needs
// Movies:edit (like company documents, D37), through the movie's scope check.
const { withTenant, getModels, Op, LOCK, UniqueConstraintError, withDeadlockRetry } = require('@cbp/db');
const { invalid, NotFoundError } = require('@cbp/common/errors');
const { holds } = require('@cbp/common/auth/middleware');
const { MODULES, ACTIONS } = require('@cbp/common/constants');
const { audit } = require('@cbp/common/audit');
const { assertOwnUploadPath, resolveStoredPath } = require('@cbp/common/upload');
const { assertMovieTenantWide } = require('../masters/movieMasters');
const { assertFilesExist, assertStillStored, dropUnreferencedAfterCommit } = require('../files');
const { rowVersionB64 } = require('../masters/createMasterService');

const ENTITY = 'movie-certificate';
const ATTRS = ['CertificateNumber', 'IssuedOn', 'FilePath', 'FileName'];
const takenError = () =>
  invalid([
    { path: 'body.certificate.filePath', message: 'is attached to another movie', type: 'any.invalid' },
  ]);
const isoDay = (v) =>
  v === null || v === undefined ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
const toDto = (r) =>
  r
    ? {
        certificateNumber: r.CertificateNumber,
        issuedOn: isoDay(r.IssuedOn),
        filePath: r.FilePath,
        fileName: r.FileName,
      }
    : null;

/**
 * @param {ReturnType<import('../masters/createMasterService').createMasterService>} movies
 * @param {{ roots: { images: string, documents: string } }} opts
 */
function createMovieCertificate(movies, { roots }) {
  const m = () => getModels();

  async function load(ctx, movieId) {
    return toDto(
      await m().MovieCertificate.findOne({ where: withTenant(ctx, { MovieId: movieId }), attributes: ATTRS }),
    );
  }

  function getCertificate(ctx, movieId) {
    return movies.read(ctx, async () => {
      const movie = await movies.findById(ctx, movieId, ['Id', 'RowVersion']);
      const certificate = await load(ctx, movieId);
      // N8: the stored path only to those who may save and download the file
      if (certificate && !holds(ctx, MODULES.Movies, ACTIONS.edit)) certificate.filePath = null;
      return {
        certificate,
        rowVersion: rowVersionB64(movie),
      };
    });
  }

  async function replaceCertificate(ctx, movieId, { rowVersion, certificate }) {
    // Own tenant's PDF of this entity, else 404, before anything is read or written (D29).
    if (certificate) assertOwnUploadPath(ctx, certificate.filePath, ENTITY);
    const current = await movies.read(ctx, async () => {
      await movies.findById(ctx, movieId, ['Id']);
      return load(ctx, movieId);
    });
    // A new file must exist; checked before the transaction (a filesystem call never holds locks).
    if (certificate && certificate.filePath !== current?.filePath)
      await assertFilesExist(ctx, [
        { path: 'body.certificate.filePath', rel: certificate.filePath, entity: ENTITY },
      ]);

    // Deadlock victim (two saves range-locking the same path) → retried, then sees the 400.
    return withDeadlockRetry(() =>
      movies.write(ctx, 'certificate', async () => {
        const newRowVersion = await movies.touch(ctx, movieId, rowVersion);
        assertMovieTenantWide(ctx); // N5; after touch: another tenant's movie stays a 404
        const before = await load(ctx, movieId);
        if (certificate) {
          const taken = await m().MovieCertificate.findOne({
            where: withTenant(ctx, { FilePath: certificate.filePath, MovieId: { [Op.ne]: movieId } }),
            attributes: ['Id'],
            ...LOCK.HOLD,
          });
          if (taken) throw takenError();
        }
        await m().MovieCertificate.destroy({ where: withTenant(ctx, { MovieId: movieId }) });
        if (certificate) {
          try {
            await m().MovieCertificate.create({
              TenantId: ctx.tenantId,
              MovieId: movieId,
              CertificateNumber: certificate.certificateNumber,
              IssuedOn: certificate.issuedOn,
              FilePath: certificate.filePath,
              FileName: certificate.fileName,
              CreatedBy: ctx.userId,
              UpdatedBy: ctx.userId,
            });
          } catch (e) {
            // Two movies claiming the same new PDF at once: the loser gets the same 400.
            if (e instanceof UniqueConstraintError) throw takenError();
            throw e;
          }
          // A cleanup may have deleted the file between the pre-check and this insert (files.js).
          if (certificate.filePath !== before?.filePath)
            await assertStillStored([{ path: 'body.certificate.filePath', rel: certificate.filePath }]);
        }
        const after = certificate ? { ...certificate } : null;
        if (before && before.filePath !== after?.filePath)
          await dropUnreferencedAfterCommit(ctx, [before.filePath]);
        await audit(ctx, {
          action: 'MOVIE_CERTIFICATE_REPLACED',
          entity: 'Movie',
          entityId: movieId,
          before,
          after,
        });
        return { certificate: after, rowVersion: newRowVersion };
      }),
    );
  }

  /** The certificate PDF of a movie in scope: { abs, fileName }, else 404. */
  async function certificateFile(ctx, movieId) {
    const cert = await movies.read(ctx, async () => {
      await movies.findById(ctx, movieId, ['Id']);
      const found = await load(ctx, movieId);
      // N9: who opened a private file is on record, like who changed it
      if (found)
        await audit(ctx, {
          action: 'DOCUMENT_DOWNLOADED',
          entity: 'MovieCertificate',
          entityId: movieId,
          after: { fileName: found.fileName },
        });
      return found;
    });
    if (!cert) throw new NotFoundError();
    assertOwnUploadPath(ctx, cert.filePath, ENTITY);
    const abs = resolveStoredPath(roots, cert.filePath);
    if (!abs) throw new NotFoundError();
    return { abs, fileName: cert.fileName };
  }

  return { getCertificate, replaceCertificate, certificateFile };
}

module.exports = { createMovieCertificate };
