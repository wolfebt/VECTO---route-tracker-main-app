import { Capacitor } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';

/**
 * Google Places Address Autocomplete adapter supporting:
 * 1. Modern Places API (New): `AutocompleteSuggestion.fetchAutocompleteSuggestions`
 * 2. Legacy Places API programmatic service: `AutocompleteService` + `PlacesService`
 * 3. Legacy Places Autocomplete widget fallback: `places.Autocomplete`
 * 4. Last-resort Geocoder fallback when both Places APIs are blocked on the key
 */

let modernPlacesBlocked = false;
let legacyServiceBlocked = false;
let loggedPlacesWarning = false;

export function resetPlacesAutocompleteState() {
  modernPlacesBlocked = false;
  legacyServiceBlocked = false;
  loggedPlacesWarning = false;
}

export function isModernPlacesBlocked() {
  return modernPlacesBlocked;
}

export function isLegacyServiceBlocked() {
  return legacyServiceBlocked;
}

function extractText(val) {
  if (typeof val === 'string') return val.trim();
  if (val && typeof val.text === 'string') return val.text.trim();
  return '';
}

export function formatPlaceAddress(displayName, formattedAddress, fallbackText = '') {
  const name = extractText(displayName);
  const formatted = extractText(formattedAddress);
  const fallback = extractText(fallbackText);

  if (formatted) {
    if (name && !formatted.toLowerCase().startsWith(name.toLowerCase())) {
      return `${name}, ${formatted}`;
    }
    return formatted;
  }
  return name || fallback;
}

export function extractLatLng(loc) {
  if (!loc) return { lat: null, lng: null };
  const rawLat = typeof loc.lat === 'function' ? loc.lat() : loc.lat;
  const rawLng = typeof loc.lng === 'function' ? loc.lng() : loc.lng;
  const lat = typeof rawLat === 'number' && Number.isFinite(rawLat) ? rawLat : null;
  const lng = typeof rawLng === 'number' && Number.isFinite(rawLng) ? rawLng : null;
  return { lat, lng };
}

function isPlacesAccessError(err) {
  const combined = [
    err?.code,
    err?.status,
    err?.name,
    err?.message,
    err != null ? String(err) : '',
  ]
    .filter(Boolean)
    .join(' ');
  return /PERMISSION_DENIED|REQUEST_DENIED|ApiTargetBlocked|ApiNotActivated|LegacyApiNotActivated|RefererNotAllowed|BillingNotEnabled|SERVICE_DISABLED|AccessNotConfigured|FORBIDDEN|\b403\b|not enabled|not authorized|API_KEY|has not been used|disabled|Places API \(New\)/i.test(
    combined
  );
}

function queryLegacyPredictions(service, request, placesLib, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ status: 'TIMEOUT', predictions: [] });
      }
    }, timeoutMs);

    try {
      service.getPlacePredictions(request, (predictions, status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status, predictions: Array.isArray(predictions) ? predictions : [] });
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'ERROR', error: err, predictions: [] });
      }
    }
  });
}

function queryLegacyPlaceDetails(service, request, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ status: 'TIMEOUT', place: null });
      }
    }, timeoutMs);

    try {
      service.getDetails(request, (place, status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status, place: place || null });
      });
    } catch (err) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ status: 'ERROR', error: err, place: null });
      }
    }
  });
}

function getGeocoderConstructor(geocodingLib = null) {
  if (typeof geocodingLib?.Geocoder === 'function') {
    return geocodingLib.Geocoder;
  }
  if (typeof window !== 'undefined' && typeof window.google?.maps?.Geocoder === 'function') {
    return window.google.maps.Geocoder;
  }
  return null;
}

