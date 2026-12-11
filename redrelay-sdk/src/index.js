"use strict";

const { RedRelayClient, SDK_VERSION } = require("./client");
const { RedRelayIORedis } = require("./ioredis-adapter");

module.exports = {
  RedRelayClient,
  RedRelayIORedis,
  SDK_VERSION
};
