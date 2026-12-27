// Test preload: isolate state and stub the VM backend. Runs before any test
// file imports src/, so config/db pick these up instead of ~/.sadbox and the
// real `container` CLI.
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const dir = mkdtempSync(join(tmpdir(), "sadbox-test-"));
// a developer's shell may have the capability exported; tests control it
delete process.env.SADBOX_WS_EGRESS;
// tests must never read or write the developer's real macOS Keychain
process.env.SADBOX_KEYCHAIN = "0";

// Stub `container`: every VM "inspects" as running on loopback, so a port
// forward's guest side can be an ordinary local server, and `exec` runs the
// guest shell snippets on this machine against a scratch workdir.
const workdir = join(dir, "workdir");
mkdirSync(workdir);
const guestTools = join(dir, "guest-tools"); // stands in for /usr/local/lib/sadbox in the VM
const guestSadbox = join(dir, "sadbox-home"); // stands in for /home/agent/.sadbox in the VM
mkdirSync(guestTools);
// the base image's root-owned Bun copy; the host must never fall back to the
// agent-writable home copy when this is missing
writeFileSync(join(guestTools, "bun"), "#!/bin/sh\nexit 1\n");
chmodSync(join(guestTools, "bun"), 0o755);
mkdirSync(guestSadbox);
const guestBin = join(dir, "guest-bin"); // stands in for /usr/local/bin in the VM
mkdirSync(guestBin);
// The guest tools install runs `git config --system`. A runner user cannot
// write /etc/gitconfig, and Bun does not pass an env var set at preload time
// to every spawned child, so a shim redirects just that one command to this
// scratch file. `tmux` is a no-op for the same reason (the CLI runs on the host).
const gitSystem = join(dir, "gitconfig-system");
writeFileSync(gitSystem, "");
const shim = join(dir, "shim.sh");
writeFileSync(shim, `tmux() { :; }
git() {
  if [ "$1" = config ] && [ "$2" = --system ]; then
    shift 2
    command git config --file ${gitSystem} "$@"
  else
    command git "$@"
  fi
}
`);
const statsLog = join(dir, "stats.log");
const containerData = join(dir, "container-data"); // the runtime's own files, per VM
const bin = join(dir, "container");
writeFileSync(bin, `#!/bin/sh
case "$1" in
  inspect) if [ -e "${dir}/stopped-$2" ]; then st=stopped; else st=running; fi
           echo '[{"configuration":{"id":"'"$2"'"},"status":{"state":"'"$st"'","networks":[{"ipv4Address":"127.0.0.1/24","ipv4Gateway":"127.0.0.1"}]}}]';;
  # stop [--time N] <ref> / start <ref>: remembered in a marker file
  stop) for last; do :; done; : > "${dir}/stopped-$last";;
  start) rm -f "${dir}/stopped-$2";;
  kill) exit 0;;
  # system status: down (as the real CLI says it) while the marker file exists
  system) if [ -e "${dir}/service-down" ]; then
            echo 'Error: internalError: "failed to get status" (cause: "interrupted: \\"XPC connection error: Connection invalid\\"")' >&2
            echo 'Ensure container system service has been started with \`container system start\`.' >&2; exit 1
          fi
          echo '{"status":"running","server":{"version":"1.4.1"},"resources":{"containersRunning":1,"containersTotal":3}}';;
  rm) if [ -e "${dir}/service-down" ]; then
        echo 'Error: internalError: "failed to delete container" (cause: "interrupted: \\"XPC connection error: Connection invalid\\"")' >&2; exit 1
      fi;;
  list) echo '[]';;
  # build ... --label sadbox.recipe=<hash> ...: logged; the image then carries
  # that label for image inspect (no image at all until the first build)
  build) for a; do case "$a" in sadbox.recipe=*) printf %s "\${a#sadbox.recipe=}" > "${dir}/image-recipe";; esac; done
         echo build >> "${dir}/builds.log";;
  image) [ "$2" = inspect ] && [ -e "${dir}/image-recipe" ] || exit 1
         echo '[{"variants":[{"config":{"config":{"Labels":{"sadbox.recipe":"'"$(cat "${dir}/image-recipe")"'"}}}}]}]';;
  # stats --no-stream --format json <ref>: slow like the real one, and logged so
  # a test can count calls. A ref containing "stuck" never answers.
  stats) echo "$5" >> "${statsLog}"
         case "$5" in *stuck*) exec sleep 30;; esac
         sleep 0.5
         # the limit is the VM's stored size, when a test gave it one
         limit=$(sed -n 's/.*"memoryInBytes":\\([0-9]*\\).*/\\1/p' "${containerData}/containers/$5/runtime-configuration.json" 2>/dev/null)
         echo '[{"cpuUsageUsec":'"$(date +%s)"'000000,"memoryUsageBytes":1048576,"memoryLimitBytes":'"\${limit:-4194304}"',"numProcesses":7}]';;
  # exec [-i] [-u user] <ref> sh -c <script>: run the script here, with the
  # guest workdir path swapped for a scratch dir standing in for the VM's disk.
  # The scratch path is baked in (a spawned child does not see env set by this
  # preload) and the script must mention the workdir, so a snippet can never
  # run against wherever the test happened to be started from.
  exec) case " $* " in *" sadbox-stuck "*) exec sleep 30;; esac # a VM that never answers
        for last; do :; done
        if [ "$last" = nproc ]; then
          sed -n 's/.*"cpus":\\([0-9]*\\).*/\\1/p' "${containerData}/containers/$2/runtime-configuration.json" 2>/dev/null | head -1
          exit 0
        fi
        case "$last" in *"/home/agent/workdir"*|*"/usr/local/lib/sadbox"*|*"/home/agent/.sadbox"*|true) ;; *) echo "stub: script does not target the workdir, guest tools or sadbox home" >&2; exit 97;; esac
        cd "${workdir}" || exit 98
        # tmux is stubbed out: the snippets must never reach a tmux on this machine
        exec sh -c ". ${shim}; $(printf %s "$last" | sed -e "s#/home/agent/workdir#${workdir}#g" -e "s#/usr/local/lib/sadbox#${guestTools}#g" -e "s#/usr/local/bin#${guestBin}#g" -e "s#/home/agent/.sadbox#${guestSadbox}#g" -e "s#/home/agent/.bun/bin/bun#${process.execPath}#g")";;
  *) exit 1;;
esac
`);
chmodSync(bin, 0o755);

