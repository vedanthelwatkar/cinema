'use strict';
// Every test file that hashed a password leaves bcrypt worker threads behind (A42): stop them,
// so Jest exits on its own.
const { closeHashPool } = require('@cbp/common/auth/hashPool');

afterAll(() => closeHashPool());
