# Jet Lag Maps – Hide & Seek

> A phone-first companion for the seekers in [Jet Lag: The Game – Hide & Seek](https://store.nebula.tv/collections/jetlag/products/hideandseek): every question of the game, the shading on the map, the stations that are still possible, the clocks, the curses that touch questions – shared live between the seekers' phones. It stands in for the paper map and the pen, and for nothing else: what to ask, and where from, is for the seekers to work out.

This is a **self-hosted** fork of [cniehaus/hideandseek-map](https://github.com/cniehaus/hideandseek-map). The page is served by a small server of its own (`server/`, Rust) that caches all map data, stores the maps and holds the game – see [Running it](#running-it). Of the original, the idea and the transit-line loading remain; the question tools and the interface were rebuilt for playing on a phone.

You need the game itself to play: the app knows the names of the questions and what each costs, not the rulebook.

<p>
  <img src="docs/picker.jpg" width="195" alt="The picker: every question of a category" />
  <img src="docs/answer.jpg" width="195" alt="A question waiting for the hider's answer, with the answer clock" />
  <img src="docs/map.jpg" width="195" alt="The map after four answers: what is ruled out is shaded, the stations that are left stand out" />
  <img src="docs/stations.jpg" width="195" alt="The list of the stations that are still possible" />
</p>

---

## Playing

The server holds **one game at a time**. Someone starts it on a saved map with a name and a password; every seeker who enters the password has the same game on their phone, synced live. Anyone can reset the game without the password by typing its name into a confirmation dialog (the old game is archived, the saved maps stay).

The screen is the map. Two chips at the top say how many **stations are still possible** and what the **clock** of the round shows; the bar at the bottom opens the pages – _Questions_, _Stations_, _Game_, _More_ – as a sheet over the map (a column beside it on a wide screen).

### Asking a question

1. **Ask a question** opens the picker: the categories of the game size, and under each its questions, with your own side of each – your nearest museum, how far you are from the coast. What was asked before says how often (asking again costs the hider's cards again). The picker does not say which question is worth asking, and nothing is worked out before the answer is in: that is the game.
2. Tap one: its card is on the map, with the sentence, what it is measured to (_Your nearest: Museum für Naturkunde (1.2 km)_), the outline of what it asks about, the cards the hider draws and the time they have.
3. **Ask** copies the text for the hider – the sentence plus what they need to answer it (your nearest place, your distance, the places within reach) – and starts the answer clock.
4. Tap the hider's **answer**. Stations that cannot be it are ruled out, the part of the map where the hider cannot be is shaded, and a line tells how many are left. _Veto_, _Randomize_ (draws another question of the category for you) and _Can't answer_ are answers too.

Where the seekers are is the phone's location, or a **pin** you put on the map or on a station – also to try out "what if we asked from there". A location that is minutes old (underground) is called that.

Everything asked is on the **Questions** page: an answer can be corrected, a question hidden on the map or deleted (that asks first). On the map an answered question is the line it cut the map with and the shading behind it; **Go to it** brings the map to one and shows where it was asked from – its number, and for a thermometer the way travelled – until you tap the map. If the answers contradict each other – no station fits them all – the app says so instead of showing an empty map.

### The questions

| Category    | Small | Medium | Large | Worked out by the map                                                                                                                                                                   |
| ----------- | ----- | ------ | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Matching    | 20    | 20     | 20    | nearest airport, mountain, park, zoo, museum, hospital, … (12 kinds of places); the four administrative divisions; "would my train stop at your station"; length of the station's name  |
| Measuring   | 20    | 20     | 20    | distance to the same kinds of places, to a rail station, a high-speed line, a body of water, the coast, the national border and the borders of the 1st and 2nd division                 |
| Thermometer | 2     | 3      | 4     | started where you are; the app counts the distance and asks on arrival                                                                                                                  |
| Radar       | 10    | 10     | 10    | ¼ mi to 100 mi, and any distance you type                                                                                                                                               |
| Tentacles   | –     | 4      | 8     | museums, libraries, cinemas, hospitals within 1 mi; in a large game also zoos, aquariums, amusement parks and metro lines within 15 mi – the places within reach are the answer buttons |
| Photos      | 6     | 14     | 18    | noted with their longer answer time and a reminder of what the photo has to show                                                                                                        |

Three questions are beyond a map – the street or path, the landmass, sea level – and photos are for your eyes: these are asked, timed and logged like the others, and you rule out stations by hand.

Distances are the rulebook's miles, with kilometres beside them.

**How a station is ruled out.** The hider is somewhere within the hiding zone of their station (¼ mi, ½ mi in a large game, around all stops of the station). A station stays possible as long as _every_ answer could have been given from _somewhere_ in its zone – so a station on the edge of a radar circle or on a border is kept, never ruled out on a guess.

### Stations

The **Stations** page lists what is still possible and what is ruled out, with the question that did it; search by name or line. A tap on a station – in the list or on the map – shows its lines, its hiding zone and its exact coordinates, and lets you **rule it out by hand**, put it back, or say **"we are here"** to ask the next question from it. Tap beside the popup and it is out of the way while the hiding zone stays on the map; a second tap puts that away too.

### Places

Half the questions compare distances to places, and what counts as a museum or a park comes from OpenStreetMap – which will not always agree with the maps app in your hand. On the **More** page every kind can be shown on the map and listed. A place can be marked **"doesn't count"**, and a **missing place added** with a tap on the map; both are part of the game, apply to every question (also those already answered) and reach every seeker.

### The round and curses

The **Game** page runs the round: the hiding period of the game size, then the hider's clock. The clock stands still while an answer is overdue and while you pause it by hand; _Found!_ stops it, the hider's time bonus is added, and the result is kept in a table of the rounds played. A new round starts with nothing asked – the corrected places stay.

The curses that change what may be asked are kept track of: questions or whole categories that are blocked (they are greyed out in the picker and cannot be asked), the category your die blocked – you are reminded to roll again after every question – and questions that cost a card more for a while. The dice are your own; the app has none.

### Hiders

**Hiders need no password.** Whoever opens the page without joining sees the _map_ of the running game – play area, transit lines, stations, the game size and its rules of thumb – exactly as the game was started, and nothing of what the seekers asked or found out. A tap on a station tells whether it lies **inside the play area** and gives its **exact coordinates** to copy.

---

## The map maker

A game is played on a saved map. **🛠 Map maker** builds one:

- **City** – found by name.
- **Game size** – small, medium or large: decides the questions, the hiding period, the hiding zone and the time for photos.
- **Play area** – administrative boundaries found by name, circles, or an outline drawn by hand; several add up. Everything outside is shaded, and lines and stations out there are grey.
- **Transit lines** – by number, or ticked in the list of **all rail lines of the city** (subway, S-Bahn / light rail, tram, regional and long-distance trains), a whole group at once if you like. Lines that fail to download are tried again automatically. Every station gets a dot; stops of several lines that belong together are one station.
- **Administrative divisions** – OpenStreetMap numbers its levels differently from country to country, so the map says which level is the game's 1st, 2nd, 3rd and 4th division. The app proposes them from what exists on the map (Berlin: the state, its districts, their neighbourhoods) and shows the names so you can check.

Saving stores the map on the server and **fetches everything a game on it can ask for** (see below), so nothing has to come from a public server in the middle of a game. The map of a running game is not edited in the game: correct it in the map maker and use _Change map …_ – all questions stay.

The **More** page has the map style, a colour-blind safe palette, km / miles, English / German and printing.

---

## Running it

```bash
git clone <this repository> && cd hideandseek-map
docker compose up -d --build     # → http://<host>:3133
```

The data directory (`/mnt/user/hideandseek` by default, override with `HS_DATA_DIR`) must exist and be writable by uid 99 / gid 100. It holds `game.json`, `presets/` (the saved maps), `archive/` (games that were reset) and `cache/`.

| Variable (`.env`)    | Default                               | Meaning                                                                                                                     |
| -------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `HS_HOST_PORT`       | `3133`                                | Host port                                                                                                                   |
| `HS_DATA_DIR`        | `/mnt/user/hideandseek`               | Host directory for the game, the saved maps and the cache                                                                   |
| `CACHE_TTL_DAYS`     | `30`                                  | Age after which cached OSM data is renewed (0 = never). Expired data is still served at once and renewed in the background. |
| `OVERPASS_ENDPOINTS` | overpass-api.de + two mirrors         | Comma-separated Overpass endpoints, tried in order                                                                          |
| `NOMINATIM_URL`      | `https://nominatim.openstreetmap.org` | Geocoder                                                                                                                    |

What the server does:

- **Cache for all OSM lookups.** Every Overpass and Nominatim request goes through the server and is stored on disk. A line or a kind of place is fetched from the public servers once (with retries and fallback between servers) and is instant afterwards – for every device, also after a reload.
- **Saved maps.** What the map maker stores: city, game size, play area, transit lines, and which administrative level stands for which division.
- **One shared game**, started on a saved map, protected by a password, synced live. Edits made at the same time on two devices are merged.
- **The game's map for hiders.** `GET /api/game/map` hands out the map the game was started on (city, game size, play area, lines, divisions) without the password. It changes only when the game is put on another map – never with a question.
- **The app itself, whole or not at all.** The page is never cached, and it names each of its scripts and style sheets by content (`_v/<hash>/js/…`) – addresses that browsers and CDNs may keep for good. An update therefore reaches every device complete with the next load, whatever sits in between: Cloudflare, for one, tells browsers to keep `.js` and `.css` for four hours by default, which would otherwise leave a device with the new page and old scripts. If the app cannot start all the same, it says why instead of showing an empty map.
- **Reset without the password.** Anyone who can open the site can reset the running game by typing its name (like deleting a repository on GitHub). The old game is moved to `archive/`, not deleted. Saved maps are not touched.

There are no user accounts. The password only protects the questions and answers of the running game; its map, the saved maps and the reset are open to everyone who can reach the site, so put it behind something you trust (LAN, VPN, a tunnel with access rules) if that matters.

For development, run the server without Docker:

```bash
npm run serve    # = cd server && STATIC_DIR=.. DATA_DIR=$HOME/.local/share/hideandseek cargo run → http://localhost:8080
```

The server refuses to start when `DATA_DIR` lies inside `STATIC_DIR`, because everything below `STATIC_DIR` is served to everyone.

### Game data, fetched when a map is saved

Saving a map (and opening a saved one in the map maker) makes the server fetch, in the background, every lookup a game on that map can make:

- the list of the city's rail lines and every line on the map
- every kind of place the questions ask about (16 data sets: museums, parks, hospitals, rail stations, waters, the coast, high-speed lines, …) for the play area – or the whole city while there is none
- the administrative divisions: which levels exist, the outlines of the levels the game uses, and the national border
- the city and the boundaries of the play area, in both languages of the app

The map maker shows the progress (_Fetching game data … 12 / 31_), tries failed data sets again when the rest is through, and offers _Retry_ for what still fails. Fetching continues on the server when the page is closed. Whatever is missing during a game is fetched when a question needs it; the question says so while it waits, and offers a retry if that fails.

Not covered: map tiles come from the tile servers as usual.

**Large areas.** The data of the questions is only fetched for an area of at most 25,000 km² – a metropolitan region. For something like a whole country only the lines and boundaries are prepared (the map maker says so).

### Tests

```bash
npm install && npx playwright install chromium-headless-shell
npm run test:unit    # the question engine, the data sets, geometry, state merging, texts (Node)
npm run test:e2e     # real server binary + headless phone and desktop browsers, against mock OSM servers
cd server && cargo test
```

---

## How it is built

| What                   | With                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------- |
| Map                    | [Leaflet 1.9](https://leafletjs.com/); tiles from OpenStreetMap, CARTO, Esri, memomaps |
| Places, lines, borders | [Overpass API](https://overpass-api.de/), through the server's cache                   |
| Geocoding              | [Nominatim](https://nominatim.openstreetmap.org/), through the server's cache          |
| Server                 | Rust ([axum](https://github.com/tokio-rs/axum)), one static binary                     |

The front end has no build step, no bundler, no framework: HTML + CSS + plain scripts.

**The question engine** (`js/qengine.js`, pure functions, tested in Node) answers three things for any question: what the seekers' side of it is (their nearest museum, their division), which answers a hider at a given station could give, and the region of the map an answer leaves. The first two rule out stations; the third is what gets shaded. Distances are geodesic; nearest-place lookups go through a spatial index, so working an answer out over a few thousand stations and places takes milliseconds.

**Drawing.** A city's rail network is a lot of geometry – Berlin's 49 lines arrive as 11,666 ways with 102,379 points and 1,340 stations. Lines, stations, the play area, the shading and the marks of the questions are painted on two **canvas layers** (`js/mapcanvas.js`, `js/qpaint.js`): geometry is prepared once per zoom level, only what is in view is painted, and while the map moves the finished picture is shifted and scaled. A canvas takes no clicks, so `js/busroutes.js` works out itself which station or line is under the finger.

**The game state** is one small document (`js/statemerge.js`): the map (city, size, play area, lines, divisions) and lists of records – questions, stations ruled out by hand, curses, the round, corrected places, results. Each record carries its own time stamp, so changes made on two phones at the same moment are merged record by record instead of one overwriting the other.

```text
index.html, style.css   the shell and all styles (phone first)
langs/                  en.js, de.js – every text of the app
js/
  questions.js          the questions of the game: categories, sizes, costs, kinds of places
  qengine.js            what an answer means for a station and for the map (pure)
  qdata.js              places, waters, borders, divisions: from Overpass to what the engine uses
  qgame.js              the questions of the running game, verdicts per station
  qui.js                picker, the card on the map, answers, the Questions page
  qpaint.js             shading, outlines and marks on the canvas
  round.js              the round's clock, results, curses
  stations.js           the Stations page and the station popup
  places.js             the places of the map and the players' corrections
  divisions.js          which OSM level is which division
  busroutes.js, routestops.js, routecatalog.js, routepicker.js   transit lines and stations
  gamezone.js, zoneindex.js                                      the play area
  mapcanvas.js, mapgeom.js, geo.js                               drawing and geometry
  state.js, statemerge.js, game.js, maker.js, modes.js, prefetch.js, api.js   state, sync, modes
server/                 the Rust server: cache, saved maps, the game
tests/                  unit (Node), e2e (Playwright), fixtures
```

---

## Contributing

- **A kind of place** is one entry in `Q_PLACES` (`js/questions.js`): an icon and the Overpass filters. **A question** is one entry in `Q_LIST` there; if it is of an existing type (nearest place, distance, …) nothing else is needed but its texts.
- **Texts** live in `langs/en.js` and `langs/de.js` with identical keys; placeholders are `{0}`, `{1}`, … and are filled with `tf('key', value0, value1)`. A unit test checks that every key exists in both languages and is used.
- **Another language** is one more file in `langs/` and a button in the language picker.
- Format with `npm run format`; run the tests above.

---

## Data & Privacy

- All geodata comes from [OpenStreetMap](https://www.openstreetmap.org/) (© OpenStreetMap contributors, ODbL).
- Overpass and Nominatim requests are made by your own server (and cached there), not by the players' browsers; map tiles are loaded by the browser from the tile servers.
- Saved maps and the game live in the server's data directory. Nothing is sent anywhere else.

---

## License

[GNU General Public License v3.0](LICENSE) – free to use, modify, and redistribute under the same licence.
