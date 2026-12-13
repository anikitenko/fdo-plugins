// Customize these non-secret values in a local copy before building.
// FDO provides the password at runtime. Never put credentials in this file.
export const endpoint = "vpn.example.invalid:443";
export const username = "vpn-user";
export const networks: [string, string] = ["192.0.2.0/24", "198.51.100.0/24"];
