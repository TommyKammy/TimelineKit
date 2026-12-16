import { mountConversationView } from '../dist/viewer.js';
import { createSearchHttpTransport, mountSearchView } from '../dist/search.js';
import { createConversationHttpClient } from '../../../examples/host/src/conversation-http-client.ts';
import { bindEntryHistory, createEntryUrl } from '../../../examples/host/src/entry-links.ts';

const { scope, accessVersion } = globalThis.bootstrap;
const view = mountConversationView(document.querySelector('main'), {
  scope, accessVersion, createEntryUrl,
  transport: createConversationHttpClient({ ...bootstrap, limit: 1 }),
  attachments: () => ({}), newOperationId: () => crypto.randomUUID(),
  onAccessLost: () => { globalThis.lost = true; },
  onContentChange: change => search.invalidate(change),
  onNavigate: target => links.revealEntry(target),
});
const links = bindEntryHistory(view, result => { globalThis.lastResult = result; });
const search = mountSearchView(document.querySelector('aside'), {
  scope, accessVersion, navigation: links, budget: view.budget,
  transport: createSearchHttpTransport(bootstrap),
  onAccessLost: () => view.destroy(),
});
view.registerSensitive(links);
view.registerSensitive(search);
globalThis.links = links;
void links.openCurrent();
