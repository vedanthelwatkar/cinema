'use strict';
// Errors that mean "no connection to the database could be made". Only these: a connection lost in the
// middle of a statement is not one, because that statement may have run.
const { ConnectionError, AccessDeniedError, ConnectionAcquireTimeoutError } = require('sequelize');

/** No free connection in time. */
const isPoolTimeout = (err) => err instanceof ConnectionAcquireTimeoutError;

/** The database can't be reached or refuses the login. A full pool is not this: the database is fine. */
const isDbUnavailable = (err) => err instanceof ConnectionError && !isPoolTimeout(err);

/** SQL Server answered and refused the login (also while the database is still recovering). */
const isLoginRefused = (err) => err instanceof AccessDeniedError;

module.exports = { isDbUnavailable, isLoginRefused, isPoolTimeout };
