const CHANGELOG = [
    {
        date: '2026-12-10',
        text: 'The app is your map and pen, not your strategist: the picker no longer says what each answer would leave or which question splits best, and the die is gone (roll your own – for Spotty Memory you tap the category it picked). An answered question leaves just its line and shading on the map; "Go to it" shows where it was asked from. And a tap beside a station\'s popup puts the popup away but keeps the hiding zone – a second tap puts that away too',
    },
    {
        date: '2026-12-10',
        text: 'Fixed: after an update, a device could be left with the map and nothing else (it had the new page but still held scripts of the version before). Updates now always arrive whole. And should the app not be able to start, it says why and offers to try again instead of showing an empty map',
    },
    {
        date: '2026-12-10',
        text: 'Rebuilt from the ground up for playing on a phone. All 80 questions of the game are there, sorted by category and game size: pick one, ask (the text for the hider is copied for you), then tap the answer. The map greys out what is ruled out and counts the stations that are still possible',
    },
    {
        date: '2026-12-10',
        text: 'A thermometer is started where you are and asked where you arrive; the answer timer, Veto, Randomize and "cannot answer" are built in, and so are the curses that touch questions. The Game page runs the round: hiding time, the hider\'s clock with pauses for late answers, time bonus, results',
    },
    {
        date: '2026-12-10',
        text: 'Stations page with everything that is still possible; a station can be ruled out by hand. Places the questions use (museums, parks, hospitals …) can be shown on the map, marked as "does not count" or added when one is missing. The map maker now sets the game size and which administrative divisions the game uses',
    },
    {
        date: '2026-12-10',
        text: "A big network no longer slows the map down: transit lines, stations and the play area are painted in one go instead of as thousands of single shapes – panning and zooming all of a city's lines stays smooth, also on a phone",
    },
    {
        date: '2026-12-10',
        text: 'Hiders can look at the map of the running game without the password – play area, lines and stations, none of the questions. Click a station to see whether it is inside the play area and to copy its exact coordinates',
    },
    {
        date: '2026-12-10',
        text: 'Stations: a click shows all lines that stop there; during a game it sets the radius centre exactly on the station',
    },
    {
        date: '2026-12-10',
        text: 'The map buttons (location, layers, boundaries, map style, print) are folded into one ⚙ menu; the +/- zoom buttons are gone (mouse wheel, pinch or double click)',
    },
    {
        date: '2026-12-10',
        text: 'Removing a question – or all of them – asks for confirmation first',
    },
    {
        date: '2026-12-10',
        text: 'Two modes: build and save maps in the 🛠 map maker, play the shared game in ▶ Play. A game is started on a saved map; its map can be swapped for a corrected one without losing any question',
    },
    {
        date: '2026-12-10',
        text: 'Saving a map fetches everything a game on it can ask for (POI layers, "nearest" data, stations, admin levels) to the server in advance – with progress, and retries for what fails',
    },
    {
        date: '2026-12-10',
        text: 'Transit Lines: lines that fail in a bulk download are retried automatically once the others are through; parts of lines and stations outside the play area are drawn grey',
    },
    {
        date: '2026-12-10',
        text: 'The app now always runs with its own server: the browser-only mode and the 🔗 share link are gone',
    },
    {
        date: '2026-12-10',
        text: 'Transit Lines: after choosing a city, all its rail lines (subway, S-Bahn, tram, trains) are listed with a checkbox each – tick to draw, untick to remove',
    },
    {
        date: '2026-12-10',
        text: 'Self-hosting: a server that caches all OSM lookups (fast reloads, no more 502s) and stores one shared password-protected game, synced live between devices',
    },
    {
        date: '2026-12-10',
        text: 'Transit Lines: every line now shows its stations as dots (hover or tap for the name); lines that fail to load can be retried',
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