process.env.SADBOX_TEST_WORKDIR = workdir; // for the tests themselves, to seed and inspect it
process.env.SADBOX_TEST_GUEST_SADBOX = guestSadbox; // the stub's stand-in for /home/agent/.sadbox
process.env.SADBOX_TEST_GUEST_TOOLS = guestTools; // the stub's stand-in for /usr/local/lib/sadbox
process.env.SADBOX_TEST_STATS_LOG = statsLog;
process.env.SADBOX_TEST_IMAGE_RECIPE = join(dir, "image-recipe"); // the label on the stub's base image
process.env.SADBOX_TEST_BUILDS_LOG = join(dir, "builds.log");
process.env.SADBOX_TEST_SERVICE_DOWN = join(dir, "service-down"); // touch it to take the container service down
process.env.SADBOX_DATA = join(dir, "data");
process.env.SADBOX_DRIVER = "container"; // the stub above, on Linux too (the KVM driver has its own tests)
process.env.SADBOX_CONTAINER_BIN = bin;
process.env.SADBOX_CONTAINER_DATA = containerData;
process.env.SADBOX_FORWARD_HOST = "127.0.0.1";
// the driver tests exercise the CLI path against the stub; the agent path has
// its own tests (src/driver/container.agent.test.ts) and turns it on itself
process.env.SADBOX_FAST_EXEC = "0";

process.on("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
