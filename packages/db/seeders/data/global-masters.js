'use strict';
// Platform master data. Global (no TenantId). Currencies, time zones, countries, states and cities are
// the client's own rows with the client's ids (D100); a row without an id is one we added.

// [id, code, name, symbol]
const currencies = [
  [1, 'AED', 'UAE Dirham', 'د.إ'],
  [2, 'EUR', 'Euro', '€'],
  [3, 'GBP', 'British Pound', '£'],
  [4, 'INR', 'Indian Rupee', '₹'],
  [5, 'SGD', 'Singapore Dollar', 'S$'],
  [6, 'USD', 'US Dollar', '$'],
].map(([CurrencyId, CurrencyCode, CurrencyName, CurrencySymbol]) => ({
  CurrencyId,
  CurrencyCode,
  CurrencyName,
  CurrencySymbol,
  DecimalPlaces: 2,
}));

// [id, IANA name, name, abbreviation, offset in minutes, Windows zone]
const timeZones = [
  [1, 'America/New_York', 'US Eastern Time', 'EST', -300, 'Eastern Standard Time'],
  [2, 'Asia/Dubai', 'UAE Standard Time', 'GST', 240, 'Arabian Standard Time'],
  [3, 'Asia/Kolkata', 'India Standard Time', 'IST', 330, 'India Standard Time'],
  [4, 'Asia/Singapore', 'Singapore Standard Time', 'SGT', 480, 'Singapore Standard Time'],
  [5, 'Europe/London', 'UK Greenwich Mean Time', 'GMT', 0, 'GMT Standard Time'],
  [null, 'UTC', 'Coordinated Universal Time (UTC)', 'UTC', 0, 'UTC'],
].map(
  ([TimeZoneId, TimeZoneCode, TimeZoneName, TimeZoneAbbreviation, UTCOffsetMinutes, WindowsTimeZoneId]) => ({
    ...(TimeZoneId ? { TimeZoneId } : {}),
    TimeZoneCode,
    TimeZoneName,
    TimeZoneAbbreviation,
    UTCOffsetMinutes,
    WindowsTimeZoneId,
  }),
);

const languages = [
  ['en', 'English', 'English'],
  ['hi', 'Hindi', 'हिन्दी'],
  ['mr', 'Marathi', 'मराठी'],
  ['ta', 'Tamil', 'தமிழ்'],
  ['te', 'Telugu', 'తెలుగు'],
  ['kn', 'Kannada', 'ಕನ್ನಡ'],
  ['ml', 'Malayalam', 'മലയാളം'],
  ['bn', 'Bengali', 'বাংলা'],
  ['gu', 'Gujarati', 'ગુજરાતી'],
  ['pa', 'Punjabi', 'ਪੰਜਾਬੀ'],
  ['or', 'Odia', 'ଓଡ଼ିଆ'],
  ['as', 'Assamese', 'অসমীয়া'],
  ['ur', 'Urdu', 'اردو'],
  ['bho', 'Bhojpuri', 'भोजपुरी'],
].map(([Code, Name, NativeName]) => ({ Code, Name, NativeName }));

// [id, name, ISO 2, ISO 3, phone, currency, time zone, nationality, date format]
const countries = [
  [1, 'United States', 'US', 'USA', '+1', 'USD', 'America/New_York', 'American', 'MM-DD-YYYY'],
  [2, 'United Arab Emirates', 'AE', 'ARE', '+971', 'AED', 'Asia/Dubai', 'Emirati', 'DD-MM-YYYY'],
  [3, 'India', 'IN', 'IND', '+91', 'INR', 'Asia/Kolkata', 'Indian', 'DD-MM-YYYY'],
  [4, 'Singapore', 'SG', 'SGP', '+65', 'SGD', 'Asia/Singapore', 'Singaporean', 'DD-MM-YYYY'],
  [5, 'United Kingdom', 'GB', 'GBR', '+44', 'GBP', 'Europe/London', 'British', 'DD-MM-YYYY'],
].map(
  ([
    CountryId,
    CountryName,
    ISOAlpha2Code,
    ISOAlpha3Code,
    PhoneCode,
    currency,
    timeZone,
    Nationality,
    DateFormat,
  ]) => ({
    CountryId,
    CountryName,
    ISOAlpha2Code,
    ISOAlpha3Code,
    PhoneCode,
    Nationality,
    DateFormat,
    TimeFormat: '24H',
    currency,
    timeZone,
    language: 'en',
  }),
);

