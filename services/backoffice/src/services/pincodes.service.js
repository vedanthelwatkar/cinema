'use strict';
// PIN code lookup for the address forms (docs/backoffice.md → PIN code lookup, D103). Shared lists: the same for
// every company, so no tenant filter. Only what the client has reviewed counts: every row on the
// way (PIN, area, mapping, district, state) must be active.
const { getSequelize, QueryTypes } = require('@cbp/db');
const { pageResult } = require('@cbp/common/pagination');

// PIN codes are India's: the country leads the unique index (CountryId, PINCode).
// An area has one active mapping (UQ_PostalAreaMapping_PostalAreaId_Active), so one row per area.
const COUNT_SQL = `
SELECT COUNT(*) AS total
  FROM Master.Country n
  JOIN Master.PostalCode p ON p.CountryId = n.CountryId AND p.PINCode = CAST(:pin AS CHAR(6)) AND p.IsActive = 1
  JOIN Master.PostalArea a ON a.PostalCodeId = p.PostalCodeId AND a.IsActive = 1
  JOIN Master.PostalAreaMapping m ON m.PostalAreaId = a.PostalAreaId AND m.IsActive = 1
  JOIN Master.District d ON d.DistrictId = m.DistrictId AND d.IsActive = 1
  JOIN Master.State s ON s.StateId = d.StateId AND s.IsActive = 1
 WHERE n.ISOAlpha2Code = 'IN';`;

const AREAS_SQL = `
SELECT a.PostalAreaId AS id, a.AreaName AS name, v.VillageName AS villageName,
       s.StateId AS stateId, s.StateName AS stateName,
       d.DistrictId AS districtId, d.DistrictName AS districtName,
       c.CityId AS cityId, c.CityName AS cityName
  FROM Master.Country n
  JOIN Master.PostalCode p ON p.CountryId = n.CountryId AND p.PINCode = CAST(:pin AS CHAR(6)) AND p.IsActive = 1
  JOIN Master.PostalArea a ON a.PostalCodeId = p.PostalCodeId AND a.IsActive = 1
  JOIN Master.PostalAreaMapping m ON m.PostalAreaId = a.PostalAreaId AND m.IsActive = 1
  JOIN Master.District d ON d.DistrictId = m.DistrictId AND d.IsActive = 1
  JOIN Master.State s ON s.StateId = d.StateId AND s.IsActive = 1
  LEFT JOIN Master.City c ON c.CityId = m.CityId AND c.IsActive = 1
  LEFT JOIN Master.Village v ON v.VillageId = m.VillageId AND v.IsActive = 1
 WHERE n.ISOAlpha2Code = 'IN'
 ORDER BY a.AreaName, a.PostalAreaId
OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY;`;

function createPincodes() {
  return {
    /** The areas of a PIN code. A PIN we don't know is an empty page: the form is then filled by hand. */
    async areas(pin, query) {
      const read = (sql, replacements) =>
        getSequelize().query(sql, { replacements, type: QueryTypes.SELECT });
      const [{ total }] = await read(COUNT_SQL, { pin });
      const items = await read(AREAS_SQL, {
        pin,
        offset: (query.page - 1) * query.pageSize,
        limit: query.pageSize,
      });
      return pageResult(items, total, query);
    },
  };
}

module.exports = { createPincodes };
