import release from '../../scripts/pnpm-native-release.json'

export const BUNDLED_PNPM_VERSION = release.version
export const BUNDLED_PNPM_PACKAGE_MANAGER = `pnpm@${BUNDLED_PNPM_VERSION}`
