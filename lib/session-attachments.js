import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const media = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const attachmentKeyValid = (key) => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);
// JSON peer protocol: bound each object and all objects embedded with a log.
const maxObject = 40 * 1024 * 1024;
const maxEmbedded = 32 * 1024 * 1024;
const limitError = () => Object.assign(new Error('Session attachments exceed the current sync size limit'), { statusCode: 413 });
const missing = (err) => err?.code === 'ATTACHMENT_NOT_FOUND';
const goodName = (name) => typeof name === 'string' && Buffer.byteLength(name) <= 255 && name !== '' && !/[\x00-\x1f\x7f\\/<>:"|?*]/.test(name) && !/[. ]$/.test(name);

function entry(type, ref) {
  if (ref == null || typeof ref !== 'object' || !/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) || !Number.isSafeInteger(ref.bytes) || ref.bytes < 0) return;
  const { attachmentId, bytes } = ref;
  if (type === 'image' && media.has(ref.mediaType) && Number.isSafeInteger(ref.width) && ref.width > 0 && Number.isSafeInteger(ref.height) && ref.height > 0 && bytes > 0) {
    const imageRef = { attachmentId, bytes, mediaType: ref.mediaType, width: ref.width, height: ref.height };
    return { type, key: sha(JSON.stringify([type, imageRef])), ref: imageRef };
  }
  if (type === 'file' && goodName(ref.name)) {
    const fileRef = { attachmentId, bytes, name: ref.name };
    return { type, key: sha(JSON.stringify([type, fileRef])), ref: fileRef };
  }
}

export function sessionAttachmentRefs(lines) {
  const refs = new Map();
  const collect = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const part of blocks) {
      const item = entry(part?.type, part?.attachment);
      if (item) refs.set(item.key, item);
    }
  };
  for (const line of lines) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const data = event?.data;
    if (!data || typeof data !== 'object') continue;
    switch (event.type) {
      case 'user/message': case 'tool/ptc-dispatch': collect(data.content); break;
      case 'system/message': case 'developer/message': case 'tool/result': case 'team/message/queued':
        collect(data.message?.content); break;
      case 'agent/inbox/spliced':
        if (Array.isArray(data.inserted)) for (const message of data.inserted) collect(message?.content);
        break;
      case 'compaction/summary': collect(data.summary); collect(data.rawOutput); break;
      case 'assistant/message': case 'assistant/attempt':
        if (event.type === 'assistant/message') collect(data.message?.content);
        if (Array.isArray(data.stream)) for (const row of data.stream) {
          if (row?.type === 'chunk' && row.chunk?.type === 'block-end') collect([row.chunk.block]);
        }
    }
  }
  return refs;
}

export async function attachmentInventory(refs, store, cache) {
  if (!store || refs.size === 0) return undefined;
  const available = [], absent = [];
  for (const item of refs.values()) {
    let check = cache?.get(item.key);
    if (!check) {
      check = (async () => {
        const filename = item.type === 'image' ? store.imageHostPath(item.ref) : store.fileHostPath(item.ref);
        if (!filename) return false;
        const stat = await lstat(filename).catch(() => null);
        return stat?.isFile() && stat.size === item.ref.bytes;
      })().catch(() => false);
      cache?.set(item.key, check);
    }
    (await check ? available : absent).push(item.key);
  }
  return { available, absent };
}

async function attachmentBytes(item, store, signal) {
  if (!store) throw new Error('DSH attachment storage is unavailable');
  if (item.ref.bytes > maxObject) throw limitError();
  if (item.type === 'image') return Buffer.from((await store.readImage(item.ref, signal)).data);
  const chunks = [];
  let length = 0;
  for await (const part of store.readFileStream(item.ref, signal)) {
    length += part.byteLength;
    if (length > item.ref.bytes) throw new Error('Attachment length changed');
    chunks.push(Buffer.from(part));
  }
  return Buffer.concat(chunks, length);
}

