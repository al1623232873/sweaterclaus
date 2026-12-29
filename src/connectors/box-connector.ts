import { gatewayBase } from './sprites-discovery.js';
import { AppError } from '../core/errors.js';
import { gatewayPost, type Preflight } from './gateway-write.js';

export const receiptFolder = 'SweaterClaus-Receipts';
export function safeSegment(raw: string) {
  const value = raw.replace(/[\x00-\x1f\x7f-\x9f\\/:*?"<>|]/g, '').trim();
  if (!value || value === '.' || value === '..' || value.length > 255) throw new AppError(400,'INVALID_BOX_NAME');
  return value;
}
export function folderId(id: unknown): string {
  if (typeof id !== 'string' || !/^\d+$/.test(id)) throw new AppError(400,'INVALID_BOX_ID');
  return id;
}
function receiptId(id:unknown,kind:'UPLOAD'|'FOLDER') {
  if (typeof id !== 'string' || !/^[1-9]\d*$/.test(id))
    throw new AppError(502,'BOX_INVALID_'+kind+'_RESPONSE');
  return id;
}
function checkFile(name: string, file: Blob) {
  if (file.size > 50 * 1024 * 1024) throw new AppError(413,'BOX_FILE_TOO_LARGE');
  return safeSegment(name);
}
export interface Upload {
  id: string; name: string; status: number; version: boolean; demo: boolean; url?:string;
}
export interface BoxClient {
  ensureFolder(name: string, parentId: string, preflight?:Preflight): Promise<string>;
  uploadFile(parentId: string, name: string, file: Blob, preflight?:Preflight): Promise<Upload>;
}

type ConflictBody = {context_info?:{conflicts?:unknown}};
function uniqueMatch(entries:unknown[],type:'file'|'folder',expectedName:string) {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !('type' in entry) || entry.type !== type) continue;
    if (!('name' in entry) || typeof entry.name !== 'string' || entry.name !== expectedName) continue;
    if (!('id' in entry) || typeof entry.id !== 'string' || !/^[1-9]\d*$/.test(entry.id))
      throw new AppError(502,'BOX_CONFLICT_TYPE_MISMATCH');
    ids.add(entry.id);
  }
  if (!ids.size) throw new AppError(502,'BOX_CONFLICT_TYPE_MISMATCH');
  if (ids.size !== 1) throw new AppError(502,'BOX_CONFLICT_AMBIGUOUS');
  return [...ids][0];
}
export function folderConflictId(body:ConflictBody,expectedName:string) {
  const items = body?.context_info?.conflicts;
  if (!Array.isArray(items)) throw new AppError(502,'BOX_CONFLICT_TYPE_MISMATCH');
  return uniqueMatch(items,'folder',expectedName);
}
export function fileConflictId(body:ConflictBody,expectedName:string) {
  const items = body?.context_info?.conflicts;
  return uniqueMatch(Array.isArray(items) ? items : [items],'file',expectedName);
}

export class LiveSpritesBoxClient implements BoxClient {
  private base: string;
  constructor(base: string) { this.base = gatewayBase(base); }

  private async post(path: string, body: string | FormData, preflight?:Preflight, allowConflict = true) {
    const response = await gatewayPost(this.base + path, {
      body,
      headers: typeof body === 'string' ? { 'Content-Type':'application/json' } : {},
    },preflight);
    if (!response.ok && !(allowConflict && response.status === 409)) {
      await response.body?.cancel().catch(()=>undefined);
      throw new AppError(502, 'BOX_HTTP_' + response.status);
    }
    const data = await response.json().catch(()=>null) as {
      id?: string; entries?: {id: string}[]; context_info?: {conflicts?: unknown};
    };
    return { data, status: response.status };
  }

  async ensureFolder(name: string, parentId = '0', preflight?:Preflight) {
    const expectedName = safeSegment(name);
    const {status,data} = await this.post('/2.0/folders', JSON.stringify({
      name: expectedName, parent:{ id: folderId(parentId) },
    }),preflight);
    return status === 409 ? folderConflictId(data,expectedName) : receiptId(data?.id,'FOLDER');
  }

  async uploadFile(parentId: string, rawName: string, file: Blob, preflight?:Preflight) {
    const name = checkFile(rawName, file);
    const form = (attributes: {name:string; parent?:{id:string}}) => {
      const body = new FormData();
      body.append('attributes', JSON.stringify(attributes));
      body.append('file', file, name);
      return body;
    };
    let result = await this.post('/upload/files/content', form({name,parent:{id:folderId(parentId)}}),preflight);
    const existingFileId = result.status === 409 ? fileConflictId(result.data,name) : undefined;
    if (existingFileId) {
      result = await this.post(`/upload/files/${existingFileId}/content`, form({name}), preflight, false);
    }
    const entries = result.data?.entries;
    const id = receiptId(Array.isArray(entries) && entries.length === 1 ? entries[0]?.id : undefined,'UPLOAD');
    if (existingFileId && id !== existingFileId) throw new AppError(502,'BOX_INVALID_UPLOAD_RESPONSE');
    return { id, name, version:!!existingFileId, status:result.status, demo:false, url:'https://app.box.com/file/'+id };
  }
}

export class DemoBoxClient implements BoxClient {
  async ensureFolder(name: string, parentId = '0') {
    safeSegment(name); folderId(parentId);
    return '251226';
  }
  async uploadFile(parentId: string, name: string, file: Blob) {
    folderId(parentId);
    return { id: String(Date.now()) + (name.endsWith('.md') ? '1':'0'),
      name: checkFile(name,file), status:201, version:false, demo:true };
  }
}
