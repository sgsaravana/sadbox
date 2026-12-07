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
      url "https://github.com/sgsaravana/sadbox/releases/download/v0.8.2/sadbox-darwin-arm64"
      sha256 "3b0c7581041c527d9d83d09649f47878b7329540f8ce167ef5f44d78b5834c0d"
    else
      depends_on "vfkit"
      url "https://github.com/sgsaravana/sadbox/releases/download/v0.8.2/sadbox-darwin-x64"
      sha256 "88ea3a96a397ab7a2b672476cb6f60a04a7c10bd6990e46d01fbba412099f3ed"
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