function geocodeAddressList(address, maxResults = 5, timeoutMs = 4000, geocodingLib = null) {
  const GeocoderCtor = getGeocoderConstructor(geocodingLib);
  if (!GeocoderCtor) {
    return Promise.resolve([]);
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve([]);
      }
    }, timeoutMs);

    try {
      const geocoder = new GeocoderCtor();
      const maybePromise = geocoder.geocode({ address }, (results, status) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (status === 'OK' && Array.isArray(results)) {
          resolve(results.slice(0, maxResults));
          return;
        }
        resolve([]);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise
          .then((res) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const results = Array.isArray(res?.results) ? res.results : Array.isArray(res) ? res : [];
            resolve(results.slice(0, maxResults));
          })
          .catch(() => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve([]);
          });
      }
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve([]);
      }
    }
  });
}

function isStatusOk(status, placesLib) {
  return status === 'OK' || (placesLib?.PlacesServiceStatus?.OK && status === placesLib.PlacesServiceStatus.OK);
}

function isStatusZeroResults(status, placesLib) {
  return (
    status === 'ZERO_RESULTS' ||
    (placesLib?.PlacesServiceStatus?.ZERO_RESULTS && status === placesLib.PlacesServiceStatus.ZERO_RESULTS)
  );
}

function isStatusRequestDenied(status, placesLib) {
  return (
    status === 'REQUEST_DENIED' ||
    (placesLib?.PlacesServiceStatus?.REQUEST_DENIED && status === placesLib.PlacesServiceStatus.REQUEST_DENIED)
  );
}

