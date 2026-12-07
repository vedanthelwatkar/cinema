'use strict';
// Counts queries issued through Sequelize. Used by list-endpoint tests to assert a fixed query
// count regardless of page size (no N+1). The hook is afterQuery: Sequelize sets `query.sql`
// inside run(), so on beforeQuery the text is still empty. afterQuery runs in a `finally`, so a
// failed query is counted too.
let seq = 0;

function startQueryCounter(sequelize) {
  const name = `queryCounter${++seq}`;
  const sqls = [];
  sequelize.addHook('afterQuery', name, (options, query) => {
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
      sequelize.removeHook('afterQuery', name);
      return sqls.length;
    },
  };
}

module.exports = { startQueryCounter };
