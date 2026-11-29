export const maxChatUploads = 5;
export const maxChatUploadBytes = 20 * 1024 * 1024;

export type ChatUpload = { id: string; name: string; size: number };

export function chatUploads(value: unknown): ChatUpload[] {
  if (!Array.isArray(value)) return [];
  const result: ChatUpload[] = [];
  for (const file of value) {
    if (!file || typeof file.id !== "string" || !/^[0-9a-f]{32}$/.test(file.id) ||
        typeof file.name !== "string" || !file.name || file.name.length > 200 ||
        !Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxChatUploadBytes) continue;
    if (!result.some(existing => existing.id === file.id)) {
      result.push({ id: file.id, name: file.name, size: file.size });
    }
    if (result.length === maxChatUploads) break;
  }
  return result;
}
