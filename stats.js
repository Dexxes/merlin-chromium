'use strict';

// Lesestatistik von merlin-server: jedes Speichern nennt Gerät und Zeitpunkt; den Standort nur,
// wenn er in den Einstellungen eingeschaltet ist (storage.local.statsLocation, ab Werk aus).

function statsContext() {
  return {
    client: 'chromium',
    tzOffset: -new Date().getTimezoneOffset(),
    occurredAt: Math.floor(Date.now() / 1000),
  };
}

// Der Service Worker kennt kein navigator.geolocation, ein Offscreen-Dokument schon.
async function currentPosition() {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['GEOLOCATION'],
      justification: 'Record the place of a save, if switched on in the options.',
    });
  }
  try {
    return await chrome.runtime.sendMessage({ type: 'merlin-position' });
  } finally {
    await chrome.offscreen.closeDocument();
  }
}

// Ohne Manifest-Berechtigung fragt der Browser beim ersten Zugriff; das geht nur auf der
// sichtbaren Einstellungsseite.
function requestLocationAccess() {
  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      () => resolve(true),
      (error) => resolve(error.code !== error.PERMISSION_DENIED),
      { enableHighAccuracy: true, timeout: 20000 });
  });
}

// Reicht den Standort zum gerade gespeicherten Artikel nach. Scheitert still: die Speicherung
// selbst ist längst erledigt.
async function reportSaveLocation({ nextcloudUrl, authHeader, backendKind }, response) {
  try {
    const { statsLocation } = await chrome.storage.local.get('statsLocation');
    if (statsLocation !== true) return;
    const data = await response.json();
    const articleId = Number(backendKind === 'standalone' ? data?.id : data?.item?.item_id);
    if (!articleId) return;
    const position = await currentPosition();
    if (!position) return;
    const prefix = backendKind === 'standalone' ? '/api' : '/index.php/apps/merlin/api';
    await fetch(`${serverBase(nextcloudUrl)}${prefix}/stats/events`, {
      method: 'POST',
      headers: { 'Authorization': authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{
        type: 'locate', eventType: 'save', articleId, context: { ...statsContext(), ...position },
      }] }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // Server ohne Statistik oder kein Standort.
  }
}

// Schalter auf der Einstellungsseite.
const statsPlaceToggle = typeof document === 'undefined' ? null : document.getElementById('statsPlace');
if (statsPlaceToggle) {
  chrome.storage.local.get('statsLocation').then(({ statsLocation }) => {
    statsPlaceToggle.checked = statsLocation === true;
  });
  statsPlaceToggle.addEventListener('change', async () => {
    const allowed = statsPlaceToggle.checked && await requestLocationAccess();
    document.getElementById('statsPlaceDenied').hidden = allowed || !statsPlaceToggle.checked;
    statsPlaceToggle.checked = allowed;
    await chrome.storage.local.set({ statsLocation: allowed });
  });
}
