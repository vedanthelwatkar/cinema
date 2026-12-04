'use strict';
// Counts queries issued through Sequelize (hooks on beforeQuery). Used by list-endpoint tests to
// assert a fixed query count regardless of page size (no N+1).
let seq = 0;

function startQueryCounter(sequelize) {
  const name = `queryCounter${++seq}`;
  const sqls = [];
  sequelize.addHook('beforeQuery', name, (options, query) => {
    sqls.push(query && query.sql ? String(query.sql) : '');
  });
  return {
    get count() {
      return sqls.length;
    },
    get queries() {
      return [...sqls];
    },
    reset() {
      sqls.length = 0;
    },
    stop() {
      sequelize.removeHook('beforeQuery', name);
      return sqls.length;
    },
  };
}

module.exports = { startQueryCounter };
