import type { MastraDBMessage } from "@mastra/core/memory";
import { messageText } from "./conversation-memory.js";

const noun =
  "(?:rekening|kantong|dompet|tabungan|akun keuangan|akun)(?:ku|nya|mu)?";
const every = "(?:semua|seluruh|setiap|segenap|keseluruhan)";
const everyAccount = new RegExp(
  `\\b(?:${every}\\s+(?:isi\\s+)?${noun}\\b|all\\s+(?:my\\s+|of my\\s+)?(?:bank\\s+)?(?:accounts|wallets)\\b)`,
);
const negated =
  /\b(?:jangan|bukan|tidak perlu|tanpa|do not|not)\b[^.!?,\n]{0,55}\b(?:semua|seluruh|setiap|segenap|keseluruhan|all)\b/;
// A whole reply such as "ya, semua aja", not a word inside another request.
const everythingReply =
  /^(?:(?:ya|iya|ok|oke|okay|boleh|untuk|dari|di|yang|pakai|hitung)[\s,]+)*(?:semua(?:nya)?|seluruhnya|keseluruhan|all)(?:[\s,]+(?:aja|saja|dong|deh|ya|tolong|please))*[\s.!]*$/;
const mentionsAccount = new RegExp(`\\b${noun}\\b`);

export const searchKey = (value: unknown) =>
  typeof value === "string"
    ? value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ")
    : "";

export function explicitAllAccountsRequest(text: string) {
  const language = searchKey(text);
  return everyAccount.test(language) && !negated.test(language);
}

/** Whether this turn may cover every account: asked for now, answered with
 * "semua" to a question about accounts, or still in force from recent turns. */
export function allAccountsRequested(
  text: string,
  history: MastraDBMessage[] = [],
) {
  const latest = searchKey(text);
  if (negated.test(latest)) return false;
  const turns = history
    .slice(-12)
    .filter(({ role }) => role === "user" || role === "assistant")
    .map((message) => ({
      role: message.role as string,
      text: searchKey(messageText(message)),
    }));
  turns.push({ role: "user", text: latest });
  return turns.some(
    (turn, index) =>
      turn.role === "user" &&
      (explicitAllAccountsRequest(turn.text) ||
        (everythingReply.test(turn.text) &&
          index > 0 &&
          turns[index - 1].role === "assistant" &&
          mentionsAccount.test(turns[index - 1].text))),
  );
}

// Words that describe a list of accounts instead of naming one of them.
const listWords = new Set(
  (
    "* semua semuanya seluruh seluruhnya setiap segenap keseluruhan daftar list all my any " +
    "rekening rekeningku rekeningnya kantong kantongku kantongnya dompet dompetku tabungan " +
    "tabunganku akun akunku keuangan account accounts wallet wallets saya aku ku milik punya " +
    "apa saja aja yang ada"
  ).split(" "),
);

/** Accounts matching a name or number. Blank and generic wording ("semua",
 * "rekening") lists every account, with literal name matches first. */
export function matchAccounts<
  T extends { name?: unknown; accountNumber?: unknown },
>(accounts: T[], query: unknown): T[] {
  const term = searchKey(query);
  if (!term) return accounts;
  const includes = (account: T, text: string) =>
    searchKey(account.name).includes(text) ||
    searchKey(account.accountNumber).includes(text);
  const exact = accounts.filter((account) => searchKey(account.name) === term);
  const literal = accounts.filter((account) => includes(account, term));
  const words = term.split(/[\s,.?!"']+/).filter(Boolean);
  const specific = words.filter((word) => !listWords.has(word)).join(" ");
  if (!specific) return [...new Set([...exact, ...literal, ...accounts])];
  return literal.length
    ? [...new Set([...exact, ...literal])]
    : accounts.filter((account) => includes(account, specific));
}
