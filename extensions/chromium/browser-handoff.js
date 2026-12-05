import { validateUrls } from './protocol.js';

const KEY = 'ndmBrowserHandoff';
const TAB_LIFETIME = 10 * 60 * 1000;
const SIGNAL_LIFETIME = 5000;
const navigationFilter = { url: [{ schemes: ['http', 'https'] }] };

function httpUrl(input) {
  try {
    const [value] = validateUrls([input]);
    const url = new URL(value);
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function createBrowserHandoff(api, deliver) {
  const navigation = api.webNavigation;
  const downloads = api.downloads;
  const session = api.storage.session;
  if (!navigation?.onErrorOccurred || !downloads?.onDeterminingFilename || !session || !api.tabs?.create) return null;

  let storage = Promise.resolve();
  let state;
  function change(operation) {
    const result = storage.then(async () => {
      const now = Date.now();
      state ??= (await session.get(KEY))[KEY] ?? {};
      const previous = JSON.stringify(state);
      for (const [id, tab] of Object.entries(state)) {
        if (tab.expires < now) delete state[id];
      }
      const result = operation(state, now);
      if (JSON.stringify(state) !== previous) {
        try {
          await session.set({ [KEY]: state });
        } catch (error) {
          state = undefined;
          throw error;
        }
      }
      return result;
    });
    storage = result.catch(() => {});
    return result;
  }

  function observe(event, operation) {
    event.addListener(details => { void change((state, now) => operation(details, state, now)).catch(() => {}); }, navigationFilter);
  }

  navigation.onBeforeNavigate.addListener(details => {
    const start = httpUrl(details.url);
    if (!start) return;
    void change((state, now) => {
      const tab = state[details.tabId];
      let ambiguous = false;
      for (const [id, candidate] of Object.entries(state)) {
        if (Number(id) === details.tabId) continue;
        for (const frame of Object.values(candidate.frames)) {
          if (frame.start === start && now - frame.seen < SIGNAL_LIFETIME) {
            frame.ambiguous = true;
            ambiguous = true;
          }
        }
      }
      if (tab) tab.frames[details.frameId] = {
        start, seen: now, ambiguous, initiator: tab.documents[details.frameId] ?? tab.documents[0],
      };
    }).catch(() => {});
  }, navigationFilter);

  observe(navigation.onCommitted, (details, state) => {
    const tab = state[details.tabId];
    if (!tab) return;
    if (details.frameId === 0) {
      tab.frames = {};
      tab.documents = {};
    } else delete tab.frames[details.frameId];
    const url = httpUrl(details.url);
    if (url) tab.documents[details.frameId] = url;
  });

  observe(navigation.onErrorOccurred, (details, state, now) => {
    const tab = state[details.tabId];
    const frame = tab?.frames[details.frameId];
    if (!frame) return;
    if (details.error !== 'net::ERR_ABORTED') {
      delete tab.frames[details.frameId];
      return;
    }
    frame.final = httpUrl(details.url);
    frame.aborted = now;
  });

  api.tabs.onRemoved.addListener(tabId => {
    // Chrome can close a just-opened tab when its first navigation becomes a download.
    void change((state, now) => {
      if (state[tabId]) state[tabId].expires = Math.min(state[tabId].expires, now + SIGNAL_LIFETIME);
    }).catch(() => {});
  });

  async function claim(start, final, referrer) {
    return change((state, now) => {
      const candidates = [];
      for (const [id, tab] of Object.entries(state)) {
        for (const frame of Object.values(tab.frames)) {
          const matchesReferrer = frame.initiator && referrer && (
            referrer === frame.initiator || referrer === new URL(frame.initiator).origin + '/'
          );
          // location.replace() can make Chrome report the prior document as DownloadItem.url.
          const browserUsedDocument = matchesReferrer && frame.initiator === start;
          if (frame.start !== start && !browserUsedDocument) continue;
          if (frame.aborted !== undefined && now - frame.aborted > SIGNAL_LIFETIME) continue;
          if (frame.final && frame.final !== final) continue;
          if (frame.initiator && referrer && !matchesReferrer) continue;
          candidates.push({ id, frame });
        }
      }
      if (candidates.length !== 1 || candidates[0].frame.ambiguous) return 'unmatched';
      const [{ id, frame }] = candidates;
      if (!frame.final) return 'pending';
      delete state[id];
      return 'matched';
    });
  }

  downloads.onDeterminingFilename.addListener((item, suggest) => {
    const start = httpUrl(item.url);
    const final = httpUrl(item.finalUrl || item.url);
    if (!start || !final || item.incognito || item.byExtensionId) return;
    const referrer = httpUrl(item.referrer);
    void (async () => {
      let result = await claim(start, final, referrer);
      // The aborted-navigation and download notifications may arrive in either order.
      for (let retries = 0; result === 'pending' && retries < 15; retries++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        result = await claim(start, final, referrer);
      }
      if (result === 'matched' && await deliver(final, item.totalBytes)) {
        await downloads.cancel(item.id);
      }
    })().catch(() => {
      // Chrome can still save the original download if attribution or handoff fails.
    }).finally(suggest);
    return true;
  });

  return async (url, openerTabId) => {
    const tab = await api.tabs.create({ url: 'about:blank', ...(Number.isInteger(openerTabId) ? { openerTabId } : {}) });
    await change((state, now) => {
      state[tab.id] = { expires: now + TAB_LIFETIME, frames: {}, documents: {} };
    });
    await api.tabs.update(tab.id, { url });
  };
}
