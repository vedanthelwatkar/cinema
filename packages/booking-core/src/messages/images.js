'use strict';
// The pictures in an email, as PNG: mail programs don't all show WebP, which is how uploads are stored.
const QRCode = require('qrcode');
const { logger } = require('@cbp/common/logger');
const { readImagePng, parseStoredPath } = require('@cbp/common/upload');

/** The QR code of a ticket. */
const qrPng = (text) =>
  QRCode.toBuffer(text, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 400 });

/**
 * A company's logo, or null: an email without a logo is better than none.
 * @param {number} tenantId whose logo it must be
 * @param {string|undefined} root UPLOAD_ROOT
 * @param {string|null} stored Company.LogoPath
 */
async function logoPng(tenantId, root, stored) {
  if (!root || !stored || parseStoredPath(stored)?.tenantId !== tenantId) return null;
  try {
    // Twice the size it is shown in, for sharp screens.
    return await readImagePng({ images: root }, stored, { width: 400, height: 160 });
  } catch (err) {
    logger.warn('the logo for an email could not be read', { tenantId, err });
    return null;
  }
}

module.exports = { qrPng, logoPng };
