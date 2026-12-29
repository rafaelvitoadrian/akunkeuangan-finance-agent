import mcp from "../vendor/mcp.js";
import {
  hasPermission,
  permissionIndex,
} from "../vendor/src/utils/permissions.js";
import { AgentError } from "./errors.js";
import type { FinanceSession } from "./financial-tracker.js";

export type Permissions = ReturnType<typeof permissionIndex>;

export async function readPermissions(
  session: Pick<FinanceSession, "target" | "token">,
  signal: AbortSignal,
): Promise<Permissions> {
  try {
    return permissionIndex(
      await mcp.financePermissionProfiles({ ...session, signal }),
    );
  } catch (error: any) {
    if (error?.status === 401)
      throw new AgentError(
        401,
        "INVALID_SESSION",
        "Sesi berakhir. Silakan login kembali.",
      );
    throw new AgentError(
      502,
      "PERMISSION_UNAVAILABLE",
      "Izin akun belum dapat diperiksa. Coba kembali.",
    );
  }
}

/** The same rule as the apps: reading history needs View, everything that
 * reaches the model or changes a conversation needs Initiate. */
export function assertChatAllowed(permissions: Permissions, method: string) {
  if (!hasPermission(permissions, "ai", method === "GET" ? "view" : "initiate"))
    throw new AgentError(
      403,
      "CHAT_FORBIDDEN",
      "Profil izin Anda tidak mengizinkan chat dengan Tebby. Hubungi administrator.",
    );
}
