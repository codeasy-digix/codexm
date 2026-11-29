import { chatUploads, type ChatUpload } from "../imports/contracts/uploads";

export async function uploadChatFile(thread: string, file: File): Promise<ChatUpload> {
  const response = await fetch("/uploads/" + encodeURIComponent(thread), {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-CodexM-Filename": encodeURIComponent(file.name),
    },
    body: file,
  });
  const data = await response.json().catch(() => null);
  const [upload] = chatUploads([data]);
  if (!response.ok || !upload) throw new Error(data?.error || "첨부 파일을 저장하지 못했습니다.");
  return upload;
}
