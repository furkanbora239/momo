// MODIFIED: the native consumer uses a single public GitHub discovery endpoint.
export const sharedManifestURL = "https://raw.githubusercontent.com/furkanbora239/momo-model-catalog/model-catalog-v1/manifest.json"
export const sharedSnapshotURL = (sha256: string) => new URL(`snapshots/${sha256}.json`, sharedManifestURL).href
