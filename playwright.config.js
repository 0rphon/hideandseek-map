'use strict';

// Browser tests for the self-hosted setup: `npm run test:e2e`
// They start the real server binary (server/) against mock Overpass/Nominatim
// upstreams – see tests/e2e/harness.js. Nothing talks to the real OSM services.
module.exports = {
    testDir: 'tests/e2e',
    timeout: 90_000,
    expect: { timeout: 15_000 },
    workers: 2,
    fullyParallel: false,
    reporter: [['list']],
    outputDir: 'tests/.tmp/playwright',
    use: {
        viewport: { width: 1280, height: 800 },
        trace: 'retain-on-failure',
    },
};
