import { chatIdFromPath, chatPath } from "../contracts/web";

const prefix = "codexm.lastChat.";

export function readLastChat(principal: string) {
  try { return chatIdFromPath(localStorage.getItem(prefix + principal) ?? ""); }
  catch { return ""; }
}

export function rememberLastChat(principal: string, id: string) {
  try { localStorage.setItem(prefix + principal, chatPath(id)); }
  catch { /* Navigation still works when storage is unavailable. */ }
}

export function forgetLastChat(principal: string, id: string) {
  try {
    const key = prefix + principal;
    if (localStorage.getItem(key) === chatPath(id)) localStorage.removeItem(key);
  } catch { /* Storage may be unavailable. */ }
}
