/**
 * Direct Node launch fixture.
 *
 * Run with `node test/fixtures/host-node-launch.mjs <host-module> <db-path>`.
 * It imports the TypeScript host through Node's type stripping, starts an HTTP
 * server on an ephemeral port, performs a real submit/list/status call through
 * the HTTP provider adapter, and closes everything before exiting.
 */

import { pathToFileURL } from 'node:url';

const [, , hostModulePath, databasePath] = process.argv;
if (!hostModulePath || !databasePath) {
  throw new Error('usage: host-node-launch.mjs <host-module> <db-path>');
}

const module = await import(pathToFileURL(hostModulePath).href);
const host = module.createReferenceTimelineHost({ databasePath });
const scope = {
  tenantId: 'tenant_launch',
  subject: { type: 'incident', id: 'INC-LAUNCH-1' },
};
const session = host.createSession({
  viewer: {
    tenantId: scope.tenantId,
    viewerKey: 'launch_viewer',
    actor: { kind: 'user', label: 'Launch' },
  },
  access: {
    scopes: [
      {
        subject: scope.subject,
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      },
    ],
  },
});
const server = await module.createServer({ host, port: 0 });
try {
  const provider = module.createHttpTimelineProvider({
    baseUrl: server.url,
    sessionToken: session.token,
    csrfToken: session.csrfToken,
  });
  const signal = new AbortController().signal;
  const submitted = await provider.submitComment({
    scope,
    submissionId: 'launch-submission',
    audience: 'participants',
    body: { format: 'plain', text: 'launched\nfrom node' },
    signal,
  });
  const page = await provider.list({
    scope,
    filter: {},
    limit: 10,
    signal,
  });
  const status = await provider.getSubmissionStatus({
    scope,
    submissionId: 'launch-submission',
    signal,
  });
  console.log(
    JSON.stringify({
      ok: true,
      port: server.port,
      submitted: submitted.status,
      status: status.status,
      entries: page.entries.length,
      text:
        page.entries[0]?.contentState === 'visible' &&
        page.entries[0].content.kind === 'comment' &&
        page.entries[0].content.body.format === 'plain'
          ? page.entries[0].content.body.text
          : null,
    }),
  );
} finally {
  await server.close();
  host.close();
}
