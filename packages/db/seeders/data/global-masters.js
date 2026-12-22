'use strict';
// Platform master data for India. Global (no TenantId).

const currencies = [{ Code: 'INR', Name: 'Indian Rupee', Symbol: '₹', MinorUnits: 2 }];

const timeZones = [
  { IanaName: 'Asia/Kolkata', DisplayName: 'India Standard Time (IST)', UtcOffsetMinutes: 330 },
  { IanaName: 'UTC', DisplayName: 'Coordinated Universal Time (UTC)', UtcOffsetMinutes: 0 },
];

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

const countries = [
  {
    Name: 'India',
    Iso2: 'IN',
    Iso3: 'IND',
    PhoneCode: '+91',
    Nationality: 'Indian',
    currency: 'INR',
    timeZone: 'Asia/Kolkata',
    language: 'en',
    DateFormat: 'DD-MM-YYYY',
    TimeFormat: '24H',
  },
];

// [Name, Code, GST state code, IsUnionTerritory]
const states = [
  ['Andhra Pradesh', 'AP', '37', false],
  ['Arunachal Pradesh', 'AR', '12', false],
  ['Assam', 'AS', '18', false],
  ['Bihar', 'BR', '10', false],
  ['Chhattisgarh', 'CG', '22', false],
  ['Goa', 'GA', '30', false],
  ['Gujarat', 'GJ', '24', false],
  ['Haryana', 'HR', '06', false],
  ['Himachal Pradesh', 'HP', '02', false],
  ['Jharkhand', 'JH', '20', false],
  ['Karnataka', 'KA', '29', false],
  ['Kerala', 'KL', '32', false],
  ['Madhya Pradesh', 'MP', '23', false],
  ['Maharashtra', 'MH', '27', false],
  ['Manipur', 'MN', '14', false],
  ['Meghalaya', 'ML', '17', false],
  ['Mizoram', 'MZ', '15', false],
  ['Nagaland', 'NL', '13', false],
  ['Odisha', 'OD', '21', false],
  ['Punjab', 'PB', '03', false],
  ['Rajasthan', 'RJ', '08', false],
  ['Sikkim', 'SK', '11', false],
  ['Tamil Nadu', 'TN', '33', false],
  ['Telangana', 'TG', '36', false],
  ['Tripura', 'TR', '16', false],
  ['Uttar Pradesh', 'UP', '09', false],
  ['Uttarakhand', 'UK', '05', false],
  ['West Bengal', 'WB', '19', false],
  ['Andaman and Nicobar Islands', 'AN', '35', true],
  ['Chandigarh', 'CH', '04', true],
  ['Dadra and Nagar Haveli and Daman and Diu', 'DH', '26', true],
  ['Delhi', 'DL', '07', true],
  ['Jammu and Kashmir', 'JK', '01', true],
  ['Ladakh', 'LA', '38', true],
  ['Lakshadweep', 'LD', '31', true],
  ['Puducherry', 'PY', '34', true],
].map(([Name, Code, GstStateCode, IsUnionTerritory]) => ({ Name, Code, GstStateCode, IsUnionTerritory }));

// [state code, Name, Code, Pincode, IsMajorCity]
const cities = [
  ['MH', 'Mumbai', 'MUM', '400001', true],
  ['MH', 'Pune', 'PUN', '411001', true],
  ['MH', 'Nagpur', 'NAG', '440001', false],
  ['MH', 'Nashik', 'NSK', '422001', false],
  ['MH', 'Thane', 'THN', '400601', false],
  ['MH', 'Navi Mumbai', 'NVM', '400703', false],
  ['MH', 'Chhatrapati Sambhajinagar', 'AUR', '431001', false],
  ['DL', 'New Delhi', 'DEL', '110001', true],
  ['KA', 'Bengaluru', 'BLR', '560001', true],
  ['KA', 'Mysuru', 'MYS', '570001', false],
  ['TN', 'Chennai', 'CHE', '600001', true],
  ['TN', 'Coimbatore', 'CBE', '641001', false],
  ['TN', 'Madurai', 'MDU', '625001', false],
  ['TG', 'Hyderabad', 'HYD', '500001', true],
  ['WB', 'Kolkata', 'KOL', '700001', true],
  ['GJ', 'Ahmedabad', 'AMD', '380001', true],
  ['GJ', 'Surat', 'SUR', '395001', false],
  ['GJ', 'Vadodara', 'BRC', '390001', false],
  ['RJ', 'Jaipur', 'JAI', '302001', false],
  ['UP', 'Lucknow', 'LKO', '226001', false],
  ['UP', 'Kanpur', 'KNP', '208001', false],
  ['UP', 'Noida', 'NOI', '201301', false],
  ['UP', 'Ghaziabad', 'GZB', '201001', false],
  ['HR', 'Gurugram', 'GGN', '122001', false],
  ['CH', 'Chandigarh', 'CHD', '160017', false],
  ['KL', 'Kochi', 'COK', '682001', false],
  ['KL', 'Thiruvananthapuram', 'TRV', '695001', false],
  ['KL', 'Kozhikode', 'CCJ', '673001', false],
  ['MP', 'Bhopal', 'BHO', '462001', false],
  ['MP', 'Indore', 'IDR', '452001', false],
  ['BR', 'Patna', 'PAT', '800001', false],
  ['OD', 'Bhubaneswar', 'BBI', '751001', false],
  ['AS', 'Guwahati', 'GAU', '781001', false],
  ['AP', 'Visakhapatnam', 'VTZ', '530001', false],
  ['AP', 'Vijayawada', 'VJA', '520001', false],
  ['PB', 'Ludhiana', 'LDH', '141001', false],
  ['PB', 'Amritsar', 'ATQ', '143001', false],
  ['UK', 'Dehradun', 'DED', '248001', false],
  ['CG', 'Raipur', 'RPR', '492001', false],
  ['JH', 'Ranchi', 'RNC', '834001', false],
  ['GA', 'Panaji', 'PNJ', '403001', false],
  ['PY', 'Puducherry', 'PNY', '605001', false],
].map(([state, Name, Code, Pincode, IsMajorCity]) => ({ state, Name, Code, Pincode, IsMajorCity }));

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
