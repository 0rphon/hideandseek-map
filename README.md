# Jet Lag Maps – Hide & Seek

> An interactive map tool for the board game [Jet Lag: The Game – Hide & Seek](https://store.nebula.tv/collections/jetlag/products/hideandseek).
> Build a map from live OpenStreetMap data – play area, transit lines, postal codes, hospitals, train stations and much more – then play one shared game on it with your group. Printable as A4 PDF. Includes a colour-blind safe palette.

This is a **self-hosted** fork of [cniehaus/hideandseek-map](https://github.com/cniehaus/hideandseek-map): the page is served by a small server of its own (`server/`, Rust) that caches all map data, stores the maps and holds the game. It no longer runs as a plain static page – see [Running it](#running-it).

## Two modes

**🛠 Map maker** – choose a city, define the play area, pick the transit lines, switch on the layers you want, give the map a name and save it. Saved maps live on the server. Saving also **fetches everything a game on that map can ask for** (see [Game data](#game-data-fetched-when-a-map-is-saved)), so nothing has to be downloaded from a public server in the middle of a game. The map you are working on is kept as a draft in your browser until you save it.

**▶ Play** – the server holds **one game at a time**. Start it on a saved map with a name and a password; everyone who enters the password sees the same map and the same questions, synced live between devices. During a game the question tools are available (radius, radius questions, admin division, same nearest, station name length, tentacles, nearest POIs); the map itself is not edited here – correct it in the map maker and use _Change map …_ to put the running game on the corrected map (all questions stay). Anyone can reset the game without the password by typing its name into a confirmation dialog.

**Hiders need no password.** Whoever opens the page without joining sees the _map_ of the running game – city, play area, transit lines and stations, exactly as the game was started (or last put on another map) – and none of the questions asked since. A click on a station tells whether it lies **inside the play area** and shows its **exact coordinates** with a _Copy_ button. Only seekers, with the password, join the game and see and edit its current state.

---

## Features

### Map layers

**22 toggleable layers** across three categories:

| Category          | Layers                                                                       |
| ----------------- | ---------------------------------------------------------------------------- |
| City overview     | City boundary, Postal codes                                                  |
| Transport         | Train & tram stations, Bus stops                                             |
| Emergency & civic | Hospitals, Police stations, Fire stations, Town halls, Embassies, Consulates |
| Culture & leisure | Attractions, Cinemas, Zoos, Aquariums, Libraries, Golf courses, Stadiums     |
| Nature & amenity  | Parks, Water bodies, Cemeteries, Swimming pools                              |
| Commerce          | Shopping centres                                                             |

Clicking any **bus stop** shows a popup listing every bus line that serves it – fetched live from OpenStreetMap:

![Bus stop popup showing lines 301, 303, 304, 340](screenshot-buslines.png)

### City boundary layer

Toggle the **Stadtgrenze / City Boundary** layer to draw the administrative outline of the searched city as a thick dashed line with no fill. Useful for quickly checking whether the hider is still inside the game area. The boundary is fetched using the exact OSM relation ID returned by Nominatim, so it matches the city precisely.

### Bus route lines

Draw any bus (or tram) line by number directly on the map. Type a line number such as **305** in the _Bus-Linien_ section and click _Einzeichnen_ – the full route appears as a coloured line. Multiple lines can be shown at once, each with its own colour. Every station of the line is drawn as a dot; the dots can be switched off. Hover over a dot for the station's name; click or tap it for all lines that stop there, whether it is inside the play area, and its coordinates (with a _Copy_ button). During a game the click also sets the radius centre exactly on the station.

Once a city is chosen, the same section lists **all rail lines of that city** – subway, S-Bahn / light rail, tram, regional and long-distance trains – with a checkbox each (and an _All_ box per group). Tick a line to draw it, untick it to remove it. Buses are not listed (a city has hundreds); type their number instead.

Ticking a whole group downloads many lines at once. Lines that fail are **tried again automatically** once all the others are through (up to three more times); a line that still cannot be loaded stays in the list with a ↻ button and is never silently dropped from the map.

With a play area defined, the parts of a line **outside the play area are drawn grey**, and so are the stations out there.

### Radius & interval tool

Draw a circle of any radius around a chosen centre point – or a set of evenly-spaced rings for interval-based rules.

**Radii are draggable** – grab the centre dot and move the whole circle to a new position without redrawing it.

### Administrative division checker

Click two points (A then B) to compare their administrative hierarchy across four game-relevant levels:

| Level            | Fields checked                                    |
| ---------------- | ------------------------------------------------- |
| 1. Neighbourhood | neighbourhood, suburb, quarter, hamlet            |
| 2. City          | city\_district, city, town, village, municipality |
| 3. County        | county, district, state\_district                 |
| 4. State         | state, province, region                           |

Each level is marked **✓** (same division), **✗** (different), or **–** (not applicable). Both points are reverse-geocoded via Nominatim, and the map highlights:

- The **neighbourhood polygon** for each point (orange for A, blue for B)
- Background outlines at city, county, and state level

### Tentacle questions

The _Questions_ panel lets you define **Tentacle** questions – the canonical Hide & Seek mechanic where a player is asked "are you in the Voronoi cell of POI X?"

Set a radius, choose a POI type (hospitals, museums, train stations, …), click the 📍 button to place the centre point on the map, then pick the specific POI from the dropdown. The map shows:

- The **filled polygon** = every location that is closer to the chosen POI than to any other POI of the same type within the radius
- **Dashed outlines** = all other cells in the diagram (so players can see where the boundaries lie)

Multiple questions can be open at the same time.

![Tentacle question showing Voronoi cells around Oldenburg](screenshot-tentacles.png)

### Distance & direction tool

Click two points (A then B) to get the Haversine distance and compass bearing. The result is shown with two semicircle zones.

**Both markers are draggable** – move A or B after placing them; distance, bearing, and zones update in real time.

### Click-point marker

Every map click sets a centre point for the radius tool and marks it with a crosshair symbol so you always know where the last click landed.

### Colour-blind safe palette

The map style popover (🗺 button) now includes a **Colour palette** toggle with two options:

- **Default** – the original vivid colours
- **Colour-blind safe** – based on the [Okabe-Ito](https://jfly.uni-koeln.de/color/) and [Paul Tol](https://personal.sron.nl/~pault/) palettes, designed to be distinguishable under deuteranopia and protanopia (red-green colour blindness). Replaces pure red/green pairs with vermillion/teal equivalents throughout all layers, postal-code zones, interval rings, and bus route lines.

The choice is persisted in `localStorage` and switching palettes instantly re-colours any active layers without re-fetching data.

### Map styles & printing

6 map styles (OSM Standard, Positron, Dark, Voyager, Satellite, ÖPNV). Print-ready A4 PDF via the browser print dialog.

### Map menu

The map's own buttons – live location, layers, boundaries, map style, print – sit behind a single **⚙** button in the lower right corner, so that they do not cover the map on a phone. There are no +/- buttons: zoom with the mouse wheel, a pinch or a double click / double tap.

### Bilingual

English and German, auto-detected from browser locale. Switch at any time with the DE / EN buttons.

---

## Tech Stack

| What             | Library / API                                                        |
| ---------------- | -------------------------------------------------------------------- |
| Map rendering    | [Leaflet 1.9](https://leafletjs.com/)                                |
| Map tiles        | OpenStreetMap, CARTO, Esri, memomaps                                 |
| POI & route data | [Overpass API](https://overpass-api.de/), through the server's cache |
| Geocoding        | [Nominatim](https://nominatim.openstreetmap.org/)                    |
| OSM → GeoJSON    | [osmtogeojson](https://github.com/tyrasd/osmtogeojson)               |
| Spatial analysis | [Turf.js 6](https://turfjs.org/) (Voronoi + geodesic projection)     |
| Languages        | Plain JS objects (`langs/de.js`, `langs/en.js`)                      |
| Server           | Rust ([axum](https://github.com/tokio-rs/axum)), one static binary   |

The front end has no build step, no bundler, no framework: HTML + CSS + vanilla JS.

### Drawing a whole network

A city's rail network is a lot of geometry – Berlin's 49 lines arrive as 11,666 ways with 102,379 points and 1,340 stations. Drawn as one Leaflet shape each (about 1,500 SVG elements), every zoom step made the browser re-project and re-rasterise all of it. Transit lines, station dots and the play area are therefore painted on two **canvas layers** (`js/mapcanvas.js`):

- when a line arrives, its ways are de-duplicated, joined into long chains and stored as Web-Mercator coordinates; per zoom level a chain is thinned out once to what a pixel can show (`js/mapgeom.js`)
- only what lies in and around the visible part of the map is painted, a station dot is a stamped sprite
- while the map moves or zooms, the finished picture is only shifted and scaled; it is repainted (a few milliseconds) when the movement ends
- a canvas takes no clicks, so `js/busroutes.js` works out itself which station or line is under the pointer – a click on a station then counts as a map click exactly at the station

Measured on that Berlin map in headless Chromium with the CPU throttled 4×: about 300 ms of script per zoom step before, about 30 ms after. Layers with single markers (POIs, postal codes, radii) are still ordinary Leaflet shapes.

---

## Project Structure

```text
hideandseek-map/
├── index.html          # Shell: HTML layout + <script> load order
├── style.css           # All styles (sidebar, map, print)
│
├── langs/
│   ├── de.js           # German translations (LANG_DE object)
│   └── en.js           # English translations (LANG_EN object)
│
└── js/
    ├── config.js       # Constants: tile URLs, COLOR_THEMES (default + colorblind)
    ├── i18n.js         # t(), tf(), switchLang(), applyI18n()
    ├── map.js          # Leaflet map init + setTileLayer()
    ├── overpass.js     # overpassFetch() – every query goes through the server's cache
    ├── renderers.js    # renderPLZ(), renderPOIs(), renderWater(), renderCityBoundary()
    ├── layers.js       # LAYER_DEFS (all POI filters) + layer management + recolorActiveLayers()
    ├── city.js         # searchCity() + km/mi unit helpers (stores OSM relation ID)
    ├── mapgeom.js      # Geometry prepared for fast drawing: chains, world coordinates, thinning, clipping (pure helpers)
    ├── mapcanvas.js    # The two canvas layers lines, stations and the play area are painted on
    ├── busroutes.js    # Transit lines: loading, painting, clicks on stations and lines, grey outside the play area, retries
    ├── gamezone.js     # Play area (dimming and outline, point test)
    ├── zoneindex.js    # Fast point-in-play-area test + cutting lines at its border (pure helpers)
    ├── poidata.js      # POI data sets behind the "nearest" tools
    ├── radius.js       # Radius / interval circle tool (draggable)
    ├── measure.js      # Distance & bearing tool + map click handler (draggable)
    ├── boundarylayers.js # nominatimBoundaryLayer() – fetch + draw OSM boundary polygons
    ├── admin.js        # Administrative division checker (reverse-geocode + level comparison)
    ├── tentacles.js    # Tentacle / Voronoi question tool
    ├── api.js          # The server: apiFetch(), cached Nominatim
    ├── routestops.js   # Stations along a transit line (pure helpers)
    ├── routecatalog.js # All rail lines of a city: query + grouping (pure helpers)
    ├── routepicker.js  # Pick list of the city's rail lines (checkboxes)
    ├── dialogs.js      # Modal dialogs
    ├── statemerge.js   # Map state shape, comparison, 3-way merge (pure helpers)
    ├── state.js        # Read / apply the map state
    ├── modes.js        # Map maker / play, start-up
    ├── maker.js        # Map maker: saved maps, the draft
    ├── prefetch.js     # Fetch a saved map's game data in advance
    ├── game.js         # Play: the shared game
    └── ui.js           # Sidebar, print, error popup, style FAB, setColorMode()
```

The most important file for contributors is **`js/layers.js`** – it contains the complete definition of every map layer (Overpass query + colour + icon + renderer reference) in one place.

Colour definitions live in **`js/config.js`** inside `COLOR_THEMES`. Both `default` and `colorblind` objects follow the same structure (`plz`, `interval`, `busRoute`, and `layers` sub-keys), so adding a third theme is straightforward.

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

- **Cache for all OSM lookups.** Every Overpass and Nominatim request goes through the server and is stored on disk. A line or layer is fetched from the public servers once (with retries and fallback between servers) and is instant afterwards – for every device, also after a reload.
- **Saved maps.** What the map maker stores: city, play area, transit lines, layers.
- **One shared game**, started on a saved map, protected by a password, synced live. Edits made at the same time on two devices are merged.
- **The game's map for hiders.** `GET /api/game/map` hands out the map the game was started on (city, play area, lines, layers) without the password. It changes only when the game is put on another map – never with a question.
- **Reset without the password.** Anyone who can open the site can reset the running game by typing its name (like deleting a repository on GitHub). The old game is moved to `archive/`, not deleted. Saved maps are not touched.

There are no user accounts. The password only protects the questions and answers of the running game; its map, the saved maps and the reset are open to everyone who can reach the site, so put it behind something you trust (LAN, VPN, a tunnel with access rules) if that matters.

For development, run the server without Docker:

```bash
npm run serve    # = cd server && STATIC_DIR=.. DATA_DIR=$HOME/.local/share/hideandseek cargo run → http://localhost:8080
```

The server refuses to start when `DATA_DIR` lies inside `STATIC_DIR`, because everything below `STATIC_DIR` is served to everyone.

### Game data, fetched when a map is saved

Saving a map (and opening a saved one in the map maker) makes the server fetch, in the background, every lookup the tools can make on that map:

- the list of the city's rail lines and every line on the map
- every POI layer of the 📍 panel and the postal codes, for the city's bounding box
- one **data set per kind of POI** (hospitals, museums, stations, …) covering the city's bounding box plus 25 km – _Same Nearest_, _Nearest POIs_ and _Tentacles_ are answered from these instead of asking Overpass around every clicked point
- the stations for the _Station Name Length_ question
- the admin-level overlays (🗂) and the play area's boundaries, in both languages of the app

The map maker shows the progress (_Fetching game data … 37 / 133_), tries failed data sets again when the rest is through, and offers _Retry_ for what still fails. Fetching continues on the server when the page is closed.

Not covered: the _Admin Division_ checker asks Nominatim about the two points you click (two quick lookups per point, cached afterwards), and map tiles come from the tile servers as usual.

**Large areas.** The data sets are only built for a city whose bounding box is at most 25,000 km² – a metropolitan region. For something like a whole country only the lines and boundaries are prepared (the map maker says so); layers and "nearest" questions are then fetched when they are used, around the clicked point, as upstream does.

### Tests

```bash
npm install && npx playwright install chromium-headless-shell
npm run test:unit    # state merging, station clustering, line list, play-area and drawing geometry, POI data sets (Node)
npm run test:e2e     # real server binary + headless browser, against mock OSM servers
cd server && cargo test
```

---

## Contributing

Contributions are very welcome! Here are the most impactful areas.

### Add a new map layer (easiest start)

Each layer is a single object in `LAYER_DEFS` inside `js/layers.js`. To add one:

1. Pick an [Overpass QL](https://wiki.openstreetmap.org/wiki/Overpass_API/Overpass_QL) query that returns the features you want.

2. Add an entry to `LAYER_DEFS`:

   ```js
   // js/layers.js
   my_layer: {
       label: 'lyr_my_layer',       // translation key
       color: '#a855f7',            // marker / polygon colour
       icon:  '🏪',                 // emoji shown in popups
       buildQuery: (bb) => `[out:json][timeout:60];
   (
     node(${bb[0]},${bb[2]},${bb[1]},${bb[3]})["amenity"="my_tag"];
     way(${bb[0]},${bb[2]},${bb[1]},${bb[3]})["amenity"="my_tag"];
   );
   out center bb tags;`,
       render: renderPOIs,          // use renderPOIs for point features
   },
   ```

3. Add a checkbox to `index.html` (copy any existing `<label class="layer-row">` block).

4. Add translation strings to both `langs/de.js` and `langs/en.js`.

That's it – no other code changes needed.

### Other good first issues

- **New map style** – add a tile provider to `TILE_LAYERS` in `js/config.js` and a button to the style popover in `index.html`
- **Additional languages** – create `langs/xx.js` following the same structure as `de.js`, add the detection logic in `index.html` (`<head>`)
- **Improved Overpass queries** – the existing queries are functional but not exhaustive; PRs that improve recall or reduce noise are welcome
- **Mobile UX** – layout and touch behaviour on small screens can always improve
- **Accessibility** – ARIA labels, keyboard navigation, colour-contrast improvements
- **Additional colour themes** – add a third entry to `COLOR_THEMES` in `js/config.js` (e.g. a high-contrast theme) and a button in the style popover; the rest of the system picks it up automatically

### Sending a Pull Request

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/my-new-layer`
3. Make your changes – no build step required
4. Open a Pull Request against `main` and describe what you changed and why

Please keep PRs focused: one layer (or one feature) per PR makes review much faster.

---

## Translation Guide

All user-visible strings live in `langs/de.js` (`LANG_DE`) and `langs/en.js` (`LANG_EN`). The keys are identical in both files.

```js
// langs/en.js
lyr_my_layer: 'My Layer Name',

// langs/de.js
lyr_my_layer: 'Mein Layer-Name',
```

Strings with placeholders use `{0}`, `{1}`, … and are called with `tf('key', value0, value1)`.

---

## Data & Privacy

- All geodata comes from [OpenStreetMap](https://www.openstreetmap.org/) (© OpenStreetMap contributors, ODbL).
- Overpass and Nominatim requests are made by your own server (and cached there), not by the players' browsers; map tiles are loaded by the browser from the tile servers.
- Saved maps and the game live in the server's data directory. Nothing is sent anywhere else.

---

## License

[GNU General Public License v3.0](LICENSE) – free to use, modify, and redistribute under the same licence.