// India. [id, name, code, LGD code, GST code]; the client's codes (Telangana is TS).
const UNION_TERRITORIES = new Set(['AN', 'CH', 'DH', 'DL', 'JK', 'LA', 'LD', 'PY']);
const states = [
  [1, 'Andaman and Nicobar Islands', 'AN', 35, '35'],
  [2, 'Andhra Pradesh', 'AP', 28, '37'],
  [3, 'Arunachal Pradesh', 'AR', 12, '12'],
  [4, 'Assam', 'AS', 18, '18'],
  [5, 'Bihar', 'BR', 10, '10'],
  [6, 'Chhattisgarh', 'CG', 22, '22'],
  [7, 'Chandigarh', 'CH', 4, '04'],
  [8, 'Dadra and Nagar Haveli and Daman and Diu', 'DH', 38, '26'],
  [9, 'Delhi', 'DL', 7, '07'],
  [10, 'Goa', 'GA', 30, '30'],
  [11, 'Gujarat', 'GJ', 24, '24'],
  [12, 'Himachal Pradesh', 'HP', 2, '02'],
  [13, 'Haryana', 'HR', 6, '06'],
  [14, 'Jharkhand', 'JH', 20, '20'],
  [15, 'Jammu and Kashmir', 'JK', 1, '01'],
  [16, 'Karnataka', 'KA', 29, '29'],
  [17, 'Kerala', 'KL', 32, '32'],
  [18, 'Ladakh', 'LA', 37, '38'],
  [19, 'Lakshadweep', 'LD', 31, '31'],
  [20, 'Maharashtra', 'MH', 27, '27'],
  [21, 'Meghalaya', 'ML', 17, '17'],
  [22, 'Manipur', 'MN', 14, '14'],
  [23, 'Madhya Pradesh', 'MP', 23, '23'],
  [24, 'Mizoram', 'MZ', 15, '15'],
  [25, 'Nagaland', 'NL', 13, '13'],
  [26, 'Odisha', 'OD', 21, '21'],
  [27, 'Punjab', 'PB', 3, '03'],
  [28, 'Puducherry', 'PY', 34, '34'],
  [29, 'Rajasthan', 'RJ', 8, '08'],
  [30, 'Sikkim', 'SK', 11, '11'],
  [31, 'Tamil Nadu', 'TN', 33, '33'],
  [32, 'Tripura', 'TR', 16, '16'],
  [33, 'Telangana', 'TS', 36, '36'],
  [34, 'Uttarakhand', 'UK', 5, '05'],
  [35, 'Uttar Pradesh', 'UP', 9, '09'],
  [36, 'West Bengal', 'WB', 19, '19'],
].map(([StateId, StateName, StateCode, LGDStateCode, GSTStateCode]) => ({
  StateId,
  StateName,
  StateCode,
  LGDStateCode,
  GSTStateCode,
  StateType: UNION_TERRITORIES.has(StateCode) ? 'UNION TERRITORY' : 'STATE',
}));

