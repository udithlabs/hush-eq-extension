// Hush Background Service Worker (Manifest V3)
// Manages offscreen audio engine lifecycle, strict sender validation,
// serialized lifecycle locks, and per-tab badges. Zero network or URL storage.

'use strict';

const OFFSCREEN_URL = 'offscreen.html';
let creatingOffscreenPromise = null;
let lifecycleChain = Promise.resolve();

function isValidTabId(tabId) {
  return Number.isInteger(tabId) && tabId >= 0;
}

function isValidStreamId(streamId) {
  return typeof streamId === 'string' && streamId.length > 0 && streamId.length <= 512;
}

function isTrustedExtensionSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  // Hush never injects content scripts; reject any message originating from a web tab
  if (sender.tab) return false;
  if (typeof sender.url === 'string') {
    const extRoot = chrome.runtime.getURL('');
    if (!sender.url.startsWith(extRoot)) return false;
  }
  return true;
}

function enqueueLifecycle(fn) {
  const run = lifecycleChain.then(fn, fn);
  lifecycleChain = run.catch(() => {});
  return run;
}

async function hasOffscreenDocument() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
    });
    return contexts.length > 0;
  }
  if (chrome.offscreen && chrome.offscreen.hasDocument) {
    return chrome.offscreen.hasDocument();
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Applies real-time warm Web Audio equalizer to captured tab audio.',
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

async function maybeCloseOffscreen(keepAliveCount) {
  if (keepAliveCount !== 0) return;
  try {
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch (_) {}
}

async function setGlobalLofiBadge(lofiActive) {
  try {
    if (lofiActive) {
      await chrome.action.setBadgeText({ text: 'LOFI' });
      await chrome.action.setBadgeBackgroundColor({ color: '#6D4AFF' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: '#E6FBFF' });
      }
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (_) {}
}

async function setTabBadge(tabId, eqActive, lofiActive) {
  if (!isValidTabId(tabId)) return;
  try {
    if (eqActive) {
      await chrome.action.setBadgeText({ tabId, text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#2861FF' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ tabId, color: '#E6FBFF' });
      }
    } else if (lofiActive) {
      await chrome.action.setBadgeText({ tabId, text: 'LOFI' });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#6D4AFF' });
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ tabId, color: '#E6FBFF' });
      }
    } else {
      await chrome.action.setBadgeText({ tabId, text: '' });
    }
  } catch (_) {}
}

function sendToOffscreen(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ ...payload, target: 'offscreen' }, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false, error: 'NO_RESPONSE' });
    });
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object' || message.target !== 'background') {
    return false;
  }

  if (!isTrustedExtensionSender(sender)) {
    sendResponse({ ok: false, error: 'UNTRUSTED_SENDER' });
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'GET_TAB_STATE':
        case 'SESSION_ENDED': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          const res = await enqueueLifecycle(async () => {
            // A new session can start while an earlier track-ended event waits in the queue.
            const state = (await hasOffscreenDocument())
              ? await sendToOffscreen({ type: 'GET_TAB_STATE', tabId: message.tabId })
              : { ok: true, active: false, standaloneLofi: false, activeCount: 0, keepAliveCount: 0 };
            if (!state.ok) return state;
            await setGlobalLofiBadge(state.standaloneLofi);
            await setTabBadge(message.tabId, state.active, state.standaloneLofi);
            if (message.type === 'SESSION_ENDED') {
              await maybeCloseOffscreen(state.keepAliveCount);
            }
            return state;
          });
          sendResponse(res);
          break;
        }

        case 'START_EQ': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          if (!isValidStreamId(message.streamId)) {
            sendResponse({ ok: false, error: 'INVALID_STREAM_ID' });
            return;
          }
          const res = await enqueueLifecycle(async () => {
            await ensureOffscreenDocument();
            const startRes = await sendToOffscreen({
              type: 'START_EQ',
              tabId: message.tabId,
              streamId: message.streamId,
              presetId: typeof message.presetId === 'string' ? message.presetId : undefined,
              params: message.params,
            });
            if (startRes.ok) {
              await setTabBadge(message.tabId, startRes.active, startRes.standaloneLofi);
            } else {
              await maybeCloseOffscreen(startRes.keepAliveCount);
            }
            return startRes;
          });
          sendResponse(res);
          break;
        }

        case 'UPDATE_EQ': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          if (!(await hasOffscreenDocument())) {
            sendResponse({ ok: false, error: 'NOT_ACTIVE' });
            return;
          }
          const res = await sendToOffscreen({
            type: 'UPDATE_EQ',
            tabId: message.tabId,
            presetId: typeof message.presetId === 'string' ? message.presetId : undefined,
            params: message.params,
          });
          sendResponse(res);
          break;
        }

        case 'STOP_EQ': {
          if (!isValidTabId(message.tabId)) {
            sendResponse({ ok: false, error: 'INVALID_TAB_ID' });
            return;
          }
          const res = await enqueueLifecycle(async () => {
            if (!(await hasOffscreenDocument())) {
              await setGlobalLofiBadge(false);
              await setTabBadge(message.tabId, false, false);
              return { ok: true, active: false, standaloneLofi: false, activeCount: 0, keepAliveCount: 0 };
            }
            const stopRes = await sendToOffscreen({
              type: 'STOP_EQ',
              tabId: message.tabId,
            });
            if (!stopRes.ok) return stopRes;
            await setGlobalLofiBadge(stopRes.standaloneLofi);
            await setTabBadge(message.tabId, stopRes.active, stopRes.standaloneLofi);
            await maybeCloseOffscreen(stopRes.keepAliveCount);
            return stopRes;
          });
          sendResponse(res);
          break;
        }

        case 'SET_STANDALONE_LOFI': {
          const enabled = Boolean(message.enabled);
          const tabId = isValidTabId(message.tabId) ? message.tabId : null;
          const tabEqActive = Boolean(message.tabEqActive);
          const res = await enqueueLifecycle(async () => {
            if (!enabled && !(await hasOffscreenDocument())) {
              await setGlobalLofiBadge(false);
              if (tabId !== null) await setTabBadge(tabId, false, false);
              return { ok: true, standaloneLofi: false, activeCount: 0, keepAliveCount: 0 };
            }
            await ensureOffscreenDocument();
            const lofiRes = await sendToOffscreen({
              type: 'SET_STANDALONE_LOFI',
              enabled,
            });
            if (lofiRes.ok) {
              await setGlobalLofiBadge(lofiRes.standaloneLofi);
              if (tabId !== null) {
                await setTabBadge(tabId, tabEqActive, lofiRes.standaloneLofi);
              }
            }
            await maybeCloseOffscreen(lofiRes.keepAliveCount);
            return lofiRes;
          });
          sendResponse(res);
          break;
        }

        default:
          sendResponse({ ok: false, error: 'UNKNOWN_COMMAND' });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err && err.message ? err.message : String(err),
      });
    }
  })();

  return true;
});

// Clean up audio capture whenever a tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  if (!isValidTabId(tabId)) return;
  enqueueLifecycle(async () => {
    if (!(await hasOffscreenDocument())) return;
    const res = await sendToOffscreen({ type: 'STOP_EQ', tabId });
    if (res.ok) await maybeCloseOffscreen(res.keepAliveCount);
  });
});
