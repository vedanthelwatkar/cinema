'use strict';
// Loads .env.integration (if present) into every integration test worker.
const fs = require('node:fs');
const path = require('node:path');

const envFile = path.resolve(__dirname, '..', '..', '.env.integration');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
process.env.NODE_ENV = 'test';
