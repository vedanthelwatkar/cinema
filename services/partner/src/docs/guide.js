'use strict';
// Partner guide shown above the generated reference on /api/partner/docs. The Node example is
// the real, tested file in examples/. Written for the partner's engineers.
const fs = require('node:fs');
const path = require('node:path');

const esc = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pre = (text) => `<pre><code>${esc(text.trim())}</code></pre>`;

/** Known-good values: partners check their own implementation against these (tested). */
const TEST_VECTOR = Object.freeze({
  keyId: 'pk_test_example',
  secret: 'example-signing-secret',
  timestamp: '2027-01-15T10:00:00Z',
  method: 'POST',
  path: '/api/partner/v1/holds',
  body: '{"showId":1,"seatIds":[101,102]}',
  signature: '943e0ff8a1a2e60a434034fdca7e889646e1de4637a2dac25e08d8653f9ec001',
});

const CURL = `
KEY_ID='pk_test_example'
SECRET='example-signing-secret'
REQ_PATH='/api/partner/v1/holds'
BODY='{"showId":1,"seatIds":[101,102]}'
TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)
BODY_HASH=$(printf '%s' "$BODY" | openssl dgst -sha256 -hex | sed 's/^.* //')
SIGNATURE=$(printf '%s\\n%s\\n%s\\n%s' "$TIME" POST "$REQ_PATH" "$BODY_HASH" \\
  | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')

curl -X POST "https://api.example.com$REQ_PATH" \\
  -H "X-Api-Key: $KEY_ID" -H "X-Timestamp: $TIME" -H "X-Signature: $SIGNATURE" \\
  -H 'Idempotency-Key: 11111111-2222-4333-8444-555555555555' \\
  -H 'Content-Type: application/json' -d "$BODY"
`;

const ENDPOINTS = [
  ['GET', '/cinemas', 'Cinemas you can sell for'],
  ['GET', '/movies?cityId=&date=', 'Movies with open shows'],
  ['GET', '/shows?cinemaId=&date=', 'Shows with format, language and price per seat category'],
  ['GET', '/shows/:showId/seats', 'Seat map with live availability'],
  ['POST', '/holds', 'Hold seats; returns the hold id, its expiry and the price with tax breakup'],
  ['DELETE', '/holds/:holdId', 'Release a hold'],
  ['POST', '/holds/:holdId/confirm', 'Confirm the booking with your reference and the exact amount in paise'],
  ['GET', '/bookings/:bookingCode', 'Booking status'],
  ['POST', '/bookings/:bookingCode/cancel', 'Cancel, under the agreed rules'],
  ['GET', '/changes?since=', 'Shows created, changed or cancelled since a cursor'],
];

function partnerGuide() {
  const nodeExample = fs.readFileSync(path.resolve(__dirname, '../../examples/signRequest.js'), 'utf8');
  const v = TEST_VECTOR;
  return `<h2>Partner guide</h2>
<p><b>Draft.</b> The booking endpoints below are planned and not live yet; their fields may still change. An endpoint is available once it appears under Operations on this page.</p>
<h3>Your key</h3>
<p>You receive a key id and a signing secret. The secret is shown once: store it in a secret manager and never put it in a browser or mobile app. Send every request from your server over HTTPS.</p>
<h3>Sign every request</h3>
<ol>
<li>Take the SHA-256 hash of the request body as lower-case hex. With no body, hash the empty string.</li>
<li>Join these four values with a newline: the timestamp, the method in upper case, the path with its query string exactly as sent, and the body hash.</li>
<li>Compute HMAC-SHA256 of that text with your secret, as lower-case hex.</li>
<li>Send the result in <code>X-Signature</code>, with <code>X-Api-Key</code> (your key id) and <code>X-Timestamp</code> (UTC, like <code>2027-01-15T10:00:00Z</code>).</li>
</ol>
<p>The timestamp must be within 5 minutes of our clock. Every authentication failure returns the same 401 response.</p>
<h4>Node.js</h4>
${pre(nodeExample)}
<h4>Shell (for testing)</h4>
${pre(CURL)}
<h4>Check your implementation</h4>
<p>With key id <code>${v.keyId}</code>, secret <code>${v.secret}</code> and timestamp <code>${v.timestamp}</code>, <code>${v.method} ${v.path}</code> with this body:</p>
${pre(v.body)}
<p>must give this signature:</p>
${pre(v.signature)}
<h3>Retries</h3>
<p>Send an <code>Idempotency-Key</code> header (a UUID) with every POST and DELETE. If you get no answer, repeat the same request with the same key: you get the original result, never a second booking. The same key with a different body returns 409 <code>IDEMPOTENCY_KEY_REUSED</code>. Sign each retry again with a new timestamp.</p>
<p>On 429 or 503, wait for the number of seconds in <code>Retry-After</code>, then retry.</p>
<h3>Booking flow (planned)</h3>
<p>Hold the seats, collect payment, then confirm before the hold expires. The amount you confirm must equal the total returned with the hold, otherwise the answer is 409 <code>PRICE_MISMATCH</code>. If any requested seat has gone, the hold fails with 409 <code>SEATS_UNAVAILABLE</code> and no seat is held.</p>
<table><thead><tr><th>Method</th><th>Path under /api/partner/v1</th><th>Purpose</th></tr></thead><tbody>
${ENDPOINTS.map(([m, p, t]) => `<tr><td>${m}</td><td><code>${esc(p)}</code></td><td>${esc(t)}</td></tr>`).join('\n')}
</tbody></table>`;
}

module.exports = { partnerGuide, TEST_VECTOR, CURL };