export async function encodeAttachment(item, store, signal) {
  const data = await attachmentBytes(item, store, signal);
  if (data.length !== item.ref.bytes || `sha256:${sha(data)}` !== item.ref.attachmentId) throw new Error('Attachment bytes failed integrity verification');
  return { key: item.key, dataBase64: data.toString('base64') };
}

let nativeImageWriter;
async function imageWriter() {
  return nativeImageWriter ??= (async () => {
    try { return (await import('@deepseek-ai/dsh-attachment-local')).commitPreparedImageFile; }
    catch (err) { if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err; }
    const require = createRequire(await realpath(process.argv[1]));
    return (await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-attachment-local')).href)).commitPreparedImageFile;
  })();
}

async function publish(item, payload, store, signal) {
  if (!store) throw new Error('DSH attachment storage is unavailable');
  if (item.ref.bytes > maxObject) throw limitError();
  const str = payload?.dataBase64;
  if (payload?.key !== item.key || typeof str !== 'string' || str.length !== 4 * Math.ceil(item.ref.bytes / 3)) {
    throw new Error('Invalid attachment payload');
  }
  const data = Buffer.from(str, 'base64');
  if (data.length !== item.ref.bytes || data.toString('base64') !== str || `sha256:${sha(data)}` !== item.ref.attachmentId) {
    throw new Error('Attachment bytes failed integrity verification');
  }
  try { await attachmentBytes(item, store, signal); return { status: 'unchanged' }; }
  catch (err) { if (!missing(err)) throw err; }
  signal?.throwIfAborted();
  if (item.type === 'file') {
    const saved = await store.saveFile({ data, name: item.ref.name });
    if (saved.attachmentId !== item.ref.attachmentId || saved.bytes !== item.ref.bytes || saved.name !== item.ref.name) throw new Error('Received file reference changed');
  } else {
    // The reference names the normalized bytes. Do not run them through
    // saveImage again, which can emit a different digest under local policy.
    const filename = store.imageHostPath(item.ref);
    const id = item.ref.attachmentId.slice('sha256:'.length);
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('DSH native local image storage is required');
    const root = path.dirname(path.dirname(path.dirname(filename)));
    if (filename !== path.join(root, 'objects', id.slice(0, 2), id)) throw new Error('Unrecognized DSH image storage layout');
    await store.validateImage({ data, mediaType: item.ref.mediaType });
    signal?.throwIfAborted();
    await (await imageWriter())(root, { data, ref: item.ref });
  }
  await attachmentBytes(item, store, signal);
  return { status: 'imported' };
}

export const importAttachment = publish;

export async function embedSessionAttachments(refs, store, signal, skipKeys = []) {
  const skip = new Set(skipKeys), payloads = [];
  let total = 0;
  for (const item of refs.values()) {
    if (skip.has(item.key)) continue;
    try {
      if (total + item.ref.bytes > maxEmbedded) throw limitError();
      payloads.push(await encodeAttachment(item, store, signal));
      total += item.ref.bytes;
    } catch (err) { if (!missing(err)) throw err; }
  }
  return payloads;
}

export async function ensureSessionAttachments(refs, payloads, store, signal) {
  if (!Array.isArray(payloads)) throw new Error('Invalid session attachment list');
  const byKey = new Map();
  let total = 0;
  for (const payload of payloads) {
    const item = refs.get(payload?.key);
    if (!item || byKey.has(item.key)) throw new Error('Received attachment is not referenced by the session');
    total += item.ref.bytes;
    if (total > maxEmbedded) throw limitError();
    byKey.set(item.key, payload);
  }
  for (const item of refs.values()) {
    const payload = byKey.get(item.key);
    if (payload) await publish(item, payload, store, signal);
    else try { await attachmentBytes(item, store, signal); }
      catch (err) { if (!missing(err)) throw err; throw new Error('会话还有附件没有同步。请从保有原附件的设备同步。', { cause: err }); }
  }
}
