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
      url "https://github.com/sgsaravana/sadbox/releases/download/v0.7.8/sadbox-darwin-arm64"
      sha256 "575b3556cf49af3275a3c510b852d6709fd2c2fbee21baa1c4b4a6c18342dfd0"
    else
      depends_on "vfkit"
      url "https://github.com/sgsaravana/sadbox/releases/download/v0.7.8/sadbox-darwin-x64"
      sha256 "c213ab966a9747535a3c19922c96132bd2a6475cd2311790824533532770664f"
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
