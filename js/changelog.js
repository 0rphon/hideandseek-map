const CHANGELOG = [
    {
        date: '2026-12-10',
        text: 'Transit Lines: after choosing a city, all its rail lines (subway, S-Bahn, tram, trains) are listed with a checkbox each – tick to draw, untick to remove',
    },
    {
        date: '2026-12-10',
        text: 'Self-hosting: optional server that caches all OSM lookups (fast reloads, no more 502s), stores one shared password-protected game synced live between devices, and keeps named preset maps',
    },
    {
        date: '2026-12-10',
        text: 'Transit Lines: every line now shows its stations as dots (hover or tap for the name); lines that fail to load can be retried',
    },
    {
        date: '2026-12-10',
        text: 'The map is saved automatically (in the browser, or on the server during a game) instead of living in the address bar; the 🔗 button still copies a share link, now including the game area',
    },
    {
        date: '2026-07-12',
        text: 'Transit Lines: trains and ferries can now be drawn too (e.g. Sydney T1, F1) – section renamed from Bus Routes',
    },
    {
        date: '2026-07-09',
        text: 'Postal codes now work in Switzerland, the USA and Australia (official swisstopo / US Census / ABS boundaries as fallback where OSM has none)',
    },
    {
        date: '2026-07-09',
        text: 'Game Area: define the allowed places (OSM boundary, radius or hand-drawn polygon); everything outside is dimmed and ignored by the station checker',
    },
    {
        date: '2026-07-09',
        text: 'Radius Questions: combine yes/no radius answers – the map shades out everything ruled out (donut view)',
    },
    {
        date: '2026-07-09',
        text: "Station Name Length checker: mark stations whose name length matches the hiders' answer. Station types (train, subway, tram, bus) are selectable",
    },
    {
        date: '2026-07-09',
        text: 'Live location: show your real position on the map (🎯 button)',
    },
    {
        date: '2026-07-08',
        text: 'many small changes, better support for small devices. Clear all feature.',
    },
    {
        date: '2026-05-25',
        text: 'Admin Division Checker: compare two map points for shared administrative zones',
    },
    { date: '2026-05-25', text: 'All tool sections are now collapsible' },
    {
        date: '2026-05-25',
        text: 'Bug fix: map clicks now always register correctly',
    },
    {
        date: '2026-05-25',
        text: 'Parks and Green Spaces split into separate layers',
    },
    { date: '2026-05-25', text: 'New layers: Airports and Airfields' },
    {
        date: '2026-05-25',
        text: 'City Boundary layer and colour-blind safe palette added',
    },
];

function renderChangelog() {
    const el = document.getElementById('changelogList');
    if (!el) return;
    el.innerHTML = CHANGELOG.map(
        (e) => `
        <div class="cl-entry">
            <span class="cl-date">${e.date}</span>
            <span class="cl-text">${e.text}</span>
        </div>`,
    ).join('');

    const lastDate = document.getElementById('changelogLastDate');
    if (lastDate && CHANGELOG.length) lastDate.textContent = CHANGELOG[0].date;
}
