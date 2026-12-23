'use strict';
// Private PDF download (company documents, movie certificates): streamed by hand, because
// Express's sendFile forces the app's ETag setting and checks dotfiles on every ancestor of
// the upload folder. The stored path is validated by the caller (hex name in the tenant's folder), and
// a no-store document gets no ETag / Last-Modified (A24).
const fs = require('fs');
const fsp = require('fs/promises');
const { pipeline } = require('stream/promises');
const { NotFoundError } = require('@cbp/common/errors');
const { contentDisposition } = require('../services/company.service');

async function sendPdf(res, abs, fileName) {
  let size;
  try {
    size = (await fsp.stat(abs)).size;
  } catch (err) {
    if (err.code === 'ENOENT') throw new NotFoundError();
    throw err;
  }
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Length': String(size),
    'Content-Disposition': contentDisposition(fileName),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  });
  await pipeline(fs.createReadStream(abs), res);
}

module.exports = { sendPdf };
