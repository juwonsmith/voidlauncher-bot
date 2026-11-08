// Preloaded with --require: points the bot's Telegram client at the local fake API instead of api.telegram.org.
const path = require("node:path");

const clientPath = path.join(process.env.BOT_DIR, "node_modules", "telegraf", "lib", "core", "network", "client.js");
const ApiClient = require(clientPath).default;
const callApi = ApiClient.prototype.callApi;

ApiClient.prototype.callApi = function (method, payload, options) {
  this.options.apiRoot = process.env.FAKE_TELEGRAM_ROOT;
  this.options.agent = undefined;
  return callApi.call(this, method, payload, options);
};
