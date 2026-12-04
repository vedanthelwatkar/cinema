'use strict';
// Sequelize 6 does not take an AsyncLocalStorage directly: Sequelize.useCLS() expects a
// cls-hooked style namespace (run/get/set/bind). This adapter implements that interface on
// top of node:async_hooks AsyncLocalStorage, so every query issued inside a transaction
// callback automatically uses the transaction's connection.
const { AsyncLocalStorage } = require('node:async_hooks');

const als = new AsyncLocalStorage();

const namespace = {
  run(fn) {
    const store = new Map();
    return als.run(store, () => fn(store));
  },
  get(key) {
    const store = als.getStore();
    return store ? store.get(key) : undefined;
  },
  set(key, value) {
    const store = als.getStore();
    if (store) store.set(key, value);
    return value;
  },
  bind(fn) {
    return AsyncLocalStorage.bind(fn);
  },
};

module.exports = { namespace, als };
