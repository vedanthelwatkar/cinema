'use strict';
const express = require('express');

/** express.Router that records its mount path so request logs show the route pattern, not raw URLs. */
function createRouter() {
  const router = express.Router();
  router.use((req, res, next) => {
    req.routerBase = req.baseUrl;
    next();
  });
  return router;
}

module.exports = { createRouter };