export async function fetchAddressSuggestions({
  input,
  placesLib,
  geocodingLib = null,
  sessionToken = null,
  autocompleteServiceRef = null,
  locationBiasCoords = null,
}) {
  const text = String(input || '').trim();
  if (text.length < 2) {
    return { suggestions: [], mode: 'none', fallbackToWidget: false, resetToken: false };
  }

  let resetToken = false;

  // Tier 1: Modern Places API (New) — always invoke static method on AutocompleteSuggestion to preserve `this`
  const hasModern = typeof placesLib?.AutocompleteSuggestion?.fetchAutocompleteSuggestions === 'function';
  if (!modernPlacesBlocked && hasModern) {
    try {
      const req = {
        input: text,
        internalUsageAttributionIds: ['gmp_git_agentskills_v1'],
      };
      if (sessionToken) {
        req.sessionToken = sessionToken;
      }
      if (
        locationBiasCoords &&
        typeof locationBiasCoords.lat === 'number' &&
        Number.isFinite(locationBiasCoords.lat) &&
        typeof locationBiasCoords.lng === 'number' &&
        Number.isFinite(locationBiasCoords.lng) &&
        Math.abs(locationBiasCoords.lng) <= 179
      ) {
        req.locationBias = {
          south: Math.max(-90, locationBiasCoords.lat - 0.5),
          north: Math.min(90, locationBiasCoords.lat + 0.5),
          west: Math.max(-180, locationBiasCoords.lng - 0.5),
          east: Math.min(180, locationBiasCoords.lng + 0.5),
        };
      }
      const res = await placesLib.AutocompleteSuggestion.fetchAutocompleteSuggestions(req);
      const list = Array.isArray(res?.suggestions) ? res.suggestions : [];
      const suggestions = list
        .map((item, idx) => {
          const pred = item?.placePrediction;
          if (!pred) return null;
          const fullText = pred.text?.text || pred.text?.toString?.() || '';
          const mainText = pred.mainText?.text || pred.structuredFormat?.mainText?.text || '';
          const secondaryText = pred.secondaryText?.text || pred.structuredFormat?.secondaryText?.text || '';
          return {
            id: pred.placeId || `modern_${idx}`,
            source: 'modern',
            mainText,
            secondaryText,
            fullText,
            placePrediction: pred,
          };
        })
        .filter(Boolean);

      return { suggestions, mode: 'modern', fallbackToWidget: false, resetToken: false };
    } catch (err) {
      if (isPlacesAccessError(err)) {
        modernPlacesBlocked = true;
        resetToken = true;
      } else {
        console.warn('[PlacesAutocomplete] Modern Places suggestion request failed:', err);
        return { suggestions: [], mode: 'modern', fallbackToWidget: false, resetToken: false };
      }
    }
  }

  // Tier 2: Legacy AutocompleteService (programmatic predictions for custom dropdown)
  const hasLegacyService = typeof placesLib?.AutocompleteService === 'function';
  if (!legacyServiceBlocked && hasLegacyService) {
    try {
      const service = autocompleteServiceRef?.current || new placesLib.AutocompleteService();
      if (autocompleteServiceRef && !autocompleteServiceRef.current) {
        autocompleteServiceRef.current = service;
      }
      const req = { input: text };
      if (sessionToken && !resetToken) {
        req.sessionToken = sessionToken;
      }
      const { status, predictions, error } = await queryLegacyPredictions(service, req, placesLib);

      if (isStatusOk(status, placesLib)) {
        const suggestions = predictions.map((p, idx) => ({
          id: p.place_id || `legacy_${idx}`,
          placeId: p.place_id || '',
          source: 'legacy_service',
          mainText: p.structured_formatting?.main_text || p.description || '',
          secondaryText: p.structured_formatting?.secondary_text || '',
          fullText: p.description || '',
        }));
        return { suggestions, mode: 'legacy_service', fallbackToWidget: false, resetToken };
      }

      if (isStatusZeroResults(status, placesLib)) {
        return { suggestions: [], mode: 'legacy_service', fallbackToWidget: false, resetToken };
      }

      if (isStatusRequestDenied(status, placesLib) || (error && isPlacesAccessError(error))) {
        legacyServiceBlocked = true;
        if (!loggedPlacesWarning) {
          loggedPlacesWarning = true;
          console.warn(
            '[PlacesAutocomplete] Google Places autocomplete is denied for this API key. Enable "Places API (New)" in Google Cloud Console; falling back to Geocoder.'
          );
        }
      } else {
        if (error || status !== 'TIMEOUT') {
          console.warn('[PlacesAutocomplete] Legacy AutocompleteService failed with status:', status, error);
        }
        return { suggestions: [], mode: 'legacy_service', fallbackToWidget: false, resetToken };
      }
    } catch (err) {
      if (isPlacesAccessError(err)) {
        legacyServiceBlocked = true;
        if (!loggedPlacesWarning) {
          loggedPlacesWarning = true;
          console.warn(
            '[PlacesAutocomplete] Google Places autocomplete is denied for this API key. Enable "Places API (New)" in Google Cloud Console; falling back to Geocoder.'
          );
        }
      } else {
        console.warn('[PlacesAutocomplete] Legacy AutocompleteService threw an error:', err);
        return { suggestions: [], mode: 'legacy_service', fallbackToWidget: false, resetToken };
      }
    }
  }

  // Tier 3: Legacy places.Autocomplete DOM widget (when AutocompleteService is unavailable/unprovided)
  const hasLegacyWidget = typeof placesLib?.Autocomplete === 'function';
  if (!legacyServiceBlocked && hasLegacyWidget) {
    return { suggestions: [], mode: 'legacy_widget', fallbackToWidget: true, resetToken };
  }

  // Tier 4: Last-resort Geocoder fallback when both Places APIs are blocked or absent
  const modernUnavailable = !hasModern || modernPlacesBlocked;
  const legacyServiceUnavailable = !hasLegacyService || legacyServiceBlocked;
  const legacyWidgetUnavailable = !hasLegacyWidget || legacyServiceBlocked;

  if (
    modernUnavailable &&
    legacyServiceUnavailable &&
    legacyWidgetUnavailable &&
    text.length >= 3 &&
    getGeocoderConstructor(geocodingLib)
  ) {
    const results = await geocodeAddressList(text, 5, 4000, geocodingLib);
    const suggestions = results
      .map((r, idx) => {
        const formatted = extractText(r?.formatted_address);
        if (!formatted) return null;
        const { lat, lng } = extractLatLng(r?.geometry?.location);
        return {
          id: r.place_id || `geo_${idx}`,
          source: 'geocoder',
          mainText: formatted,
          secondaryText: '',
          fullText: formatted,
          lat,
          lng,
        };
      })
      .filter(Boolean);
    return { suggestions, mode: 'geocoder', fallbackToWidget: false, resetToken };
  }

  return { suggestions: [], mode: 'none', fallbackToWidget: false, resetToken };
}

