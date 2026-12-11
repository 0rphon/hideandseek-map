'use strict';

// ── Live geolocation ──────────────────────────────────────────────────────────
// Toggled with the button at the top of the map. Uses watchPosition so the marker follows the player
// while moving. The map is centred once on the first fix; afterwards the
// player can pan freely without the view snapping back.

let geoWatchId = null;
let geoMarker = null;
let geoAccuracyCircle = null;
let geoHasCentered = false;
// The last fix: { lat, lng, accuracy, at } – what "my position" means to the
// questions (qui.js). Null while the location is off.
let geoPosition = null;
let geoAnnounced = false;
let geoFailureSaid = false;
// A fix older than this is "the last known" position (underground, say)
const GEO_STALE_MS = 60000;
const geoStale = () => !!geoPosition && Date.now() - geoPosition.at > GEO_STALE_MS;

function toggleGeolocate() {
    if (geoWatchId !== null) {
        stopGeolocate();
        setStatus(t('status_geo_off'), 'ok');
        return;
    }

    // Browsers only expose geolocation in secure contexts (https:// or
    // localhost). Over plain http:// the request fails with the same
    // PERMISSION_DENIED code as a real user denial – catch it here so the
    // player gets the actual reason instead of a misleading settings hint.
    if (!window.isSecureContext) {
        setStatus(t('status_geo_insecure'), 'error');
        return;
    }

    if (!navigator.geolocation) {
        setStatus(t('status_geo_unsupported'), 'error');
        return;
    }

    document.getElementById('locateBtn').classList.add('geo-active');
    setStatus(t('status_geo_locating'), 'loading');
    geoHasCentered = false;
    geoAnnounced = false;
    geoFailureSaid = false;

    geoWatchId = navigator.geolocation.watchPosition(onGeoPosition, onGeoError, {
        enableHighAccuracy: true,
        maximumAge: 5000,
        timeout: 20000,
    });
}

function onGeoPosition(pos) {
    const latlng = [pos.coords.latitude, pos.coords.longitude];
    const accuracy = pos.coords.accuracy;
    geoPosition = { lat: latlng[0], lng: latlng[1], accuracy, at: Date.now() };

    if (!geoMarker) {
        geoAccuracyCircle = L.circle(latlng, {
            radius: accuracy,
            color: '#2289ff',
            weight: 1,
            opacity: 0.5,
            fillColor: '#2289ff',
            fillOpacity: 0.12,
            interactive: false,
        }).addTo(map);
        geoMarker = L.circleMarker(latlng, {
            radius: 8,
            color: '#ffffff',
            weight: 3,
            fillColor: '#2289ff',
            fillOpacity: 1,
            // a tap on my own position is a tap on the map
            interactive: false,
        }).addTo(map);
    } else {
        geoAccuracyCircle.setLatLng(latlng).setRadius(accuracy);
        geoMarker.setLatLng(latlng);
    }

    if (!geoHasCentered) {
        geoHasCentered = true;
        // A question that is being put together keeps its view (qui.js)
        const draft = typeof qDraftRecord === 'function' && qDraft ? qDraftRecord() : null;
        if (draft) qFrame(draft);
        else map.setView(latlng, Math.max(map.getZoom(), 16));
    }

    if (!geoAnnounced) {
        geoAnnounced = true;
        setStatus(tf('status_geo_on', Math.round(accuracy)), 'ok');
    }
    geoFailureSaid = false;
    if (typeof qPositionChanged === 'function') qPositionChanged();
}

function onGeoError(err) {
    if (err.code === err.PERMISSION_DENIED) {
        stopGeolocate();
        setStatus(t('status_geo_denied'), 'error');
        return;
    }
    // No fix at the moment – in a tunnel, between two buildings. The watch
    // goes on by itself, and the last position stays what "my position" is
    // until there is a new one. Said once, not every twenty seconds.
    if (geoFailureSaid) return;
    geoFailureSaid = true;
    setStatus(t(geoPosition ? 'status_geo_lost' : 'status_geo_failed'), 'error');
}

function stopGeolocate() {
    if (geoWatchId !== null) {
        navigator.geolocation.clearWatch(geoWatchId);
        geoWatchId = null;
    }
    if (geoMarker) {
        map.removeLayer(geoMarker);
        geoMarker = null;
    }
    if (geoAccuracyCircle) {
        map.removeLayer(geoAccuracyCircle);
        geoAccuracyCircle = null;
    }
    geoPosition = null;
    if (typeof qPositionChanged === 'function') qPositionChanged();
    document.getElementById('locateBtn').classList.remove('geo-active');
}