// The main cities only; the client's full list (5,050 local bodies) is loaded separately.
// [state, id, name, LGD body code, LGD body type, census 2011 code, main PIN, major, name before D100]
const cities = [
  ['PB', 215, 'Amritsar', 248273, 4, '800252', '143001', false],
  ['PB', 269, 'Ludhiana', 248338, 4, '800196', '141001', false],
  ['UK', 354, 'Dehradun', 248430, 4, '800309', '248001', false],
  ['HR', 459, 'Gurugram', 248576, 4, '800429', '122001', false],
  ['UP', 749, 'Ghaziabad', 248988, 4, '800734', '201001', false],
  ['UP', 974, 'Lucknow', 249234, 4, '800951', '226001', false],
  ['UP', 1020, 'Kanpur', 249286, 4, '801005', '208001', false],
  ['BR', 1324, 'Patna', 249650, 4, '801373', '800001', false],
  ['AS', 1458, 'Guwahati', 249854, 4, '801627', '781001', false],
  ['WB', 1630, 'Kolkata', 250299, 4, '801742', '700001', true],
  ['JH', 1644, 'Ranchi', 250413, 4, '801794', '834001', false],
  ['OD', 1695, 'Bhubaneswar', 250520, 4, '801859', '751001', false],
  ['CG', 1811, 'Raipur', 250653, 4, '802034', '492001', false],
  ['MP', 2022, 'Indore', 250901, 4, '802273', '452001', false],
  ['MP', 2064, 'Bhopal', 250946, 4, '802312', '462001', false],
  ['GJ', 2166, 'Ahmadabad', 251096, 4, '802484', '380001', true, 'Ahmedabad'],
  ['GJ', 2248, 'Vadodara', 251209, 4, '802596', '390001', false],
  ['GJ', 2258, 'Surat', 251231, 4, '802629', '395001', false],
  ['MH', 2341, 'Nagpur', 251362, 4, '802710', '440001', false],
  ['MH', 2388, 'Aurangabad', 251428, 4, '802765', '431001', false, 'Chhatrapati Sambhajinagar'],
  ['MH', 2400, 'Nashik', 251442, 4, '802776', '422001', false],
  ['MH', 2410, 'Thane', 251471, 4, '802787', '400601', false],
  ['MH', 2411, 'Navi Mumbai', 251472, 4, '802788', '400703', false],
  ['MH', 2439, 'Pune', 251530, 4, '802814', '411001', true],
  ['TS', 2527, 'Hyderabad', 251664, 4, '802918', '500001', true],
  ['AP', 2547, 'Visakhapatnam', 251719, 4, '802947', '530001', false],
  ['AP', 2566, 'Vijayawada Municipal Corporation', 251746, 4, '802969', '520001', false, 'Vijayawada'],
  ['KA', 2797, 'Mysuru', 252045, 4, '803194', '570001', false],
  ['GA', 2808, 'City Corporation Panaji', 252071, 4, '803243', '403001', false, 'Panaji'],
  ['KL', 2831, 'Kozhikode', 252160, 4, '803267', '673001', false],
  ['KL', 2853, 'Kochi', 252220, 4, '803288', '682001', false],
  ['KL', 2878, 'Thiruvananthapuram', 252260, 4, '803312', '695001', false],
  ['TN', 3147, 'Coimbatore', 252653, 4, '803984', '641001', false],
  ['TN', 3346, 'Madurai', 252889, 4, '803754', '625001', false],
  ['PY', 3517, 'Pondicherry', 253094, 5, '804036', '605001', false, 'Puducherry'],
  ['CH', 3996, 'Chandigarh', 276386, 4, '800286', '160017', false],
  ['UP', 4804, 'Noida', 301210, 6, null, '201301', false],
  ['RJ', 4960, 'Jaipur', 303088, 4, null, '302001', false],
].map(
  ([
    state,
    CityId,
    CityName,
    LGDLocalBodyCode,
    LGDLocalBodyTypeCode,
    Census2011Code,
    Pincode,
    IsMajorCity,
    was,
  ]) => ({
    state,
    was,
    CityId,
    CityName,
    LGDLocalBodyCode,
    LGDLocalBodyTypeCode,
    Census2011Code,
    Pincode,
    IsMajorCity,
  }),
);
// Ours: four cities the client's list only has under official body names ("Greater Mumbai", five
// Bengaluru corporations ...), which no customer would look for (Q46).
const ownCities = [
  ['MH', 'Mumbai', 'MUM', '400001'],
  ['DL', 'New Delhi', 'DEL', '110001'],
  ['KA', 'Bengaluru', 'BLR', '560001'],
  ['TN', 'Chennai', 'CHE', '600001'],
].map(([state, CityName, CityCode, Pincode]) => ({ state, CityName, CityCode, Pincode, IsMajorCity: true }));

const genres = [
  'Action',
  'Adventure',
  'Animation',
  'Biography',
  'Comedy',
  'Crime',
  'Documentary',
  'Drama',
  'Family',
  'Fantasy',
  'Historical',
  'Horror',
  'Musical',
  'Mystery',
  'Romance',
  'Sci-Fi',
  'Sports',
  'Thriller',
].map((Name, i) => ({ Name, SortOrder: i + 1 }));

