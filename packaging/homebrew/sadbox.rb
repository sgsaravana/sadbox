# Homebrew formula for sadbox. Published to sgsaravana/homebrew-tap as
# Formula/sadbox.rb by the release workflow (scripts/publish-tap.sh), so:
#   brew install sgsaravana/tap/sadbox
#
# The two download URLs and their sha256s are rewritten on each release by
# .github/workflows/release.yml (scripts/set-formula.sh) — do not edit those
# lines by hand. The version is read from the URL. See
# packaging/homebrew/README.md.
class Sadbox < Formula
  desc "Supervisor for microVM AI-agent sandboxes"
  homepage "https://github.com/sgsaravana/sadbox"
  license "MIT"

  depends_on :macos

  on_macos do
    if Hardware::CPU.arm?
      depends_on "container"
      url "https://github.com/sgsaravana/sadbox/releases/download/v0.7.10/sadbox-darwin-arm64"
      sha256 "96e1028633b23c827d9c6b59f89858de81b1855ce66e9b5d80e69c42d26d4deb"
    else
      depends_on "vfkit"
      url "https://github.com/sgsaravana/sadbox/releases/download/v0.7.10/sadbox-darwin-x64"
      sha256 "99d69ddfdc3ffb5afe06b5f920d11e51e27d487e2803456f526ae01a854c2616"
    end
  end

  def install
    bin.install Dir["sadbox-darwin-*"].first => "sadbox"
  end

  def caveats
    <<~EOS
      Before first use, provision the VM image:
        sadbox setup

      On an Intel Mac, `sadbox setup` also needs Docker (it builds the guest
      kernel and the VM disk):
        https://docs.docker.com/desktop/setup/install/mac-install/

      To run at login as a background service:
        brew services start sadbox
      Then open http://localhost:7070
    EOS
  end

  service do
    run [opt_bin/"sadbox", "serve"]
    keep_alive true
    log_path var/"log/sadbox.log"
    error_log_path var/"log/sadbox.log"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/sadbox version")
  end
end
