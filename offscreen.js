'use strict';

// Liefert dem Service Worker den Standort (siehe stats.js).
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'merlin-position') return false;
  navigator.geolocation.getCurrentPosition(
    ({ coords }) => sendResponse({ lat: coords.latitude, lon: coords.longitude, accuracy: coords.accuracy }),
    () => sendResponse(null),
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 });
  return true;
});