// CBFC certificates (India)
const censorRatings = [
  ['U', 'Universal', null, 'Unrestricted public exhibition'],
  ['UA', 'Parental guidance', null, 'Unrestricted, parental guidance for children'],
  ['UA 7+', 'UA 7+', 7, 'Parental guidance for children below 7'],
  ['UA 13+', 'UA 13+', 13, 'Parental guidance for children below 13'],
  ['UA 16+', 'UA 16+', 16, 'Parental guidance for children below 16'],
  ['A', 'Adults only', 18, 'Restricted to adults'],
  ['S', 'Specialised audiences', null, 'Restricted to members of a profession or class'],
].map(([Code, Name, MinAge, Description], i) => ({ Code, Name, MinAge, Description, SortOrder: i + 1 }));

const movieFormats = [
  ['2D', '2D', false],
  ['3D', '3D', true],
  ['IMAX', 'IMAX', false],
  ['4DX', '4DX', false],
].map(([Code, Name, Is3D], i) => ({ Code, Name, Is3D, SortOrder: i + 1 }));

const soundFormats = [
  ['STEREO', 'Stereo'],
  ['DOLBY_5_1', 'Dolby 5.1'],
  ['DOLBY_7_1', 'Dolby 7.1'],
  ['DOLBY_ATMOS', 'Dolby Atmos'],
  ['DTS_X', 'DTS:X'],
].map(([Code, Name], i) => ({ Code, Name, SortOrder: i + 1 }));

const codeName = (rows) => rows.map(([Code, Name], i) => ({ Code, Name, SortOrder: i + 1 }));

const projectionTypes = codeName([
  ['DCI', 'DCI'],
  ['NON_DCI', 'Non-DCI'],
]);

const filmIndustries = codeName([
  ['HINDI', 'Hindi (Bollywood)'],
  ['ENGLISH', 'English (Hollywood)'],
  ['TELUGU', 'Telugu (Tollywood)'],
  ['TAMIL', 'Tamil (Kollywood)'],
  ['MALAYALAM', 'Malayalam (Mollywood)'],
  ['KANNADA', 'Kannada (Sandalwood)'],
  ['MARATHI', 'Marathi'],
  ['BENGALI', 'Bengali'],
  ['PUNJABI', 'Punjabi'],
  ['GUJARATI', 'Gujarati'],
  ['OTHER', 'Other'],
]);

// IfscPrefix = the first four letters of the bank's IFSC codes.
const banks = [
  ['SBI', 'State Bank of India', 'SBIN'],
  ['HDFC', 'HDFC Bank', 'HDFC'],
  ['ICICI', 'ICICI Bank', 'ICIC'],
  ['AXIS', 'Axis Bank', 'UTIB'],
  ['KOTAK', 'Kotak Mahindra Bank', 'KKBK'],
  ['PNB', 'Punjab National Bank', 'PUNB'],
  ['BOB', 'Bank of Baroda', 'BARB'],
  ['CANARA', 'Canara Bank', 'CNRB'],
  ['UNION', 'Union Bank of India', 'UBIN'],
  ['INDUSIND', 'IndusInd Bank', 'INDB'],
  ['YES', 'Yes Bank', 'YESB'],
  ['IDFC', 'IDFC First Bank', 'IDFB'],
].map(([Code, Name, IfscPrefix], i) => ({ Code, Name, IfscPrefix, SortOrder: i + 1 }));

const paymentGateways = codeName([
  ['RAZORPAY', 'Razorpay'],
  ['PAYU', 'PayU'],
  ['CASHFREE', 'Cashfree'],
  ['CCAVENUE', 'CCAvenue'],
  ['PAYTM', 'Paytm'],
  ['BILLDESK', 'BillDesk'],
  ['JUSPAY', 'Juspay'],
]);

const unitsOfMeasure = [
  ['PCS', 'Pieces', 'COUNT', 1, true],
  ['G', 'Gram', 'MASS', 1, true],
  ['KG', 'Kilogram', 'MASS', 1000, false],
  ['ML', 'Millilitre', 'VOLUME', 1, true],
  ['L', 'Litre', 'VOLUME', 1000, false],
].map(([Code, Name, Dimension, ToBaseFactor, IsBase]) => ({ Code, Name, Dimension, ToBaseFactor, IsBase }));

module.exports = {
  currencies,
  timeZones,
  languages,
  countries,
  states,
  cities,
  ownCities,
  genres,
  censorRatings,
  movieFormats,
  soundFormats,
  projectionTypes,
  filmIndustries,
  banks,
  paymentGateways,
  unitsOfMeasure,
};
