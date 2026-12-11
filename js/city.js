'use strict';

// ── Currently displayed city ──────────────────────────────────────────────────
let currentCity = null;
// Search term of the current city – this (not the resolved place) is what the
// saved map state stores; the server cache makes it resolve the same for everyone.
let cityQuery = '';

// ── No city: an empty map in the map maker, or no game joined ────────────────
function clearCity() {
    currentCity = null;
    cityQuery = '';
    document.getElementById('cityInput').value = '';
    document.getElementById('cityHint').textContent = '';
    routeCatalogCityChanged();
    qDataAreaChanged();
}

// ── City search via Nominatim ─────────────────────────────────────────────────
// The lookup behind a city name – also what prefetch.js asks for in advance
function citySearchParams(name) {
    return { q: name, format: 'json', limit: 5, addressdetails: 1 };
}

// fit: zoom the map to the city (off when a saved view is being restored)
async function searchCity({ fit = true } = {}) {
    const name = document.getElementById('cityInput').value.trim();
    if (!name) return;

    setStatus(t('status_searching'), 'loading');

    try {
        const data = await nominatimFetch('search', citySearchParams(name));

        if (!Array.isArray(data) || data.length === 0) {
            setStatus(t('status_not_found'), 'error');
            return;
        }

        const best =
            data.find((r) => ['city', 'town', 'municipality'].includes(r.addresstype ?? r.type)) ??
            data[0];

        currentCity = {
            name: best.display_name,
            lat: parseFloat(best.lat),
            lng: parseFloat(best.lon),
            bbox: best.boundingbox.map(parseFloat),
            osm_type: best.osm_type,
            osm_id: best.osm_id,
        };

        cityQuery = name;
        document.getElementById('cityHint').textContent = best.display_name;
        // Not awaited: the list of the city's rail lines fills in on its own
        routeCatalogCityChanged();

        if (fit) {
            // Not animated: Leaflet ignores (or later reverts) any view change
            // made while a zoom animation runs, and restoring a saved map
            // issues several of them in quick succession.
            map.fitBounds(
                [
                    [currentCity.bbox[0], currentCity.bbox[2]],
                    [currentCity.bbox[1], currentCity.bbox[3]],
                ],
                { animate: false },
            );
        }

        setStatus(tf('status_map', best.display_name.split(',')[0]), 'ok');
        qDataAreaChanged();
        updatePermalink();
    } catch (e) {
        setStatus(tf('status_err', e.message), 'error');
    }
}
