#!/usr/bin/env node
import { pathToFileURL } from 'node:url';

export function cask(version, armSha256, intelSha256) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`bad version: ${version}`);
  for (const sha of [armSha256, intelSha256]) if (!/^[0-9a-f]{64}$/.test(sha ?? '')) throw new Error(`bad sha256: ${sha}`);
  return `cask "postguy" do
  arch arm: "aarch64", intel: "x64"

  version "${version}"
  sha256 arm:   "${armSha256}",
         intel: "${intelSha256}"

  url "https://github.com/paulcoding810/postguy/releases/download/v#{version}/Postguy_#{version}_#{arch}.dmg"
  name "Postguy"
  desc "Local-first desktop API workspace"
  homepage "https://postguy.paulcoding.com/"

  auto_updates true
  depends_on :macos

  app "Postguy.app"

  zap trash: [
    "~/Library/Application Support/com.postguy.app",
    "~/Library/Caches/com.postguy.app",
    "~/Library/Preferences/com.postguy.app.plist",
    "~/Library/Saved Application State/com.postguy.app.savedState",
    "~/Library/WebKit/com.postguy.app",
  ]
end
`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [version, armSha256, intelSha256] = process.argv.slice(2);
  process.stdout.write(cask(version, armSha256, intelSha256));
}
