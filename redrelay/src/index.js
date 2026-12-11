"use strict";

const config = require("./config");
const security = require("./security");
const telemetry = require("./telemetry");
const { BackupManager } = require("./backup-manager");
const { RedisManager } = require("./redis-manager");
const { HubUplink } = require("./uplink");

module.exports = {
  AGENT_VERSION: config.AGENT_VERSION,
  config, security, telemetry, BackupManager, RedisManager, HubUplink
};
