import { realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSyncEngine, readJsonBody, sendJson } from './lib/sync-engine.js';
import { createMailTool } from './lib/mail-tools.js';
import { registerMailGuard } from './lib/mail-session.js';
import { createScreenSetup, localScreenRequest } from './lib/screen-setup.js';
import { attachTailnetEntry } from './lib/tailnet-entry.js';

export const inject = ['webServer'];
const ROOT = '/api/plugins/dsh-cross-sync';
const BOOTSTRAP_BRIDGE = Symbol.for('@local/dsh-cross-sync/owner-bootstrap/v1');
const packageRoot = path.dirname(await realpath(fileURLToPath(import.meta.url)));
const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
const textError = (err) => String(err?.message || err).slice(0, 500);

// Local bundles need not be descendants of the DSH install in the filesystem.
// Try normal ESM resolution, then locate the copy shipped alongside the CLI.
async function loadDefineTool() {
  try { return (await import('@deepseek-ai/dsh-tools')).defineTool; } catch (err) {
    if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
  }
  const executables = [process.argv[1], ...[...(process.env.PATH || '').split(path.delimiter).filter(Boolean), path.join(os.homedir(), '.local/bin')]
    .flatMap(dir => [path.join(dir, 'dsh'), path.join(dir, 'node_modules', '@deepseek-ai/dsh', 'lib/bin.js')])];
  const visited = new Set();
  for (const executable of executables) {
    if (!executable) continue;
    const real = await realpath(executable).catch(() => null);
    if (!real) continue;
    let dir = path.dirname(real);
    while (!visited.has(dir)) {
      visited.add(dir);
      const entry = path.join(dir, 'node_modules', '@deepseek-ai/dsh-tools', 'lib/index.js');
      if (await realpath(entry).catch(() => null)) return (await import(pathToFileURL(entry).href)).defineTool;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  throw new Error('Cannot resolve the dsh-tools package shipped with DSH');
}
const defineTool = await loadDefineTool();

export function registerRoutes(ctx, engine, screen = createScreenSetup(packageRoot)) {
  const routes = [];
  function route(name, method, operation) {
    routes.push(ctx.webServer.register({
      kind: 'exact', auth: 'required', path: `${ROOT}/${name}`,
      async handler(req, res, peer) {
        if (peer?.principal?.kind !== 'owner') return sendJson(res, 403, { ok: false, error: 'forbidden' });
        if (!(Array.isArray(method) ? method.includes(req.method) : req.method === method)) return sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        const fetchSite = req.headers?.['sec-fetch-site'];
        if (req.method === 'POST' && ((fetchSite && fetchSite !== 'same-origin') ||
            req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json')) {
          return sendJson(res, 403, { ok: false, error: 'same_origin_json_required' });
        }
        try {
          const body = req.method === 'POST' ? await readJsonBody(req, 256 * 1024) : {};
          return sendJson(res, 200, await operation(body, req));
        } catch (err) {
          req.resume();
          const management = name === 'session-access' || name === 'manage-sessions';
          return sendJson(res, err.statusCode || 500, { ok: false, error: management && !err.managementSafe ? '无法完成会话管理请求，请刷新后核对。' : textError(err) });
        }
      },
    }));
  }
  const unregister = () => {
    screen.dispose?.();
    for (const dispose of routes.splice(0).reverse()) dispose();
  };
  const claim = async ({ code, host }) => {
    let result;
    try { result = await engine.pairWithCode(code, { hostOverride: host }); }
    catch (err) { return { ok: false, error: textError(err), state: await engine.getState() }; }
    return { ok: true, result, state: await engine.getState() };
  };
  try {
    route('state', 'GET', () => engine.getState());
    route('devices', 'GET', () => engine.pickDevices());
    route('invitations', ['GET', 'POST'], (body, req) => req.method === 'GET' ? engine.invitations() : engine.invite(body));
    route('screen-entry', 'POST', (body, req) => engine.screenEntry(body, {
      local:localScreenRequest(req),
      ...(req.headers.host==='127.0.0.1:3080' && localScreenRequest(req,true) && {inline:true}),
    }));
    route('screen-setup', ['GET','POST'], (body,req) => {
      if (req.method === 'GET') return screen.status(localScreenRequest(req));
      if (body?.action === 'start' && engine.getUpdateState?.().phase === 'applying') throw bad('插件正在更新，请稍后开启共享。');
      return screen.action(body,localScreenRequest(req,true));
    });
    routes.push(ctx.webServer.register({kind:'exact',auth:'required',path:`${ROOT}/screen-source`,async handler(req,res,peer) {
      if (peer?.principal?.kind !== 'owner') return sendJson(res,403,{ok:false,error:'forbidden'});
      if (req.method !== 'GET') return sendJson(res,405,{ok:false,error:'method_not_allowed'});
      if (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) return sendJson(res,403,{ok:false,error:'forbidden'});
      let data;
      try { data = await screen.source(); } catch { return sendJson(res,404,{ok:false,error:'屏幕源码缺失或校验失败。'}); }
      res.writeHead(200,{'Content-Type':'application/zip','Content-Length':data.length,'Cache-Control':'private, no-store',
        'Content-Disposition':'attachment; filename="TailRemote-source.zip"','X-Content-Type-Options':'nosniff'});
      res.end(data);
    }}));
    route('session-devices', 'GET', () => engine.sessionDevices());
    route('session-access', 'POST', async body => {
      await engine.setSessionAccess(body);
      return { ok: true, state: await engine.getState({ trackModels: false }) };
    });
    route('manage-sessions', 'POST', body => engine.manageSessions(body));
    route('device-label', 'POST', body => engine.labelDevice(body));
    route('device-display', 'POST', body => engine.sendDisplay(requireId(body.peerId)));
    route('device-rendered', 'POST', body => engine.noteRendered(body));
    route('repair-sessions', 'POST', async () => ({ ok: true, result: await engine.repairSessions() }));
    route('config', 'POST', async (body) => {
      await engine.updateConfig(body.patch ?? body);
      return { ok: true, state: await engine.getState() };
    });
    route('github-update-token', 'POST', async (body) => {
      await engine.changeGithubUpdateToken(body);
      return { ok: true, state: await engine.getState({ trackModels: false }) };
    });
    route('plugin-choices', 'POST', async ({ peerId }) => ({ ok: true, choices: await engine.fetchPluginChoices(requireId(peerId)) }));
    route('enroll-plugins', 'POST', async ({ repository }) => engine.enrollSharedPlugins(repository));
    route('peers', 'POST', async (body) => {
      let result;
      switch (body.action) {
        case 'pair_code': return claim(body);
        case 'import': case 'import_pairing': result = await engine.importPairingCode(body.pairingCode); break;
        case 'add': result = await engine.addOrUpdatePeer(body.peer ?? body); break;
        case 'update': result = await engine.addOrUpdatePeer({ ...body.peer, id: requireId(body.peerId) }); break;
        case 'remove': result = await engine.removePeer(requireId(body.peerId)); break;
        case 'test': result = await engine.testPeer(requireId(body.peerId)); break;
        default: throw bad('Unknown peer action');
      }
      const state = await engine.getState();
      return result?.ok === false ? { ok: false, error: result.error, state, result } : { ok: true, result, state };
    });
    route('pairing', 'POST', async (body) => {
      switch (body.action) {
        case 'create': case 'refresh': {
          await engine.createOrRefreshPairingCode();
          const state = await engine.getState();
          return { ok: true, pairing: state.pairing, state };
        }
        case 'clear': engine.clearPairingCode(); return { ok: true, state: await engine.getState() };
        case 'pick': {
          const { action, ...input } = body;
          const result = await engine.pairPicked(input);
          if (!result.ok) return result;
          return { ok: true, result, state: await engine.getState() };
        }
        case 'claim': return claim(body);
        default: throw bad('Unknown pairing action');
      }
    });
    route('clients', 'POST', async (body) => {
      if (body.action !== 'revoke') throw bad('Unknown client action');
      const result = await engine.revokeClient(body.clientId);
      return { ok: true, result, state: await engine.getState() };
    });
    route('tailscale', 'POST', async (body) => {
      let result;
      switch (body.action) {
        case 'install': result = await engine.tailscaleInstall(); break;
        case 'start': result = await engine.tailscaleStart(); break;
        case 'login': result = await engine.tailscaleLogin(); break;
        case 'refresh': case 'status': result = { ok: true, status: await engine.tailscaleStatus() }; break;
        default: throw bad('Unknown tailscale action');
      }
      const state = await engine.getState();
      return result?.ok === false ? { ok: false, error: result.error, result, state } : { ok: true, result, state };
    });
    route('export', 'POST', async () => {
      const result = await engine.exportBundle();
      const state = await engine.getState();
      if (result?.ok === false) return { ok: false, error: result.error, result, state };
      const zipPath = result.zipPath;
      return { ok: true, zipPath, path: zipPath, result: { zipPath, path: zipPath }, state };
    });
    route('sync', 'POST', async ({ peerId, dryRun, scope }) => {
      const results = await sync(engine, peerId, dryRun, scope);
      return { ok: true, results, state: await engine.getState({ trackModels: dryRun !== true && (!scope || scope === 'models') }) };
    });
    return unregister;
  } catch (err) { unregister(); throw err; }
}

function requireId(id) {
  if (typeof id !== 'string' || !id) throw bad('peerId required');
  return id;
}
function sync(engine, peerId, dryRun, scope) {
  return peerId == null ? engine.syncAllPeers({ dryRun, scope }) : engine.syncPeer(requireId(peerId), { dryRun, scope }).then(result => [result]);
}
const param = (description, options = {}) => ({ type: 'string', description, ...options });
const toolActions = ['status', 'session_devices', 'set_device_label', 'sync', 'preview', 'enroll_plugins', 'test_peer', 'add_peer', 'remove_peer', 'set_mapping', 'create_code', 'pair_code', 'revoke_client', 'tailscale_status', 'tailscale_install', 'tailscale_start', 'tailscale_login', 'export_bundle'];
function registerTool(ctx, engine) {
  return ctx.tools.register(defineTool({
    name: 'dsh_cross_sync',
    description: 'Check or manage DSH cross-device sync. When the user explicitly asks to set up plugin and skill sync for a GitHub repository, call enroll_plugins with the repository on this receiving computer; it verifies the paired publisher against the existing signing key, captures only the currently shared bundle names, and reports plugin/skill results. Do not enroll on a URL alone without a direct user request, do not bypass pairing, and never ask for secrets in chat. Ordinary sync can copy sessions, skills and model settings; run it only for an explicitly authorized destination.',
    timeoutMs: 600_000,
    parameters: {
      action: param('Sync operation to run.', { required: true, enum: toolActions }),
      repository: param('For enroll_plugins only: the user-authorized private GitHub URL or owner/repo already configured on this receiver. Never put a credential in the URL.'),
      peerId: param('Peer ID; omit for all enabled peers when syncing.'),
      scope: param('Optional single data type for sync or preview. Omit to use the scopes enabled on both devices.', { enum: ['sessions', 'skills', 'models', 'plugins'] }),
      pairingCode: param('Pairing code for add_peer; prefer entering secrets in the Web UI.'),
      code: param('Short, direct, or legacy code for pair_code.'), host: param('Optional hostname or origin for a short code.'),
      clientId: param('Authorized client ID for revoke_client.'),
      name: param('Peer display name.'), url: param('Peer HTTP(S) origin.'), token: param('Peer token; prefer entering secrets in the Web UI.'),
      mappingKey: param('Shared workspace mapping key.'), localPath: param('Absolute local workspace path.'), label: param('Workspace display name or local device nickname.'),
      deviceId: param('Device ID from session_devices for set_device_label, not a peer connection id.'),
      sessionId: param('Optional session to look up with session_devices. No messages are returned.'),
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true }, json: { type: 'string', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.json }],
    },
    async execute(args) {
      let result;
      try {
        switch (args.action) {
          case 'session_devices': {
            const { rows, ...data } = await engine.sessionDevices();
            result = { ...data, count: Object.keys(rows).length, session: args.sessionId && Object.hasOwn(rows, args.sessionId) ? rows[args.sessionId] : null };
            break;
          }
          case 'set_device_label': result = await engine.labelDevice({ deviceId:args.deviceId, label:args.label }); break;
          case 'status': {
            const state = await engine.getState();
            result = { ok: true, device: state.device, server: state.server, syncing: state.syncing,
              summary: { sessionCount: state.summary.sessionCount, legacySessionCount: state.summary.legacySessionCount, skillFileCount: state.summary.skillFileCount },
              peers: state.peers.slice(0, 20), peerCount: state.peers.length,
              authorizedClients: state.authorizedClients.slice(0, 20).map(({ canManage, managementEligible, ...client }) => client), authorizedClientCount: state.authorizedClients.length };
            break;
          }
          case 'sync': case 'preview': {
            const all = await sync(engine, args.peerId, args.action === 'preview', args.scope);
            result = { ok: all.every(x => x.ok), resultCount: all.length,
              results: all.slice(0, 20).map(({ items, notes, ...row }) => ({ ...row, ...(items && { itemCount: items.length, items: items.slice(0, 20) }) })) };
            break;
          }
          case 'enroll_plugins': result = await engine.enrollSharedPlugins(args.repository); break;
          case 'test_peer': result = await engine.testPeer(requireId(args.peerId)); break;
          case 'add_peer': result = { ok: true, peer: args.pairingCode ? await engine.importPairingCode(args.pairingCode) : await engine.addOrUpdatePeer({ name: args.name, url: args.url, token: args.token }) }; break;
          case 'remove_peer': result = { ok: true, ...(await engine.removePeer(requireId(args.peerId))) }; break;
          case 'set_mapping': await engine.setMapping({ key: args.mappingKey, localPath: args.localPath, label: args.label }); result = { ok: true, key: args.mappingKey }; break;
          case 'create_code': result = { ok: true, ...(await engine.createOrRefreshPairingCode()) }; break;
          case 'pair_code': result = await engine.pairWithCode(args.code, { hostOverride: args.host }); break;
          case 'revoke_client': result = await engine.revokeClient(args.clientId); break;
          case 'tailscale_status': result = { ok: true, tailscale: await engine.tailscaleStatus() }; break;
          case 'tailscale_install': result = await engine.tailscaleInstall(); break;
          case 'tailscale_start': result = await engine.tailscaleStart(); break;
          case 'tailscale_login': result = await engine.tailscaleLogin(); break;
          case 'export_bundle': result = await engine.exportBundle(); break;
          default: throw bad('Unknown sync action');
        }
      } catch (err) { result = { ok: false, error: textError(err) }; }
      let json = JSON.stringify(result);
      if (json.length > 14_000) {
        if (result.results) result.results = result.results.slice(0, 5).map(({ items, ...row }) => row);
        if (result.peers) result.peers = result.peers.slice(0, 5);
        json = JSON.stringify({ ...result, truncated: true });
      }
      if (json.length > 14_000) json = JSON.stringify({ ok: result.ok, truncated: true });
      return { ok: result.ok, json };
    },
  }));
}

function registerMail(ctx, ownerCtx, engine) {
  if (typeof ctx.tools.guard !== 'function' || typeof ctx.tools.get !== 'function') return;
  const lifetime = new AbortController();
  const tool = createMailTool({ agents: ctx.agents, approval: ctx.approval, mail: engine.mail, lifetime: lifetime.signal });
  if (!tool) return;
  const unguard = registerMailGuard(ctx, ownerCtx);
  try {
    const unregister = ctx.tools.register(tool);
    return () => { lifetime.abort(); try { unregister(); } finally { unguard(); } };
  } catch (err) { lifetime.abort(); unguard(); throw err; }
}

export function apply(ctx) {
  // Optional: a normal local DSH and clients without webStartup still work.
  // Do not add a trusted host, mutate startup flags, or configure Serve here.
  ctx.inject(['webStartup','webServer'], scope => attachTailnetEntry(scope));
  ctx.effect(() => {
    const home = path.resolve(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'));
    const bootstrap = globalThis[BOOTSTRAP_BRIDGE]?.get(home);
    const bootstrapReceiverFresh = bootstrap?.pendingRoot === packageRoot && !bootstrap.describe && !bootstrap.adopt;
    const screen = createScreenSetup(packageRoot);
    const engine = createSyncEngine(ctx, { isScreenBusy:screen.isBusy,
      ...(bootstrapReceiverFresh && {bootstrapReceiverFresh:true,bootstrapPublisherCheck:bootstrap.bootstrapPublisherCheck}) });
    const unregisterRoutes = registerRoutes(ctx, engine, screen);
    try {
      ctx.on?.('session/event', (session, event) => {
        if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
          void engine.localMessage(session.id, event).catch(() => console.warn('[dsh-cross-sync] Device index unavailable'));
        }
      });
      const unregisterTool = ctx.inject(['tools'], toolCtx => registerTool(toolCtx, engine));
      const unregisterMail = ctx.inject(['tools', 'agents', 'approval'], toolCtx => registerMail(toolCtx, ctx, engine));
      if (bootstrapReceiverFresh) {
        bootstrap.describe = engine.describeBootstrapReceiver;
        bootstrap.adopt = engine.adoptBootstrap;
      }
      engine.start().catch(err => console.warn('[dsh-cross-sync] Startup failed:', textError(err)));
      return () => {
        try { if (typeof unregisterMail === 'function') unregisterMail(); }
        finally {
          try { if (typeof unregisterTool === 'function') unregisterTool(); }
          finally {
            if (bootstrapReceiverFresh && bootstrap.adopt === engine.adoptBootstrap) { delete bootstrap.describe; delete bootstrap.adopt; }
            unregisterRoutes(); engine.dispose();
          }
        }
      };
    } catch (err) { unregisterRoutes(); engine.dispose(); throw err; }
  });
}
