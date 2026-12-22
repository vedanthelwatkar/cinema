'use strict';
const { bootService } = require('@cbp/common/http/bootService');
const { loadConfig } = require('./config');
const { createApp } = require('./app');

bootService({ name: 'partner', loadConfig, createApp });
