export const AGENT_REQUEST_TIMEOUT_MS = 300_000;
export const AGENT_READ_TIMEOUT_MS = 60_000;
export const AGENT_MAX_RETRIES = 3;
// A model that has not started to answer by then is treated as down.
export const PROVIDER_START_TIMEOUT_MS = 60_000;
export const PROVIDER_RETRIES = 2;
// Changes saved without a click before the user has to ask again.
export const MAX_AUTOMATIC_CHANGES = 25;
export const approvalModes = [
  {
    value: "ask",
    label: "Tanya selalu",
    description: "Tinjau setiap penambahan dan edit sebelum disimpan.",
  },
  {
    value: "auto",
    label: "Setujui untuk saya",
    description:
      "Penambahan otomatis. Edit data yang sudah ada tetap meminta persetujuan.",
  },
  {
    value: "full",
    label: "Akses penuh",
    description: "Tambah dan edit otomatis sesuai izin akun Anda.",
  },
];
export const approvalMode = (value) =>
  approvalModes.some((mode) => mode.value === value) ? value : "ask";
export function mayAutoApprove(mode, tool) {
  return (
    /^(create|update)_(account|category|transaction)$/.test(tool) &&
    (mode === "full" || (mode === "auto" && tool.startsWith("create_")))
  );
}
