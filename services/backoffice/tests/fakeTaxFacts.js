'use strict';
// What the one statement of @cbp/tax/ticket answers, from the rows of a fake DB. The statement itself runs in
// clientProcedures.int.test.js.
const isTaxFacts = (sql) => /AS Languages/.test(sql);

function taxFacts(M, { tenantId, cinemaId, movieId, languageId }) {
  const own = (model, id) => M[model].rows.find((r) => r.TenantId === tenantId && r.Id === id);
  const any = (model, id) => M[model].rows.find((r) => r.Id === id);
  const cinema = own('Cinema', cinemaId);
  const movie = own('Movie', movieId);
  const links = M.MovieLanguage.rows.filter(
    (r) =>
      movie &&
      r.TenantId === tenantId &&
      r.MovieId === movieId &&
      (languageId === null || r.LanguageId === languageId),
  );
  const LanguageId = links[0]?.LanguageId ?? null;
  return [
    {
      CinemaId: cinema?.Id ?? null,
      StateId: cinema?.StateId ?? null,
      BusinessDayStartHour: cinema?.BusinessDayStartHour ?? null,
      GstStateCode: any('State', cinema?.StateId)?.GstStateCode ?? null,
      IanaName: any('TimeZone', cinema?.TimeZoneId)?.IanaName ?? null,
      MovieId: movie?.Id ?? null,
      Languages: links.length,
      LanguageId,
      LanguageCode: any('Language', LanguageId)?.Code ?? null,
    },
  ];
}

module.exports = { isTaxFacts, taxFacts };
