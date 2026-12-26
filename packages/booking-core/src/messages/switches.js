'use strict';
// Which emails a company sends (D143): one row of TenantSetting per kind, '0' = off. Without a row a kind is on.
const { MESSAGE_KINDS } = require('@cbp/common/constants');

// The statements in queue.js and send.js build the same key: 'EMAIL_' + TemplateKey.
const settingKeyOf = (kind) => `EMAIL_${kind}`;
const SETTING_KEYS = Object.freeze(Object.values(MESSAGE_KINDS).map(settingKeyOf));
const isOn = (value) => value !== '0';
const valueOf = (enabled) => (enabled ? '1' : '0');

module.exports = { settingKeyOf, SETTING_KEYS, isOn, valueOf };
