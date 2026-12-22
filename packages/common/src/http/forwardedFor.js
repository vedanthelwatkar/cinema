'use strict';
// Some proxies (IIS ARR) write "ip:port" into X-Forwarded-For. With the port kept, every TCP
// connection would look like another client to the rate limiters and the login throttle, and audit
// rows would carry ports. Strip it before anything reads req.ip.

/** "1.2.3.4:5678" → "1.2.3.4"; "[2001:db8::1]:443" → "2001:db8::1"; anything else unchanged. */
function withoutPort(address) {
  const a = address.trim();
  const v6 = /^\[([0-9a-f:.]+)\](?::\d+)?$/i.exec(a);
  if (v6) return v6[1];
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(a);
  return v4 ? v4[1] : a;
}

function forwardedForWithoutPorts() {
  return function forwardedFor(req, res, next) {
    const h = req.headers['x-forwarded-for'];
    if (h) req.headers['x-forwarded-for'] = h.split(',').map(withoutPort).join(', ');
    next();
  };
}

module.exports = { forwardedForWithoutPorts, withoutPort };
