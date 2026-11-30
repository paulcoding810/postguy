import { describe, expect, it } from 'vitest';
import { cask } from './homebrew-cask.mjs';

const arm = 'a'.repeat(64);
const intel = 'b'.repeat(64);

describe('homebrew cask', () => {
  it('points at the release DMG for each Mac architecture', () => {
    const out = cask('1.2.3', arm, intel);
    expect(out).toContain('version "1.2.3"');
    expect(out).toContain(`sha256 arm:   "${arm}",\n         intel: "${intel}"`);
    expect(out).toContain('arch arm: "aarch64", intel: "x64"');
    expect(out).toContain('url "https://github.com/paulcoding810/postguy/releases/download/v#{version}/Postguy_#{version}_#{arch}.dmg"');
    expect(out).toContain('app "Postguy.app"');
  });

  it('rejects a bad version or checksum', () => {
    expect(() => cask('v1.2.3', arm, intel)).toThrow(/bad version/);
    expect(() => cask('1.2.3-beta.1', arm, intel)).toThrow(/bad version/);
    expect(() => cask('1.2.3', 'xyz', intel)).toThrow(/bad sha256/);
    expect(() => cask('1.2.3', arm, undefined)).toThrow(/bad sha256/);
  });
});
