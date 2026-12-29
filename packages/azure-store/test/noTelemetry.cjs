// Azurite 3.38 eagerly requires Application Insights even with --disableTelemetry.
// Preload only in the emulator child. Fail closed if it ever tries to use the SDK.
if (!process.argv.includes('--disableTelemetry')) throw Error('Expected --disableTelemetry');
const fromAzurite = require('node:module').createRequire(require.resolve('azurite/package.json'));
require.cache[fromAzurite.resolve('applicationinsights')] = {
  loaded: true,
  exports: new Proxy({}, { get() { throw Error('Unexpected Azurite telemetry access'); } }),
};
