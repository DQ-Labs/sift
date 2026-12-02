export const CHECKSUM_FILE = 'SHA256SUMS.txt';

// Pre-releases must be -alpha.N or -beta.N. electron-updater's GitHub provider
// treats any other label (such as -rc.N) as a separate channel: installed
// alphas and betas skip it, and it is never offered the stable release.
export function assertReleaseVersion(version) {
  if (!/^\d+\.\d+\.\d+(?:-(?:alpha|beta)\.\d+)?$/.test(version)) {
    throw new Error(`Invalid release version: ${version}. Use X.Y.Z, X.Y.Z-alpha.N or X.Y.Z-beta.N.`);
  }
}

export function isPrereleaseVersion(version) {
  assertReleaseVersion(version);
  return version.includes('-');
}

// Files attached to a GitHub release, apart from SHA256SUMS.txt itself.
// latest.yml and the installer's .blockmap are read by electron-updater.
export function releaseAssetNames(version) {
  assertReleaseVersion(version);
  return [
    `Sift-${version}-Setup-x64.exe`,
    `Sift-${version}-Setup-x64.exe.blockmap`,
    `Sift-${version}-Portable-x64.exe`,
    `Sift-${version}-Source.tar.gz`,
    'latest.yml',
    'STUDIO-SETUP.md',
  ].sort();
}