export async function resolveAddressSuggestion({
  suggestion,
  placesLib,
  geocodingLib = null,
  sessionToken = null,
  placesServiceDivRef = null,
}) {
  if (!suggestion) {
    return { address: '', lat: null, lng: null, rotateSessionToken: false };
  }

  const fallbackText = suggestion.fullText || suggestion.mainText || '';

  if (suggestion.source === 'modern') {
    try {
      const place = suggestion.placePrediction?.toPlace?.();
      if (!place) {
        return { address: fallbackText, lat: null, lng: null, rotateSessionToken: true };
      }
      await place.fetchFields({
        fields: ['formattedAddress', 'displayName', 'location'],
      });
      const address = formatPlaceAddress(place.displayName, place.formattedAddress, fallbackText);
      const { lat, lng } = extractLatLng(place.location);
      return { address, lat, lng, rotateSessionToken: true };
    } catch {
      return { address: fallbackText, lat: null, lng: null, rotateSessionToken: true };
    }
  }

  if (suggestion.source === 'legacy_service') {
    if (suggestion.placeId && typeof placesLib?.PlacesService === 'function') {
      try {
        let containerEl = placesServiceDivRef?.current;
        if (!containerEl && typeof document !== 'undefined') {
          containerEl = document.createElement('div');
          if (placesServiceDivRef) {
            placesServiceDivRef.current = containerEl;
          }
        }
        const service = new placesLib.PlacesService(containerEl || {});
        const req = {
          placeId: suggestion.placeId,
          fields: ['formatted_address', 'geometry', 'name'],
        };
        if (sessionToken) {
          req.sessionToken = sessionToken;
        }
        const { status, place } = await queryLegacyPlaceDetails(service, req);
        if (isStatusOk(status, placesLib) && place) {
          const address = formatPlaceAddress(place.name, place.formatted_address, fallbackText);
          const { lat, lng } = extractLatLng(place.geometry?.location);
          return { address, lat, lng, rotateSessionToken: true };
        }
      } catch {
        // Fall through to Geocoder fallback below
      }
    }

    if (fallbackText) {
      const results = await geocodeAddressList(fallbackText, 1, 3000, geocodingLib);
      if (results[0]?.geometry?.location) {
        const { lat, lng } = extractLatLng(results[0].geometry.location);
        return { address: fallbackText, lat, lng, rotateSessionToken: true };
      }
    }
    return { address: fallbackText, lat: null, lng: null, rotateSessionToken: true };
  }

  if (suggestion.source === 'geocoder') {
    return {
      address: fallbackText,
      lat: typeof suggestion.lat === 'number' ? suggestion.lat : null,
      lng: typeof suggestion.lng === 'number' ? suggestion.lng : null,
      rotateSessionToken: false,
    };
  }

  return { address: fallbackText, lat: null, lng: null, rotateSessionToken: false };
}

const PREFERRED_REVERSE_GEOCODE_TYPES = new Set([
  'street_address',
  'premise',
  'subpremise',
  'route',
  'establishment',
]);

function pickBestReverseGeocodeAddress(results) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const preferred = results.find(
    (r) =>
      extractText(r?.formatted_address) &&
      Array.isArray(r?.types) &&
      r.types.some((t) => PREFERRED_REVERSE_GEOCODE_TYPES.has(t))
  );
  if (preferred) {
    return extractText(preferred.formatted_address);
  }
  const firstWithAddress = results.find((r) => extractText(r?.formatted_address));
  return firstWithAddress ? extractText(firstWithAddress.formatted_address) : null;
}

/**
 * Reverse-geocodes `{ lat, lng }` coordinates into a human-readable address string.
 */
