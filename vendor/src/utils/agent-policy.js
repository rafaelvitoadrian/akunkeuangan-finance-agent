export const AGENT_REQUEST_TIMEOUT_MS = 300_000;
export const AGENT_READ_TIMEOUT_MS = 60_000;
export const AGENT_MAX_RETRIES = 10;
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
