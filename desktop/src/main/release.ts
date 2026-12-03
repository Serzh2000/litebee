export const RELEASES_URL = 'https://github.com/Serzh2000/litebee/releases'
export const LATEST_RELEASE_API = 'https://api.github.com/repos/Serzh2000/litebee/releases/latest'

const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export function availableRelease(data: unknown, current: string, portable: boolean) {
  if (!data || typeof data !== 'object') throw new Error('Invalid GitHub release')
  if (!('tag_name' in data) || typeof data.tag_name !== 'string' ||
      !data.tag_name.startsWith('v') || !('draft' in data) || data.draft !== false ||
      !('prerelease' in data) || data.prerelease !== false) return null

  const version = data.tag_name.slice(1)
  if (!VERSION.test(version) || !VERSION.test(current)) return null
  if (version.localeCompare(current, 'en', { numeric: true }) <= 0) return null

  const installer = portable ? `Litebee-IDE-${version}.exe` : `Litebee-IDE-Setup-${version}.exe`
  const assets = 'assets' in data && Array.isArray(data.assets) ? data.assets : []
  const uploaded = (name: string) => assets.find((asset: unknown): asset is { digest?: unknown } =>
    asset !== null && typeof asset === 'object' && 'name' in asset && asset.name === name &&
    'state' in asset && asset.state === 'uploaded',
  )
  const asset = uploaded(installer)
  if (!asset || (!portable && !uploaded('latest.yml'))) {
    throw new Error(`Missing Windows update assets in ${data.tag_name}`)
  }
  const sha256 = typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(asset.digest)
    ? asset.digest.slice('sha256:'.length)
    : undefined
  if (!portable && !sha256) throw new Error(`Missing installer digest in ${data.tag_name}`)
  return { version, tag: data.tag_name, installer, sha256, url: `${RELEASES_URL}/tag/${data.tag_name}` }
}