export async function reverseGeocodeLatLng(lat, lng, { geocodingLib = null, timeoutMs = 5000 } = {}) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || typeof lng !== 'number' || !Number.isFinite(lng)) {
    return null;
  }

  let GeocoderCtor = getGeocoderConstructor(geocodingLib);
  if (!GeocoderCtor && typeof window !== 'undefined' && typeof window.google?.maps?.importLibrary === 'function') {
    try {
      const loadedLib = await window.google.maps.importLibrary('geocoding');
      GeocoderCtor = getGeocoderConstructor(loadedLib);
    } catch {
      GeocoderCtor = null;
    }
  }

  if (!GeocoderCtor) {
    return null;
  }

  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);

    const finish = (address) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(address || null);
    };

    try {
      const geocoder = new GeocoderCtor();
      const maybePromise = geocoder.geocode({ location: { lat, lng } }, (results, status) => {
        if (status === 'OK' && Array.isArray(results)) {
          finish(pickBestReverseGeocodeAddress(results));
        } else {
          finish(null);
        }
      });

      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise
          .then((res) => {
            const results = Array.isArray(res?.results) ? res.results : Array.isArray(res) ? res : [];
            finish(pickBestReverseGeocodeAddress(results));
          })
          .catch(() => {
            finish(null);
          });
      }
    } catch {
      finish(null);
    }
  });
}

function formatGeolocationError(err) {
  const code = err?.code;
  const msg = String(err?.message || '').toLowerCase();
  if (code === 1 || msg.includes('denied') || msg.includes('permission')) {
    return 'Location permission denied. Enable location access in your browser or device settings.';
  }
  if (code === 3 || msg.includes('timeout')) {
    return 'Location request timed out. Please try again.';
  }
  return 'Could not determine your current location.';
}

function getBrowserCurrentPosition(timeoutMs) {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation?.getCurrentPosition) {
      reject(new Error('Geolocation is not supported'));
      return;
    }
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      timeout: timeoutMs,
      maximumAge: 30000,
    });
  });
}

/**
 * Resolves the user's current GPS position (Capacitor Native or Web Geolocation,
 * falling back to `storeLocation` if provided) and reverse-geocodes it into an address.
 */
export async function resolveCurrentLocationAddress({
  storeLocation = null,
  geocodingLib = null,
  timeoutMs = 10000,
} = {}) {
  let lat = null;
  let lng = null;
  let lastError = null;

  try {
    if (Capacitor.isNativePlatform()) {
      const perm = await Geolocation.checkPermissions();
      if (perm?.location !== 'granted' && perm?.coarseLocation !== 'granted') {
        const reqPerm = await Geolocation.requestPermissions();
        if (reqPerm?.location !== 'granted' && reqPerm?.coarseLocation !== 'granted') {
          throw Object.assign(new Error('Location permission denied'), { code: 1 });
        }
      }
      const pos = await Geolocation.getCurrentPosition({
        enableHighAccuracy: true,
        timeout: timeoutMs,
        maximumAge: 30000,
      });
      lat = pos?.coords?.latitude ?? null;
      lng = pos?.coords?.longitude ?? null;
    } else {
      const pos = await getBrowserCurrentPosition(timeoutMs);
      lat = pos?.coords?.latitude ?? null;
      lng = pos?.coords?.longitude ?? null;
    }
  } catch (err) {
    lastError = err;
  }

  const hasLiveCoords =
    typeof lat === 'number' && Number.isFinite(lat) && typeof lng === 'number' && Number.isFinite(lng);

  if (!hasLiveCoords) {
    if (
      storeLocation &&
      typeof storeLocation.lat === 'number' &&
      Number.isFinite(storeLocation.lat) &&
      typeof storeLocation.lng === 'number' &&
      Number.isFinite(storeLocation.lng)
    ) {
      lat = storeLocation.lat;
      lng = storeLocation.lng;
    } else {
      return { ok: false, error: formatGeolocationError(lastError) };
    }
  }

  const address = await reverseGeocodeLatLng(lat, lng, { geocodingLib });
  if (address) {
    return { ok: true, address, lat, lng, usedFallbackCoords: false };
  }

  return {
    ok: true,
    address: `${lat.toFixed(6)}, ${lng.toFixed(6)}`,
    lat,
    lng,
    usedFallbackCoords: true,
  };
}
